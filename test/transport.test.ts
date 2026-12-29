import { afterEach, expect, jest, test } from 'bun:test'

import { AmoError, type AmoOptions, createAmo, isAmoError, type Observation } from '../src/index.ts'
import { type AmoServer, startAmo } from '../src/test/index.ts'
import { clientOf, flush, json, ORIGIN, pass, refusalOf } from './support.ts'

/* HOW THE LIBRARY SENDS: what is repeated, what is not, and what each refusal is called. */

const servers: AmoServer[] = []
afterEach(async () => {
  jest.useRealTimers()
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

async function start(options: Partial<AmoOptions> = {}, seed: Parameters<typeof startAmo>[0] = {}) {
  const server = await startAmo({ leads: [{ id: 1001, name: 'First' }], ...seed })
  servers.push(server)
  const seen: Observation[] = []
  const amo = clientOf({ fetch: server.fetch, observe: (observation) => seen.push(observation), ...options })
  return { server, amo, seen }
}

const LEAD = 'GET /api/v4/leads/{id}'
const EDIT = 'PATCH /api/v4/leads/{id}'
const asked = (server: AmoServer, method: string): number =>
  server.requests.filter((request) => request.method === method).length

test.each([
  'empty_200',
  'html',
  'broken_json',
  'cut_off',
  'no_answer',
  'unavailable',
  'gateway_timeout',
  'limited',
  'null_200',
  'no_words',
] as const)('a read is asked again after %s', async (trap) => {
  const { amo, server } = await start()
  server.trap(trap, { on: LEAD, times: 1 })
  expect(await amo.leads.get(1001)).toMatchObject({ name: 'First' })
  expect(asked(server, 'GET')).toBe(2)
})

test.each(['empty_200', 'html', 'broken_json', 'cut_off', 'no_answer', 'unavailable', 'null_200', 'no_words'] as const)(
  'a read that brings only %s is unavailable, never «nothing found»',
  async (trap) => {
    const { amo, server } = await start()
    server.trap(trap, { on: LEAD })
    expect((await refusalOf(amo.with({ attempts: 2 }).leads.get(1001))).kind).toBe('unavailable')
  },
)

test.each([
  'lost_answer',
  'gateway_timeout',
  'cut_off',
  'broken_json',
  'empty_200',
  'try_again',
  'null_200',
  'no_words',
] as const)('a write is sent once and its outcome is unknown after %s', async (trap) => {
  const { amo, server } = await start()
  server.trap(trap, { on: EDIT })
  expect((await refusalOf(amo.leads.update(1001, { price: 5 }))).kind).toBe('unknown_outcome')
  expect(asked(server, 'PATCH')).toBe(1)
})

test('a write whose answer is lost on a kept connection arrives once', async () => {
  const { amo, server } = await start({}, { keepAlive: true })
  await amo.leads.get(1001)
  server.trap('lost_answer', { on: 'DELETE /api/v4/leads/unsorted/{uid}/decline' })
  expect((await refusalOf(amo.unsorted.decline('abc'))).kind).toBe('unknown_outcome')
  expect(asked(server, 'DELETE')).toBe(1)
})

test('a write is repeated after a 429 and is done once', async () => {
  const { amo, server } = await start()
  server.trap('limited', { on: 'POST /api/v4/leads', times: 1 })
  const { id } = await amo.leads.create({ name: 'New' })
  expect(asked(server, 'POST')).toBe(2)
  expect(await amo.leads.get(id)).toMatchObject({ name: 'New' })
})

test('a write that never left is repeated, by the mark of the way out and by the code of a closed port', async () => {
  const ways = [Object.assign(new Error('no way out'), { neverSent: true }), undefined]
  const { amo, server } = await start({
    fetch: (url, init) => {
      if (ways.length === 0) return server.fetch(url, init)
      const error = ways.shift()
      /* Nobody listens on port 1. */
      return error ? Promise.reject(error) : globalThis.fetch('http://127.0.0.1:1/', init)
    },
  })
  await amo.leads.update(1001, { price: 5 })
  expect(asked(server, 'PATCH')).toBe(1)
  expect(await amo.leads.get(1001)).toMatchObject({ price: 5 })
})

test('a write is repeated after every sign that it never left, and not against the word of the way out', async () => {
  /* Node wraps the reason. */
  const wrapped = (code: string) => new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) })
  async function sends(first: Error): Promise<string> {
    let sent = 0
    const amo = clientOf({
      fetch: async () => {
        sent += 1
        if (sent === 1) throw first
        return json({ id: 1, updated_at: 1 })
      },
    })
    const told = await amo.leads.update(1, { price: 1 }).then(
      () => 'done',
      (error: AmoError) => error.kind,
    )
    return `${told} after ${sent}`
  }
  const codes = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH']
  codes.push('ERR_PROXY_TUNNEL', 'UND_ERR_CONNECT_TIMEOUT')
  expect(await Promise.all(codes.map((code) => sends(wrapped(code))))).toEqual(codes.map(() => 'done after 2'))
  expect(await sends(wrapped('ECONNRESET'))).toBe('unknown_outcome after 1')
  /* A chain of exits: an earlier one may have carried it, whatever the last one says. */
  const chain = Object.assign(wrapped('ECONNREFUSED'), { neverSent: false })
  expect(await sends(chain)).toBe('unknown_outcome after 1')
})

