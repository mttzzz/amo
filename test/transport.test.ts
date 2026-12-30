import { afterEach, expect, jest, test } from 'bun:test'
import { getEventListeners } from 'node:events'

import { createAmojo } from '../src/chats/index.ts'
import { createFiles } from '../src/files/index.ts'
import {
  AmoError,
  type AmoOptions,
  type Budget,
  createAmo,
  createBudget,
  type Ending,
  isAmoError,
  type Observation,
} from '../src/index.ts'
import { createPage, tasks } from '../src/page/index.ts'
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
/* A refused key is tried on the account before anything is made of the refusal: the paths tell what was asked. */
const pathsOf = (server: AmoServer): string[] => server.requests.map(({ path }) => path)
const A_LEAD = '/api/v4/leads/1001'
const ACCOUNT = '/api/v4/account'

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
  'file_not_found',
] as const)('a read is asked again after %s', async (trap) => {
  const { amo, server } = await start()
  server.trap(trap, { on: LEAD, times: 1 })
  expect(await amo.leads.get(1001)).toMatchObject({ name: 'First' })
  expect(asked(server, 'GET')).toBe(2)
})

test.each([
  'empty_200',
  'html',
  'broken_json',
  'cut_off',
  'no_answer',
  'unavailable',
  'null_200',
  'no_words',
  'file_not_found',
] as const)('a read that brings only %s is unavailable, never «nothing found»', async (trap) => {
  const { amo, server } = await start()
  server.trap(trap, { on: LEAD })
  expect((await refusalOf(amo.with({ attempts: 2 }).leads.get(1001))).kind).toBe('unavailable')
})

test.each([
  'lost_answer',
  'gateway_timeout',
  'cut_off',
  'broken_json',
  'empty_200',
  'try_again',
  'null_200',
  'no_words',
  'file_not_found',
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
  const codes = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ERR_PROXY_TUNNEL', 'UND_ERR_CONNECT_TIMEOUT']
  expect(await Promise.all(codes.map((code) => sends(wrapped(code))))).toEqual(codes.map(() => 'done after 2'))
  /* These two may come from a connection that stood already. */
  for (const code of ['EHOSTUNREACH', 'ENETUNREACH']) {
    expect(await sends(Object.assign(new Error(code), { code, syscall: 'connect' }))).toBe('done after 2')
    expect(await sends(Object.assign(new Error(code), { code, syscall: 'read' }))).toBe('unknown_outcome after 1')
  }
  expect(await sends(wrapped('ECONNRESET'))).toBe('unknown_outcome after 1')
  /* A chain of exits: an earlier one may have carried it, whatever the last one says. */
  const chain = Object.assign(wrapped('ECONNREFUSED'), { neverSent: false })
  expect(await sends(chain)).toBe('unknown_outcome after 1')
})

/** Whatever it was refused with, ours or not. */
const reasonOf = async (asking: Promise<unknown>): Promise<unknown> =>
  asking.then(
    () => undefined,
    (reason: unknown) => reason,
  )

test('what the project’s own keys throw comes out as it is, asked for once', async () => {
  const busy = new Error('somebody else is exchanging the key')
  const later = new AmoError('unavailable', { retryAfterMs: 900_000 })
  for (const thrown of [busy, later]) {
    let times = 0
    const refuses = () => {
      times += 1
      throw thrown
    }
    expect(await reasonOf(clientOf({ tokens: { get: refuses } }).leads.get(1))).toBe(thrown)
    expect(times).toBe(1)
    const renewing = clientOf({
      tokens: { get: () => 'dead', renew: refuses },
      fetch: async () => json({ title: 'Unauthorized', status: 401 }, 401),
    })
    expect(await reasonOf(renewing.leads.update(1, { price: 1 }))).toBe(thrown)
    expect(times).toBe(2)
  }
})

test('the end of a request is told once, whatever became of it on the way', async () => {
  const ends: Ending[] = []
  const { amo, server } = await start({ ended: (ending) => ends.push(ending) })
  server.trap('unavailable', { times: 2 })
  await amo.leads.get(1001)
  await reasonOf(amo.with({ attempts: 1 }).leads.update(2, { price: 1 }))
  await reasonOf(amo.with({ signal: AbortSignal.abort() }).leads.get(1001))
  const broken = createAmo({
    origin: ORIGIN,
    tokens: { get: () => Promise.reject(new Error('no database')) },
    ended: (ending) => ends.push(ending),
  })
  await reasonOf(broken.leads.get(1001))
  expect(ends.map(({ operation, status, kind, sent }) => [operation, status, kind, sent])).toEqual([
    ['GET /api/v4/leads/{id}', 200, undefined, 3],
    ['PATCH /api/v4/leads/{id}', 400, 'not_found', 1],
    ['GET /api/v4/leads/{id}', undefined, 'given_up', 0],
    ['GET /api/v4/leads/{id}', undefined, 'thrown', 0],
  ])
  expect(ends[0]?.ms).toBeGreaterThan(1000)
})