test('a read is asked again after 0.3 and 1 s, each time with the key of that moment', async () => {
  const sent: { at: number; key: string | null }[] = []
  let given = 0
  const amo = clientOf({
    tokens: { get: () => `key-${given++}` },
    fetch: async (_url, init) => {
      sent.push({ at: performance.now(), key: new Headers(init.headers).get('authorization') })
      return new Response('', { status: 502 })
    },
  })
  await refusalOf(amo.with({ attempts: 3 }).leads.get(1))
  expect(sent.map(({ key }) => key)).toEqual(['Bearer key-0', 'Bearer key-1', 'Bearer key-2'])
  const [first = 0, second = 0, third = 0] = sent.map(({ at }) => at)
  expect(second - first).toBeGreaterThanOrEqual(290)
  expect(third - second).toBeGreaterThanOrEqual(990)
})

test('a deadline in a pause ends the call at once, with the reason of the caller', async () => {
  const failed = Promise.withResolvers<void>()
  const { amo, server } = await start({ observe: () => failed.resolve() })
  server.trap('unavailable', { on: LEAD })
  const stop = new AbortController()
  const asking = amo.with({ signal: stop.signal }).leads.get(1001)
  await failed.promise
  await flush()
  stop.abort(new Error('mine'))
  await flush()
  expect(Bun.peek.status(asking)).toBe('rejected')
  await expect(asking).rejects.toThrow('mine')
})

test('a request amo never answers is given up after 30 seconds', async () => {
  const sent = Promise.withResolvers<void>()
  const silence = Promise.withResolvers<Response>()
  const amo = clientOf({
    fetch: (_url, { signal }) => {
      signal?.addEventListener('abort', () => silence.reject(signal.reason))
      sent.resolve()
      return silence.promise
    },
  })
  jest.useFakeTimers()
  const saving = refusalOf(amo.leads.update(1, { price: 1 }))
  await sent.promise
  await pass(29_999)
  expect(Bun.peek.status(saving)).toBe('pending')
  await pass(1)
  expect(await saving).toMatchObject({ kind: 'unknown_outcome', reason: 'TimeoutError' })
})

test('the budget hears of a 429, and what it refuses is not asked again', async () => {
  let turns = 0
  let comeBackMs = 0
  const budget = {
    turn: async () => {
      turns += 1
      return comeBackMs
    },
    limited: () => {
      comeBackMs = 5000
    },
  }
  const { amo, server } = await start({ budget })
  server.trap('limited', { times: 2 })
  const once = await refusalOf(amo.with({ attempts: 1 }).leads.get(1001))
  expect(once).toMatchObject({ kind: 'limited', status: 429, retryAfterMs: 60_000 })
  comeBackMs = 0
  expect(await refusalOf(amo.leads.get(1001))).toMatchObject({ kind: 'limited', retryAfterMs: 5000 })
  expect([turns, server.requests.length]).toEqual([3, 2])
})

test('by default seven requests a second leave, from all clients made of one together', async () => {
  let sent = 0
  const amo = createAmo({
    origin: ORIGIN,
    tokens: { get: () => 'key' },
    fetch: async () => {
      sent += 1
      return new Response(null, { status: 204 })
    },
  })
  jest.useFakeTimers()
  const other = amo.with({ priority: 'low' })
  const asking = Array.from({ length: 10 }, (_, index) => (index % 2 ? other : amo).leads.get(1))
  await flush()
  expect(sent).toBe(7)
  await pass(1000)
  expect(await Promise.all(asking)).toHaveLength(10)
  expect(sent).toBe(10)
})

test('writes are off until they are turned on, and nothing leaves', async () => {
  const { amo, server } = await start({ writes: undefined })
  expect((await refusalOf(amo.leads.create({ name: 'New' }))).kind).toBe('writes_off')
  expect((await refusalOf(amo.leads.link(1001, { contacts: [1] }))).kind).toBe('writes_off')
  expect(asked(server, 'POST')).toBe(0)
  expect(await amo.leads.get(1001)).toMatchObject({ id: 1001 })
})

test('a key changed beside us is taken before it is exchanged', async () => {
  let current = 'old'
  let renewals = 0
  const { amo, server } = await start({
    tokens: {
      get: () => {
        const given = current
        current = 'new'
        return given
      },
      renew: () => {
        renewals += 1
        return 'newer'
      },
    },
  })
  server.keys = ['new']
  expect(await amo.leads.get(1001)).toMatchObject({ id: 1001 })
  expect(renewals).toBe(0)
})

test('ten requests that meet one dead key renew it once, also through clients made by `with`', async () => {
  const allRefused = Promise.withResolvers<void>()
  const renewed: string[] = []
  let key = 'old'
  let refusals = 0
  const { amo, server } = await start({
    tokens: {
      get: () => key,
      renew: async (stale) => {
        renewed.push(stale)
        await allRefused.promise
        key = 'new'
        return key
      },
    },
    observe: ({ kind }) => {
      if (kind === 'unauthorized' && ++refusals === 10) setImmediate(allRefused.resolve)
    },
  })
  server.keys = ['new']
  const other = amo.with({ attempts: 1 })
  const asking = Array.from({ length: 10 }, (_, index) => (index % 2 ? other : amo).leads.get(1001))
  expect(await Promise.all(asking)).toHaveLength(10)
  expect(renewed).toEqual(['old'])
})

test('keys that change beside us are followed twice; a key that is the same is not tried again', async () => {
  let given = 0
  const { amo, server } = await start({ tokens: { get: () => `key-${given}`, renew: () => `key-${++given}` } })
  server.keys = ['key-2']
  expect(await amo.leads.get(1001)).toMatchObject({ id: 1001 })
  server.keys = ['nobody']
  server.requests.length = 0
  expect((await refusalOf(amo.leads.get(1001))).kind).toBe('unauthorized')
  expect(server.requests).toHaveLength(3)

  const same = await start({ tokens: { get: () => 'old', renew: (stale) => stale } })
  same.server.keys = ['new']
  expect((await refusalOf(same.amo.leads.get(1001))).kind).toBe('unauthorized')
  expect(same.server.requests).toHaveLength(1)
})

test('a refused key is exchanged once; when that is not for us or does not help, the answer is unauthorized', async () => {
  const stale: string[] = []
  let key = 'old'
  const { amo, server } = await start({
    tokens: {
      get: () => key,
      renew: (refused) => {
        stale.push(refused)
        key = 'new'
        return key
      },
    },
  })
  server.keys = ['new']
  await amo.leads.update(1001, { price: 7 })
  expect(stale).toEqual(['old'])
  expect(asked(server, 'PATCH')).toBe(2)

  server.keys = ['nobody']
  expect((await refusalOf(amo.leads.get(1001))).kind).toBe('unauthorized')
  let renewal: string | null = null
  const reader = await start({ tokens: { get: () => 'old', renew: () => renewal } })
  reader.server.keys = ['new']
  expect((await refusalOf(reader.amo.leads.get(1001))).kind).toBe('unauthorized')
  expect(asked(reader.server, 'GET')).toBe(1)
  /* A refusal of ours is not remembered: the next request asks again. */
  renewal = 'new'
  expect(await reader.amo.leads.get(1001)).toMatchObject({ id: 1001 })
})