test('a budget in a database has written the 429 down before anything is asked again', async () => {
  const order: string[] = []
  const amo = clientOf({
    budget: {
      turn: async () => (order.push('turn'), 0),
      async limited() {
        await Bun.sleep(20)
        order.push('written')
        throw new Error('no database')
      },
    },
    fetch: async () => (order.length < 3 ? json({}, 429) : json({ id: 1, name: 'x', price: 1 })),
  })
  await refusalOf(amo.with({ attempts: 2 }).leads.get(1))
  expect(order.slice(0, 3)).toEqual(['turn', 'written', 'turn'])
  expect(await refusalOf(amo.with({ attempts: 1, signal: AbortSignal.timeout(5) }).leads.get(1))).toBeDefined()
})

test('a write amo has answered is not sent again, whatever becomes of the rest of its answer', async () => {
  let sent = 0
  const amo = clientOf({
    fetch: async () => {
      sent += 1
      const broken = Object.assign(new Error('gone'), { code: 'ECONNREFUSED' })
      return new Response(new ReadableStream({ pull: (controller) => controller.error(broken) }))
    },
  })
  await expect(amo.leads.update(1, { price: 1 })).rejects.toMatchObject({ kind: 'unknown_outcome', status: 200 })
  expect(sent).toBe(1)
})

test('a good key is not exchanged because the account is silent, unpaid or closed', async () => {
  const after = async (account: number) => {
    const renewed: string[] = []
    const amo = clientOf({
      tokens: { get: () => 'good', renew: (stale) => (renewed.push(stale), 'new') },
      fetch: async (url) => {
        const status = url.endsWith('/account') ? account : 401
        return Response.json({ title: 'x', status, detail: 'x' }, { status })
      },
    })
    const { kind } = await refusalOf(amo.with({ attempts: 1 }).leads.get(1))
    return [kind, renewed.length]
  }
  expect(await after(502)).toEqual(['unavailable', 0])
  expect(await after(429)).toEqual(['limited', 0])
  expect(await after(402)).toEqual(['not_paid', 0])
  expect(await after(403)).toEqual(['blocked', 0])
  expect(await after(401)).toEqual(['unauthorized', 1])
})