test('refusals have names: not paid, over the plan, no scope, renamed with the new address', async () => {
  const claims = Buffer.from(JSON.stringify({ scopes: ['crm'] })).toString('base64url')
  const { amo, server } = await start({ tokens: { get: () => `head.${claims}.sign` } })
  const during = async (trap: Parameters<AmoServer['trap']>[0], asking: () => Promise<unknown>) => {
    const remove = server.trap(trap, { on: '*' })
    const refusal = await refusalOf(asking())
    remove()
    return refusal
  }
  expect((await during('false_402', () => amo.leads.get(1001))).kind).toBe('not_paid')
  expect((await during('over_plan', () => amo.leads.update(1001, { price: 1 }))).kind).toBe('over_plan')
  expect((await during('over_plan', () => amo.leads.create({ name: 'New' }))).kind).toBe('over_plan')
  expect((await during('over_plan', () => amo.contacts.create({ name: 'New' }))).kind).toBe('over_plan')
  expect(await during('blocked', () => amo.leads.get(1001))).toMatchObject({ kind: 'forbidden', scopes: undefined })
  expect(await during('invalid_scope', () => amo.leads.get(1001))).toMatchObject({ kind: 'forbidden', scopes: ['crm'] })
  const moved = await during('renamed', () => amo.leads.get(1001))
  expect(moved).toMatchObject({ kind: 'moved', movedTo: 'https://renamed.amocrm.ru' })
})

test('an error tells the method and the fault, and never a value, the key or the query', async () => {
  const { amo, server } = await start({ tokens: { get: () => 'secret-key' } })
  server.trap('unavailable', { on: 'GET /api/v4/contacts' })
  const search = amo.with({ attempts: 1 }).contacts.pages({ query: '375290000001' })
  const errors = [
    await refusalOf(search.next()),
    await refusalOf(amo.leads.update(1001, { fields: { 999: 'private text' } })),
    await refusalOf(amo.leads.update(1001, { status_id: 77 })),
  ]
  expect(errors.map(({ message }) => message)).toEqual([
    'amo GET /api/v4/contacts: unavailable (502)',
    'amo PATCH /api/v4/leads/{id}: invalid fields.999 unknown_field',
    'amo PATCH /api/v4/leads/{id}: invalid (400) status_id NotSupportedChoice',
  ])
  expect(JSON.stringify(errors)).not.toMatch(/secret-key|375290000001|private/u)
})

test('one deadline for several questions: whoever is late hears the reason of the caller, a write that it may have arrived', async () => {
  const { amo, server, seen } = await start({}, { contacts: [{ id: 5, name: 'Known' }] })
  server.trap('hang', { on: LEAD })
  server.trap('hang', { on: EDIT })
  const quick = amo.with({ signal: AbortSignal.timeout(150), attempts: 1 })
  const [lead, contact, edit] = await Promise.allSettled([
    quick.leads.get(1001),
    quick.contacts.get(5),
    quick.leads.update(1001, { price: 5 }),
  ])
  expect(lead).toMatchObject({ status: 'rejected', reason: { name: 'TimeoutError' } })
  expect(contact).toMatchObject({ status: 'fulfilled', value: { id: 5 } })
  expect(edit).toMatchObject({ status: 'rejected', reason: { kind: 'unknown_outcome' } })
  expect(seen).toContainEqual(expect.objectContaining({ operation: LEAD, status: undefined, kind: 'given_up' }))
})

test('a journal that fails does not take the place of what has become of a write', async () => {
  const { amo, server } = await start({
    observe: () => {
      throw new Error('the journal is down')
    },
  })
  expect(await amo.leads.update(1001, { price: 5 })).toMatchObject({ id: 1001 })
  server.trap('lost_answer', { on: EDIT })
  expect((await refusalOf(amo.leads.update(1001, { price: 6 }))).kind).toBe('unknown_outcome')
})