test('a store of keys that hangs does not outlast the deadline of the caller', async () => {
  const amo = clientOf({ tokens: { get: () => new Promise<string>(() => {}) } })
  const hasty = amo.with({ signal: AbortSignal.timeout(20) })
  await expect(hasty.leads.get(1)).rejects.toMatchObject({ name: 'TimeoutError' })
  await expect(hasty.leads.update(1, { price: 1 })).rejects.toMatchObject({ name: 'TimeoutError' })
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
  expect(pathsOf(server)).toEqual([A_LEAD, A_LEAD])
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
    observe: ({ kind, operation }) => {
      if (kind === 'unauthorized' && operation === 'GET /api/v4/account' && ++refusals === 10) {
        setImmediate(allRefused.resolve)
      }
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
  expect(pathsOf(server)).toEqual([A_LEAD, ACCOUNT, A_LEAD, ACCOUNT, A_LEAD])

  const same = await start({ tokens: { get: () => 'old', renew: (stale) => stale } })
  same.server.keys = ['new']
  expect((await refusalOf(same.amo.leads.get(1001))).kind).toBe('unauthorized')
  expect(pathsOf(same.server)).toEqual([A_LEAD, ACCOUNT])
})

test('a request that asks about the key after another has renewed it takes the new one and spends nothing', async () => {
  const { server } = await start()
  server.keys = ['new']
  const late = Promise.withResolvers<void>()
  const exchanged: string[] = []
  let key = 'old'
  let checks = 0
  const amo = clientOf({
    tokens: {
      get: () => key,
      renew: (stale) => {
        exchanged.push(stale)
        key = 'new'
        return key
      },
    },
    fetch: async (url, init) => {
      if (url.endsWith(ACCOUNT) && ++checks === 2) await late.promise
      return server.fetch(url, init)
    },
  })
  const [first, second] = [amo.leads.get(1001), amo.leads.get(1001)]
  await first
  late.resolve()
  expect(await second).toMatchObject({ id: 1001 })
  expect(exchanged).toEqual(['old'])
})

test('a method that refuses a good key is forbidden, and nothing is exchanged', async () => {
  let renewals = 0
  const renew = () => {
    renewals += 1
    return null
  }
  const { amo, server } = await start({ tokens: { get: () => 'key', renew } })
  server.trap('key_refused_here', { on: LEAD })
  expect(await refusalOf(amo.leads.get(1001))).toMatchObject({
    kind: 'forbidden',
    reason: 'the key is good',
    status: 401,
  })
  expect(pathsOf(server)).toEqual([A_LEAD, ACCOUNT, A_LEAD, A_LEAD])
  /* A method that takes the key at the second try is no fault at all. */
  const other = await start({ tokens: { get: () => 'key', renew } })
  other.server.trap('key_refused_here', { on: LEAD, times: 1 })
  expect(await other.amo.leads.get(1001)).toMatchObject({ id: 1001 })
  expect(renewals).toBe(0)
})

test('a key that was good a while ago is not taken for good once the account refuses it', async () => {
  const { amo, server } = await start({ tokens: { get: () => 'key', renew: () => null } })
  jest.useFakeTimers()
  server.trap('key_refused_here', { on: LEAD })
  expect((await refusalOf(amo.leads.get(1001))).kind).toBe('forbidden')
  await pass(60_000)
  server.keys = ['another']
  expect((await refusalOf(amo.contacts.get(1))).kind).toBe('unauthorized')
})

test('an address that is not let in: the key and its exchange are refused alike', async () => {
  const { server } = await start()
  server.trap('ip_refused')
  let exchanges = 0
  const amo = clientOf({
    fetch: server.fetch,
    tokens: {
      get: () => 'key',
      renew: async () => {
        exchanges += 1
        const answer = await server.fetch(`${ORIGIN}/oauth2/access_token`, { method: 'POST', body: '{}' })
        return answer.ok ? 'new' : null
      },
    },
  })
  expect((await refusalOf(amo.leads.get(1001))).kind).toBe('unauthorized')
  expect(exchanges).toBe(1)
  expect(server.requests.map(({ status }) => status)).toEqual([401, 401, 401])
})

test('what one method or one switch keeps from a good key is said of it alone', async () => {
  const { amo, server } = await start()
  server.trap('admin_only')
  await expect(amo.directory.person(1)).rejects.toMatchObject({ kind: 'forbidden' })
  await expect(amo.directory.people()).rejects.toMatchObject({ kind: 'forbidden' })
  expect(await amo.leads.get(1001)).toMatchObject({ id: 1001 })
  server.trap('switched_off', { on: 'GET /api/v4/leads', text: 'Invalid filter for current account' })
  expect(await refusalOf(amo.leads.pages().next())).toMatchObject({
    kind: 'switched_off',
    faults: [{ path: 'api_filter', code: 'switched_off' }],
  })
  server.trap('switched_off', { on: 'PATCH /api/v4/leads/{id}', status: 422 })
  expect(await refusalOf(amo.leads.update(1001, { price: 1 }))).toMatchObject({
    kind: 'switched_off',
    status: 422,
    faults: [{ path: 'customers' }],
  })
})

test('what is switched off is named by the switch; words that name a wrong value are a wrong value', async () => {
  const refusal = (status: number, body: object) =>
    refusalOf(clientOf({ fetch: async () => json(body, status) }).leads.update(1, { price: 1 }))
  const switches = [
    [400, { detail: 'Integration needs widget to perform this operation' }, 'widget'],
    [400, { detail: 'Channel must be linked to your client, please setup channel first' }, 'channel'],
    [404, { error_type: 'ORIGIN_ACCOUNT_NOT_FOUND', error_code: 404 }, 'channel'],
    [400, { detail: 'Invalid filter for current account' }, 'api_filter'],
    [422, { detail: 'Customers disabled' }, 'customers'],
    [400, { detail: 'Error 425.' }, 'customers'],
    [400, { detail: 'Error 426.' }, 'customers'],
    [422, { detail: 'Statuses not available in segments mode' }, 'customers_mode'],
    [400, { detail: 'Wrong customers mode' }, 'customers_mode'],
  ] as const
  for (const [status, body, path] of switches) {
    expect(await refusal(status, body)).toMatchObject({
      kind: 'switched_off',
      faults: [{ path, code: 'switched_off' }],
    })
  }
  expect((await refusal(400, { detail: 'Error 4250.' })).kind).toBe('invalid')
  expect(await refusal(403, { detail: 'Client UUID mismatch' })).toMatchObject({
    kind: 'invalid',
    faults: [{ path: 'task_type_id', code: 'not_ours' }],
  })
  expect(await refusal(400, { detail: 'Invalid filter task type' })).toMatchObject({
    kind: 'invalid',
    faults: [{ path: 'filter.task_type', code: 'no_such_option' }],
  })
})

test('a 403 is the account’s when the account refuses too; what it says is believed for ten seconds', async () => {
  jest.useFakeTimers()
  let account = 200
  let silenced = 0
  const asking: string[] = []
  const amo = clientOf({
    budget: { turn: async () => 0, limited: () => void (silenced += 1) },
    fetch: async (url) => {
      asking.push(url.slice(ORIGIN.length))
      return url.endsWith(ACCOUNT) ? json({ detail: 'Forbidden' }, account) : json({ detail: 'Forbidden' }, 403)
    },
  })
  const kindAt = async (id: number) => (await refusalOf(amo.leads.get(id))).kind
  expect([await kindAt(1), await kindAt(2)]).toEqual(['forbidden', 'forbidden'])
  expect(asking).toEqual(['/api/v4/leads/1', ACCOUNT, '/api/v4/leads/2'])
  await pass(10_000)
  /* A silent account decides nothing. */
  account = 502
  expect(await kindAt(3)).toBe('forbidden')
  expect(silenced).toBe(0)
  account = 403
  expect(await refusalOf(amo.leads.get(4))).toMatchObject({ kind: 'blocked', status: 403, retryAfterMs: 900_000 })
  expect(silenced).toBe(1)
  expect(asking.slice(-2)).toEqual(['/api/v4/leads/4', ACCOUNT])
})

test('a refusal that says why asks nothing more, nor does one of an address that takes no key', async () => {
  const claims = Buffer.from(JSON.stringify({ scopes: ['crm'] })).toString('base64url')
  const asking: string[] = []
  const refusedWith = (detail: string) =>
    clientOf({
      tokens: { get: () => `head.${claims}.sign` },
      fetch: async (url) => {
        asking.push(new URL(url).pathname)
        return json({ detail }, 403)
      },
    })
  await refusalOf(refusedWith('Invalid scope').leads.get(1))
  await refusalOf(refusedWith('Entity not found or no rights: 5').leads.get(5))
  const chats = refusedWith('Forbidden').transport.with({ origin: 'https://amojo.amocrm.ru', sign: () => ({}) })
  await refusalOf(chats.send('GET /v2/origin/custom/{scope}', { path: { scope: 'a' } }))
  expect(asking).toEqual(['/api/v4/leads/1', '/api/v4/leads/5', '/v2/origin/custom/a'])
})

test('the key is tried on the account itself, also when another host of amo has refused it', async () => {
  const asking: string[] = []
  const amo = clientOf({
    fetch: async (url) => {
      asking.push(url)
      return url.endsWith(ACCOUNT) ? json({}) : json({ detail: 'x' }, 401)
    },
  })
  const drive = amo.transport.with({ origin: 'https://drive-b.amocrm.ru' })
  expect((await refusalOf(drive.send('GET /v1.0/files'))).reason).toBe('the key is good')
  expect(asking.filter((url) => url.endsWith(ACCOUNT))).toEqual([`${ORIGIN}${ACCOUNT}`])
})

test('asked with the rights of a person: a new card is his; a person amo refuses does not make the key dead', async () => {
  let renewals = 0
  const tokens = {
    get: () => 'key',
    renew: () => {
      renewals += 1
      return null
    },
  }
  const users = [{ id: 1, rights: { is_admin: true } }, { id: 7 }, { id: 8, rights: { is_free: true } }]
  const { amo, server } = await start({ tokens }, { users })
  const his = amo.with({ asUser: 7 })
  const { id } = await his.leads.create({ name: 'New' })
  expect(await amo.leads.get(id)).toMatchObject({ responsible_user_id: 7, created_by: 0 })
  expect(await his.call('GET /api/v4/account')).toHaveProperty('current_user_id', 7)
  /* Nought is nobody to amo. */
  expect(await amo.with({ asUser: 0 }).call('GET /api/v4/account')).toHaveProperty('current_user_id', 1)
  for (const asUser of [8, 999]) {
    expect(await refusalOf(amo.with({ asUser }).leads.get(id))).toMatchObject({
      kind: 'forbidden',
      reason: 'the key is good',
    })
  }
  expect(renewals).toBe(0)
  expect(server.requests.at(-1)?.status).toBe(401)
})

test('a read somebody waits for is asked anew after 10 and then 20 seconds; a walk and a write get 30', async () => {
  let arrived = Promise.withResolvers<void>()
  let signal: AbortSignal | null | undefined
  const amo = clientOf({
    fetch: (_url, init) => {
      const silence = Promise.withResolvers<Response>()
      signal = init.signal
      signal?.addEventListener('abort', () => silence.reject(init.signal?.reason))
      arrived.resolve()
      return silence.promise
    },
  })
  jest.useFakeTimers()
  /* How long each attempt is waited for, the pause after it left out. */
  async function waits(asking: Promise<unknown>, ...limits: number[]) {
    const refusal = refusalOf(asking)
    for (const ms of limits) {
      await arrived.promise
      arrived = Promise.withResolvers()
      await pass(ms - 1)
      expect(signal?.aborted).toBeFalse()
      await pass(1)
      expect(signal?.aborted).toBeTrue()
      await pass(1000)
    }
    await refusal
  }
  await waits(amo.with({ attempts: 3 }).leads.get(1), 10_000, 20_000, 30_000)
  await waits(amo.with({ attempts: 1, priority: 'low' }).leads.get(1), 30_000)
  await waits(amo.leads.update(1, { price: 1 }), 30_000)
  await waits(amo.with({ attempts: 2, timeoutsMs: [6000] }).leads.get(1), 6000, 6000)
})

test('what no database takes as a text is taken out of what is read; the same written out stays', async () => {
  const read = (name: string) =>
    clientOf({ fetch: async () => new Response(`{"name":"${name}"}`) }).call('GET /api/v4/account')
  expect(await read(String.raw`a\u0000b`)).toEqual({ name: 'ab' })
  /* Half of a character, however its number is written. */
  expect(await read(String.raw`c\uDC00`)).toEqual({ name: 'c\uFFFD' })
  expect(await read(String.raw`d\ud800`)).toEqual({ name: 'd\uFFFD' })
  expect(await read(String.raw`\ud83d\ude00 \\u0000`)).toEqual({ name: '😀 \\u0000' })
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
  expect(pathsOf(reader.server)).toEqual([A_LEAD, ACCOUNT])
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
  expect(await during('blocked', () => amo.leads.get(1001))).toMatchObject({ kind: 'blocked', scopes: undefined })
  server.trap('blocked', { on: LEAD, times: 1 })
  expect(await refusalOf(amo.leads.get(1001))).toMatchObject({ kind: 'forbidden', scopes: undefined })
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
  /* The account opens to the key: what is refused is the thing alone. */
  const save = (answer: Response) =>
    refusalOf(
      clientOf({ fetch: async (url) => (url.endsWith(ACCOUNT) ? json({}) : answer) }).leads.update(1, { price: 1 }),
    )
  /* The words of the refusal are lost on the way. */
  const cut = (status: number) =>
    new Response(new ReadableStream({ pull: (body) => body.error(new Error('reset')) }), { status })
  expect((await save(cut(402))).kind).toBe('not_paid')
  expect((await save(cut(403))).kind).toBe('forbidden')
  expect((await save(cut(400))).kind).toBe('unknown_outcome')
  /* The reason of a lost body is told: it is what a log has to go on. */
  expect(await save(cut(502))).toMatchObject({ kind: 'unknown_outcome', status: 502, reason: 'Error' })
  expect((await save(new Response('<html>nginx</html>', { status: 404 }))).kind).toBe('unknown_outcome')
  /* By the code alone, whatever a server in front writes. */
  for (const status of [302, 408, 500]) {
    expect((await save(json({ detail: 'Request Timeout' }, status))).kind).toBe('unknown_outcome')
  }
  expect(await save(json({ detail: 'Invalid scope' }, 403))).toMatchObject({ kind: 'forbidden', scopes: undefined })
  expect((await save(json({ detail: 'Duplicated data', 'validation-errors': {} }, 400))).kind).toBe('duplicate')
  /* A call to a phone nobody has is told by its number alone. */
  expect((await save(json({ errors: [{ status: 263, detail: 'Entity not found' }] }, 400))).kind).toBe('not_found')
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
  async function movedTo(origin: string, domain?: string, key = 'key') {
    const homes: string[] = []
    const silence = Promise.withResolvers<Response>()
    const stop = new AbortController()
    const amo = clientOf({
      origin,
      tokens: { get: () => key },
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
  /* The address may name the wrong zone: the key says whose it is. */
  const claims = Buffer.from(JSON.stringify({ base_domain: 'amocrm.com' })).toString('base64url')
  const zoned = await movedTo(ORIGIN, 'example.amocrm.com', `head.${claims}.sign`)
  expect(zoned).toEqual(['moved', 'https://example.amocrm.com', 'https://www.amocrm.com'])
  expect(await movedTo(ORIGIN)).toEqual(['moved', undefined, home])
  /* A server of the project's own (a test server) has a key that is nothing to amo: it is asked itself. */
  const own = 'http://127.0.0.1:5000'
  expect(await movedTo(own, 'other.amocrm.ru')).toEqual(['moved', 'https://other.amocrm.ru', own])
  /* A deadline that is over by the time of the question holds the question too. */
  const stop = new AbortController()
  let isHeld = false
  const late = clientOf({
    fetch: async (url, init) => {
      if (url.includes('/oauth2/')) isHeld = init.signal?.aborted === true
      else stop.abort()
      return new Response('', { status: 401, headers: { 'x-error': 'Account not found' } })
    },
  })
  await refusalOf(late.with({ signal: stop.signal }).leads.get(1))
  expect(isHeld).toBeTrue()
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

/* amo compresses only for who asks: nine times less to carry. The runtime asks, and no header of ours may say otherwise. */
test('amo is asked to compress its answers', async () => {
  let encodings = ''
  using server = Bun.serve({
    port: 0,
    fetch(request) {
      encodings = request.headers.get('accept-encoding') ?? ''
      return Response.json({})
    },
  })
  const amo = createAmo({ origin: server.url.origin, tokens: { get: () => 'key' } })
  await amo.transport.send('GET /api/v4/account')
  expect(encodings).toContain('gzip')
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

/* An account that has changed its address: whoever asks at the former one hears so, and amo's common host tells the new one. */
const MOVED = 'https://other.amocrm.ru'
const DRIVE = 'https://drive-a.amocrm.ru'
function movedAccount() {
  const urls: string[] = []
  const fetch = async (url: string) => {
    urls.push(url)
    if (url.includes('/oauth2/')) return json({ domain: 'other.amocrm.ru' })
    if (url.startsWith(ORIGIN)) return new Response('', { status: 401, headers: { 'x-error': 'Account not found' } })
    return json({})
  }
  return { urls, fetch }
}

test('a client follows its account to a new address and stays there; the store may be a class', async () => {
  class Store {
    origin = ORIGIN
    get() {
      return { key: 'key', origin: this.origin }
    }
    renew() {
      return null
    }
    move(to: string) {
      this.origin = to
    }
  }
  const store = new Store()
  const { urls, fetch } = movedAccount()
  const amo = clientOf({ tokens: store, fetch })
  await amo.transport.send('GET /api/v4/account')
  expect(store.origin).toBe(MOVED)
  urls.length = 0
  await amo.transport.with({ timeoutsMs: [1000] }).send('GET /api/v4/account')
  /* Another host of amo stays itself, wherever the account lives. */
  await amo.transport.with({ origin: DRIVE }).send('GET /v1.0/files')
  await clientOf({ fetch }).transport.with({ origin: DRIVE }).send('GET /v1.0/files')
  expect(urls).toEqual([`${MOVED}/api/v4/account`, `${DRIVE}/v1.0/files`, `${DRIVE}/v1.0/files`])
})

test('a move nobody can write down is `moved`, told once; a key refused before it does not change that', async () => {
  const { urls, fetch } = movedAccount()
  const get = () => ({ key: 'key', origin: ORIGIN })
  for (const tokens of [{ get }, { get, move: () => {} }]) {
    urls.length = 0
    const refusal = await refusalOf(clientOf({ tokens, fetch }).transport.send('GET /api/v4/leads'))
    expect(refusal).toMatchObject({ kind: 'moved', movedTo: MOVED })
    expect(urls).toHaveLength(2)
  }
  let isGone = false
  const amo = clientOf({
    fetch: async (url, init) => {
      if (isGone) return fetch(url)
      return url.endsWith(ACCOUNT) && init.method === 'GET' ? json({}) : json({}, 401)
    },
  })
  const refused = await refusalOf(amo.transport.send('GET /api/v4/leads'))
  expect(refused).toMatchObject({ kind: 'forbidden', reason: 'the key is good' })
  isGone = true
  expect(await refusalOf(amo.transport.send('GET /api/v4/leads'))).toMatchObject({ kind: 'moved', movedTo: MOVED })
})

test('a link is asked as it is: no key, no person, no page header, and its refusal says nothing of the account', async () => {
  const sent: [string, Record<string, string>][] = []
  const tokens = {
    get: (): string => {
      throw new Error('there are no keys')
    },
  }
  const amo = clientOf({
    tokens,
    fetch: async (url, init) => {
      sent.push([url, Object.fromEntries(new Headers(init.headers))])
      return new Response('', { status: 401, headers: { 'x-error': 'Account not found' } })
    },
  })
  const url = 'https://storage.example.com/file'
  const refusal = await refusalOf(amo.with({ asUser: 7 }).transport.send('GET /download', { url }))
  expect(refusal.kind).toBe('unauthorized')
  expect(sent).toEqual([[url, { accept: 'application/json' }]])
})

test('a host with a token of its own: its refusal says nothing of the account, and the token is exchanged once', async () => {
  const urls: string[] = []
  let status = 403
  let renewals = 0
  const amo = clientOf({
    fetch: async (url) => {
      urls.push(url)
      return json({}, status)
    },
  })
  const drive = amo.transport.with({
    origin: DRIVE,
    keyHeader: 'x-auth-token',
    tokens: { get: () => 'token', renew: () => `token-${(renewals += 1)}` },
  })
  await expect(drive.send('GET /v1.0/files')).rejects.toMatchObject({ kind: 'forbidden' })
  status = 401
  await expect(drive.send('GET /v1.0/files')).rejects.toMatchObject({ kind: 'unauthorized' })
  expect(renewals).toBe(1)
  expect(urls).toEqual(Array.from({ length: 3 }, () => `${DRIVE}/v1.0/files`))
})

test('what fails before a write leaves is told as it is, and nothing is sent', async () => {
  let sent = 0
  const fetch = async () => {
    sent += 1
    return json({})
  }
  const broken = clientOf({ fetch, tokens: { get: () => 'key\n' } }).transport
  await expect(broken.send('POST /api/v4/leads', { body: [] })).rejects.toMatchObject({ kind: 'unauthorized' })
  const signed = clientOf({ fetch }).transport.with({
    sign: () => {
      throw new Error('no secret')
    },
  })
  await expect(signed.send('POST /api/v4/leads', { body: [] })).rejects.toThrow('no secret')
  /* The deadline comes between the turn in the queue and the sending. */
  const stop = new AbortController()
  const budget = {
    turn: async () => {
      stop.abort(new Error('mine'))
      return 0
    },
    limited: () => {},
  }
  const late = clientOf({ fetch, budget }).with({ signal: stop.signal })
  await expect(late.transport.send('POST /api/v4/leads', { body: [] })).rejects.toThrow('mine')
  expect(sent).toBe(0)
})

test('a deadline is heard wherever the request waits: the exchange of a key, the queue, the pause', async () => {
  const reason = new Error('mine')
  const heard = async (asking: Promise<unknown>) => {
    await flush()
    expect(Bun.peek.status(asking)).toBe('rejected')
    await expect(asking).rejects.toBe(reason)
  }
  jest.useFakeTimers()
  const budget = createBudget({ perSecond: 1 })
  const queued = new AbortController()
  const slow = clientOf({ budget, fetch: async () => json({}) })
  await slow.transport.send('GET /api/v4/account')
  const second = slow.with({ signal: queued.signal }).transport.send('GET /api/v4/account')
  await flush()
  queued.abort(reason)
  await heard(second)
  const exchange = new AbortController()
  const hangs = clientOf({
    tokens: { get: () => 'key', renew: () => new Promise<string>(() => {}) },
    fetch: async () => json({}, 401),
  })
  const renewing = hangs.with({ signal: exchange.signal }).transport.send('GET /api/v4/account')
  await flush()
  exchange.abort(reason)
  await heard(renewing)
  /* Over while the answer was on its way: there is no pause to sit out. */
  const pause = new AbortController()
  const busy = clientOf({
    fetch: async () => {
      pause.abort(reason)
      return json({}, 503)
    },
  })
  await heard(busy.with({ signal: pause.signal }).transport.send('GET /api/v4/account'))
  /* And one that is over before the call is heard by a store that would never answer. */
  const never = clientOf({ tokens: { get: () => new Promise<string>(() => {}) } })
  await heard(never.with({ signal: AbortSignal.abort(reason) }).transport.send('GET /api/v4/account'))
})

/* A job may make thousands of requests under one signal: what each leaves on it is never collected. */
test('what is done under one signal leaves no listener on it and no clock running', async () => {
  jest.useFakeTimers()
  const { signal } = new AbortController()
  const answers = [
    () => json({}),
    () => json({}, 503),
    () => json({}),
    () => {
      throw Object.assign(new Error('reset'), { code: 'ECONNRESET' })
    },
    () => new Response('', { status: 401, headers: { 'x-error': 'Account not found' } }),
    () => json({ domain: 'other.amocrm.ru' }),
    () => new Response('one two'),
    () => new Response('one two'),
    () => new Response(new ReadableStream({ pull: (body) => body.error(new Error('reset')) })),
    () => new Response(null, { status: 204 }),
  ]
  const amo = clientOf({
    tokens: { get: async () => 'key' },
    fetch: async () => answers.shift()!(),
  }).with({ signal })
  const { transport } = amo
  const download = async () => {
    const answer = await transport.send('GET /api/v4/files', { isStream: true })
    return answer.body as Response
  }
  await transport.send('GET /api/v4/account')
  const repeated = transport.send('GET /api/v4/account')
  await pass(300)
  await repeated
  await refusalOf(transport.send('PATCH /api/v4/leads', { body: [] }))
  await refusalOf(transport.send('GET /api/v4/leads'))
  expect(await (await download()).text()).toBe('one two')
  await (await download()).body?.cancel()
  await expect((await download()).text()).rejects.toThrow('reset')
  await download()
  expect(answers).toEqual([])
  expect(getEventListeners(signal, 'abort')).toEqual([])
  expect(jest.getTimerCount()).toBe(0)
  /* Given up in a pause: the pause does not sit out its time in the background. */
  const stop = new AbortController()
  const busy = clientOf({ fetch: async () => json({}, 503) }).with({ signal: stop.signal })
  const asking = busy.transport.send('GET /api/v4/account')
  await flush()
  expect(jest.getTimerCount()).toBe(1)
  stop.abort(new Error('mine'))
  await expect(asking).rejects.toThrow('mine')
  expect(jest.getTimerCount()).toBe(0)
})

/* The limit of a download holds until its headers: a large file takes as long as it takes. */
test('a download outlives its limit; the caller may still end it', async () => {
  jest.useFakeTimers()
  const stop = new AbortController()
  const amo = clientOf({
    fetch: async (_url, { signal }) =>
      new Response(
        new ReadableStream({
          start(body) {
            signal?.addEventListener('abort', () => body.error(signal.reason))
          },
        }),
      ),
  }).with({ signal: stop.signal })
  const { body } = await amo.transport.send('GET /api/v4/files', { isStream: true })
  const reading = (body as Response).text()
  await pass(60_000)
  expect(Bun.peek.status(reading)).toBe('pending')
  stop.abort(new Error('mine'))
  await expect(reading).rejects.toThrow('mine')
})

/* Words that name what is missing or refused, seen on live accounts (docs/facts.md). */
test.each<[number, object, object]>([
  [400, { errors: [{ code: 226 }] }, { kind: 'not_found', faults: [{ path: '0', code: 'not_found' }] }],
  [
    400,
    { errors: { 1: { code: 404 }, 2: { code: 226 } } },
    {
      kind: 'not_found',
      faults: [
        { path: '1', code: 'not_found' },
        { path: '2', code: 'not_found' },
      ],
    },
  ],
  [400, { errors: { id: 5, code: 404, message: 'Error 282.' } }, { kind: 'not_found' }],
  [400, { detail: 'Error 288.' }, { kind: 'not_found' }],
  [400, { detail: 'Field value not found' }, { kind: 'invalid' }],
  [400, { errors: { key: 'type' } }, { kind: 'invalid', faults: [{ path: 'filter.type', code: 'not_accepted' }] }],
  [
    400,
    { errors: { key: 'type', value: 'incoming_mail' } },
    { kind: 'invalid', faults: [{ path: 'filter.type', code: 'not_accepted', name: 'incoming_mail' }] },
  ],
  [403, { error_type: 'ORIGIN_X' }, { kind: 'forbidden', faults: [{ path: '', code: 'ORIGIN_X' }] }],
  [404, { error_type: 'ORIGIN_Y' }, { kind: 'not_found', faults: [{ path: '', code: 'ORIGIN_Y' }] }],
  [404, { detail: 'Account not found' }, { kind: 'unavailable' }],
])('a %d with %o is told as it is meant', async (status, body, told) => {
  const amo = clientOf({ fetch: async (url) => (url.endsWith(ACCOUNT) ? json({}) : json(body, status)) })
  expect(await refusalOf(amo.with({ attempts: 1 }).transport.send('GET /api/v4/leads'))).toMatchObject(told)
})

/* The value of any filter but `type` may be a person's text: it does not get into an error. */
test('a refused filter names no value but an event type', async () => {
  const body = { errors: { key: 'created_by', value: '375290000001' } }
  const amo = clientOf({ fetch: async (url) => (url.endsWith(ACCOUNT) ? json({}) : json(body, 400)) })
  const error = await refusalOf(amo.with({ attempts: 1 }).transport.send('GET /api/v4/events'))
  expect(error.faults).toEqual([{ path: 'filter.created_by', code: 'not_accepted' }])
})

/* Every section that repeats, over a way out that never answers sensibly. The budget is out of the way: its own silence after
   a 429 is not the pause between repeats. */
const NO_QUEUE: Budget = { turn: async () => 0, limited: () => undefined }
function repeating(options: Pick<AmoOptions, 'pausesMs' | 'fetch'>): Record<string, () => Promise<unknown>> {
  const common = { ...options, budget: NO_QUEUE }
  const amo = clientOf(common)
  const chat = createAmojo({ ...common, channelId: 'c', channelSecret: 's', writes: 'on' }).scope('c_1')
  const message = { type: 'text' as const, text: 'x' }
  return {
    'a read': () => amo.leads.get(1),
    'a read of another manner': () => amo.with({ priority: 'low' }).leads.get(1),
    'the directory': () => amo.directory.pipelines(),
    'the page': () => tasks(createPage({ ...common, origin: ORIGIN })).get(1),
    'a file': () => createFiles(amo).get('00000000-0000-4000-8000-000000000001'),
    'a chat': () => chat.history('chat').next(),
    'a message of a chat': () =>
      chat.send({ msgid: 'm', conversation_id: 'c', sender: { id: 'p', name: 'P' }, message }),
  }
}

test('a repeat waits 0.3, 1 and 3 seconds, or what the tests of a project say, in every section', async () => {
  async function pausesOf(ask: () => Promise<unknown>, sent: () => number, expected: readonly number[]) {
    const refusal = refusalOf(ask())
    await flush()
    for (const [index, ms] of expected.entries()) {
      expect(sent()).toBe(index + 1)
      await pass(ms - 1)
      expect(sent()).toBe(index + 1)
      await pass(1)
    }
    expect(sent()).toBe(expected.length + 1)
    await refusal
  }
  jest.useFakeTimers()
  for (const [pausesMs, expected] of [
    [undefined, [300, 1000, 3000]],
    /* The last one holds for those after it. */
    [
      [40, 5],
      [40, 5, 5],
    ],
  ] as const) {
    let sent = 0
    const answer = async (_url: string, { method }: RequestInit) => {
      sent += 1
      return new Response('', { status: method === 'POST' ? 404 : 502 })
    }
    for (const [what, ask] of Object.entries(repeating({ pausesMs, fetch: answer }))) {
      sent = 0
      /* A new message is sent three times at most. */
      await pausesOf(ask, () => sent, what === 'a message of a chat' ? expected.slice(0, 2) : expected)
    }
  }
})