test('an error printed whole shows no key, no address, no query and no phone', async () => {
  /* Nobody listens on port 1. */
  const closed = (key: string) =>
    clientOf({
      tokens: { get: () => key },
      fetch: (url, init) => fetch(url.replace(ORIGIN, 'http://127.0.0.1:1'), init),
    })
  const dropped = await start({ tokens: { get: () => 'secret-key' } })
  dropped.server.trap('no_answer')
  const clients = [
    closed('secret-key'),
    closed('secret-key\nsecret-line'),
    dropped.amo,
    clientOf({ fetch: async () => new Response('{"phone":"375290000001') }),
  ]
  const errors = await Promise.all(
    clients.map((amo) => refusalOf(amo.with({ attempts: 1 }).contacts.pages({ query: '375290000001' }).next())),
  )
  for (const error of errors) {
    expect(Bun.inspect(error)).not.toMatch(/secret|375290000001|127\.0\.0\.1|amocrm\.ru/u)
    /* Nothing hangs on it that a logger would follow: Node quotes a broken body in its cause, Bun does not. */
    expect(error.cause).toBeUndefined()
  }
})

test('a refusal is called by what has arrived of it', async () => {
  const save = (answer: Response) => refusalOf(clientOf({ fetch: async () => answer }).leads.update(1, { price: 1 }))
  /* The words of the refusal are lost on the way. */
  const cut = (status: number) =>
    new Response(new ReadableStream({ pull: (body) => body.error(new Error('reset')) }), { status })
  expect((await save(cut(402))).kind).toBe('not_paid')
  expect((await save(cut(403))).kind).toBe('forbidden')
  expect((await save(cut(400))).kind).toBe('unknown_outcome')
  expect((await save(new Response('<html>nginx</html>', { status: 404 }))).kind).toBe('unknown_outcome')
  /* By the code alone, whatever a server in front writes. */
  for (const status of [302, 408, 500]) {
    expect((await save(json({ detail: 'Request Timeout' }, status))).kind).toBe('unknown_outcome')
  }
  expect(await save(json({ detail: 'Invalid scope' }, 403))).toMatchObject({ kind: 'forbidden', scopes: undefined })
  expect((await save(json({ detail: 'Duplicated data', 'validation-errors': {} }, 400))).kind).toBe('duplicate')
  const detail = 'This value is too long. It should have 255 characters or less.'
  /* A part in a shape we do not know must not take the others with it. */
  const long = { detail: 5, 'validation-errors': [{ errors: [{ code: 'TooLong', path: 'name', detail }] }] }
  expect((await save(json(long, 400))).faults).toEqual([{ path: 'name', code: 'TooLong', max: 255 }])
  const taken = clientOf({ fetch: async () => new Response(null, { status: 202 }) })
  expect((await refusalOf(taken.with({ attempts: 1 }).leads.get(1))).kind).toBe('unavailable')
})

test('a redirect is not followed: it would carry the key to another host', async () => {
  let carried = 0
  using elsewhere = Bun.serve({
    port: 0,
    fetch: () => {
      carried += 1
      return Response.json({ domain: 'other.amocrm.ru' })
    },
  })
  using front = Bun.serve({
    port: 0,
    fetch: ({ url }) =>
      url.includes('/leads/2')
        ? new Response('', { status: 401, headers: { 'x-error': 'Account not found' } })
        : Response.redirect(elsewhere.url.href, 302),
  })
  const amo = clientOf({
    fetch: (url, init) => fetch(url.replace(/^https:\/\/[^/]+/u, front.url.origin), init),
  }).with({ attempts: 1 })
  expect((await refusalOf(amo.leads.get(1))).kind).toBe('unavailable')
  expect(await refusalOf(amo.leads.get(2))).toMatchObject({ kind: 'moved', movedTo: undefined })
  expect(carried).toBe(0)
})

test('the present address is asked at the home of the account, believed only if it is amo, within the deadline', async () => {
  async function movedTo(origin: string, domain?: string) {
    const homes: string[] = []
    const silence = Promise.withResolvers<Response>()
    const stop = new AbortController()
    const amo = clientOf({
      origin,
      fetch: (url, init) => {
        const at = new URL(url)
        if (!at.pathname.startsWith('/oauth2/')) {
          return Promise.resolve(new Response('', { status: 401, headers: { 'x-error': 'Account not found' } }))
        }
        homes.push(at.origin)
        if (domain !== undefined) return Promise.resolve(json({ domain }))
        /* Silent until the deadline of the caller comes. */
        init.signal?.addEventListener('abort', () => silence.reject(init.signal?.reason))
        setImmediate(() => stop.abort())
        return silence.promise
      },
    })
    const refusal = await refusalOf(amo.with({ signal: stop.signal }).leads.get(1))
    return [refusal.kind, refusal.movedTo, ...homes]
  }
  const home = 'https://www.amocrm.ru'
  expect(await movedTo(ORIGIN, 'other.amocrm.ru')).toEqual(['moved', 'https://other.amocrm.ru', home])
  expect(await movedTo(ORIGIN, 'evil.example.com')).toEqual(['moved', undefined, home])
  expect(await movedTo(ORIGIN, 'other.amocrm.ru.example.com')).toEqual(['moved', undefined, home])
  expect(await movedTo(ORIGIN, 'example.amocrm.ru')).toEqual(['moved', undefined, home])
  const kommo = await movedTo('https://example.kommo.com', 'other.kommo.com')
  expect(kommo).toEqual(['moved', 'https://other.kommo.com', 'https://www.kommo.com'])
  expect(await movedTo(ORIGIN)).toEqual(['moved', undefined, home])
})

test('isAmoError narrows to the kinds asked for and leaves the rest an AmoError', () => {
  /* It compiles only while the other branch is still an AmoError, and this one is of that kind alone. */
  const read = (error: AmoError): string => {
    if (!isAmoError(error, 'limited')) return `other: ${error.kind}`
    const only: 'limited' = error.kind
    return only
  }
  expect(read(new AmoError('limited'))).toBe('limited')
  expect(read(new AmoError('invalid'))).toBe('other: invalid')
})

test('every attempt is observed, with its place in the queue', async () => {
  const { amo, server, seen } = await start()
  server.trap('unavailable', { on: LEAD, times: 1 })
  await amo.leads.get(1001)
  expect(seen).toMatchObject([
    { operation: LEAD, status: 502, kind: 'unavailable', attempt: 1 },
    { operation: LEAD, status: 200, kind: undefined, attempt: 2 },
  ])
  for (const { ms, waitedMs } of seen) expect(Math.min(ms, waitedMs)).toBeGreaterThanOrEqual(0)
})

test('any other method goes the same way', async () => {
  const { amo, server } = await start()
  server.trap('unavailable', { on: 'GET /api/v4/leads/pipelines/{id}', times: 1 })
  const [{ id } = { id: 0 }] = await amo.directory.pipelines()
  expect(await amo.call('GET /api/v4/leads/pipelines/{id}', { path: { id } })).toMatchObject({ id })
  expect((await refusalOf(amo.call('GET /api/v4/leads/pipelines/{id}', { path: { id: 1 } }))).kind).toBe('not_found')
  /* What needs nothing is asked with nothing. */
  expect(await amo.call('GET /api/v4/account')).toHaveProperty('subdomain')
  /* Whatever is put into a path stays one part of it. */
  const urls: string[] = []
  const own = clientOf({
    fetch: async (url) => {
      urls.push(url)
      return new Response(null, { status: 204 })
    },
  })
  expect(await own.unsorted.get('../../contacts?x=1')).toBeNull()
  expect(urls).toEqual([`${ORIGIN}/api/v4/leads/unsorted/..%2F..%2Fcontacts%3Fx%3D1`])
  await expect(amo.call('GET /api/v4/users/{id}', JSON.parse('{ "path": {} }'))).rejects.toThrow(TypeError)
  expect(() => clientOf({ origin: `${ORIGIN}/` })).toThrow(TypeError)
})
