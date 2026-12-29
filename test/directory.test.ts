import { afterEach, expect, jest, setSystemTime, test } from 'bun:test'
import { getEventListeners } from 'node:events'

import { type AmoOptions, type Cached, createAmo, createBudget, createMemoryCache } from '../src/index.ts'
import { type AmoServer, startAmo } from '../src/test/index.ts'
import { clientOf, flush, json, pass } from './support.ts'

/* FIELDS, STAGES AND PEOPLE: asked when needed, remembered for minutes, asked again for what is missing. */

const servers: AmoServer[] = []
afterEach(async () => {
  jest.useRealTimers()
  setSystemTime()
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

const later = (ms: number) => setSystemTime(Date.now() + ms)
const MINUTE = 60_000

async function start(options: Partial<AmoOptions> = {}) {
  const server = await startAmo({
    fields: { leads: [{ id: 501, type: 'select', name: 'Source', enums: [{ id: 1, value: 'Site' }] }] },
    users: [{ id: 77, name: 'Example Person' }],
  })
  servers.push(server)
  const amo = createAmo({
    origin: 'https://example.amocrm.ru',
    tokens: { get: () => 'key' },
    budget: createBudget({ perSecond: 1000 }),
    fetch: server.fetch,
    ...options,
  })
  return { server, amo }
}
const asked = (server: AmoServer, path: string): number =>
  server.requests.filter((request) => request.path.includes(path)).length

test('fields are asked once in ten minutes', async () => {
  const { amo, server } = await start()
  await amo.directory.field('leads', 501)
  later(9 * MINUTE)
  await amo.directory.field('leads', 501)
  expect(asked(server, 'custom_fields')).toBe(1)
  later(2 * MINUTE)
  await amo.directory.field('leads', 501)
  expect(asked(server, 'custom_fields')).toBe(2)
})

test('twenty visitors, each with a deadline of his own, ask once; one who leaves takes nothing from the rest', async () => {
  const { amo, server } = await start()
  const leaver = new AbortController()
  const asking = Array.from({ length: 20 }, (_, visitor) => {
    const { signal } = visitor === 0 ? leaver : new AbortController()
    return amo.with({ signal }).directory.field('leads', 501)
  })
  leaver.abort(new Error('gone'))
  const [first, ...rest] = await Promise.allSettled(asking)
  expect(first).toMatchObject({ status: 'rejected', reason: { message: 'gone' } })
  expect(rest.map(({ status }) => status)).toEqual(Array.from({ length: 19 }, () => 'fulfilled'))
  expect(asked(server, 'custom_fields')).toBe(1)
})

test('whoever has no time left hears his own reason and asks nothing', async () => {
  let sent = 0
  const amo = clientOf({
    fetch: async () => {
      sent += 1
      return json({})
    },
  })
  const late = amo.with({ signal: AbortSignal.abort(new Error('late')) })
  await expect(late.directory.fields('leads')).rejects.toThrow('late')
  /* A question under way leaves some turns later. */
  await flush()
  expect(sent).toBe(0)
})

test('a field and an option made a minute ago are found, a dead one does not ask amo every time', async () => {
  const { amo, server } = await start()
  expect(await amo.directory.field('leads', 502)).toBeNull()
  const field = server.world.fields.leads.find(({ id }) => id === 501)
  if (!field) throw new Error('no field')
  field.enums?.push({ id: 2, value: 'Phone', sort: 2 })
  later(MINUTE)
  expect((await amo.directory.check('leads', { 501: 'Phone' })).problems).toEqual([])
  server.world.fields.leads.push({ ...field, id: 502, name: 'New' })
  later(MINUTE)
  expect(await amo.directory.field('leads', 502)).toMatchObject({ name: 'New' })
  const before = asked(server, 'custom_fields')
  await amo.directory.field('leads', 404)
  await amo.directory.field('leads', 404)
  expect(asked(server, 'custom_fields')).toBe(before)
})

test('when amo is silent a known answer serves after two seconds, or at the deadline; people get a minute', async () => {
  const { server } = await start()
  const spoken = Promise.withResolvers<void>()
  let isSilent = false
  /* A silence that can be broken: what was asked during it is answered at the end, and nothing is left under way. */
  const amo = clientOf({
    fetch: async (url, init) => {
      if (!isSilent) return server.fetch(url, init)
      await spoken.promise
      return server.fetch(url, { ...init, signal: undefined })
    },
  })
  const [pipelines, people] = [await amo.directory.pipelines(), await amo.directory.people()]
  jest.useFakeTimers()
  later(60 * MINUTE)
  isSilent = true
  const unheard = amo.directory.account()
  const patient = amo.directory.pipelines()
  const hasty = amo.with({ signal: AbortSignal.timeout(100) }).directory.pipelines()
  const slow = amo.directory.people()
  await pass(100)
  expect(Bun.peek.status(hasty)).toBe('fulfilled')
  await pass(1899)
  expect(Bun.peek.status(patient)).toBe('pending')
  await pass(1)
  expect(Bun.peek.status(patient)).toBe('fulfilled')
  expect([await patient, await hasty]).toEqual([pipelines, pipelines])
  /* With nothing to put in its place the answer is waited for. */
  expect(Bun.peek.status(unheard)).toBe('pending')
  /* Half a minute is what the list of people takes on a large account. */
  expect(Bun.peek.status(slow)).toBe('pending')
  await pass(58_000)
  expect(await slow).toEqual(people)
  spoken.resolve()
  await Promise.all([unheard, amo.directory.pipelines(), amo.directory.people()])
})

test('only a known answer that holds what is looked for, and not older than a day, stands in for a silent amo', async () => {
  const cache = createMemoryCache()
  const { amo, server } = await start({ cache })
  const [{ id } = { id: 0 }] = await amo.directory.pipelines()
  await amo.directory.fields('leads')
  expect(await amo.directory.person(78)).toBeNull()
  /* Nothing can be asked: silence without its waiting. */
  const budget = { turn: async () => 1000, limited: () => undefined }
  const silent = clientOf({ cache, budget, fetch: server.fetch })
  later(60 * MINUTE)
  expect(await silent.directory.field('leads', 501)).toMatchObject({ name: 'Source' })
  for (const asking of [
    () => silent.directory.field('leads', 502),
    () => silent.directory.check('leads', { 502: 'x' }),
    () => silent.directory.stage(id + 1, 142),
    () => silent.directory.isIncoming({ pipeline_id: id + 1, status_id: 142, responsible_user_id: 77 }),
    () => silent.directory.person(78),
  ]) {
    await expect(asking()).rejects.toMatchObject({ kind: 'limited' })
  }
  later(24 * 60 * MINUTE)
  await expect(silent.directory.field('leads', 501)).rejects.toMatchObject({ kind: 'limited' })

  /* Nonsense is silence too, a refusal is not. */
  server.trap('no_list', { times: 1 })
  later(-24 * 60 * MINUTE)
  expect(await amo.directory.pipelines()).toMatchObject([{ id }])
  server.trap('blocked', { on: 'GET /api/v4/leads/pipelines' })
  await expect(amo.directory.pipelines()).rejects.toMatchObject({ kind: 'forbidden' })
})

test('a dictionary that cannot be read whole is a failure and is not remembered', async () => {
  const { amo, server } = await start()
  const failure = { kind: 'unavailable' }
  for (const trap of ['no_list', 'bad_element'] as const) {
    const remove = server.trap(trap)
    await expect(amo.directory.fields('leads')).rejects.toMatchObject(failure)
    await expect(amo.directory.pipelines()).rejects.toMatchObject(failure)
    remove()
  }
  expect(await amo.directory.field('leads', 501)).toMatchObject({ name: 'Source' })
  /* An account without a single pipeline does not exist. */
  server.world.pipelines.clear()
  await expect(amo.directory.pipelines()).rejects.toMatchObject(failure)
})

test('a stage goes by its pipeline too, and the incoming one is told', async () => {
  const { amo } = await start()
  const [pipeline] = await amo.directory.pipelines()
  if (!pipeline) throw new Error('no pipeline')
  const [incoming, first] = pipeline._embedded.statuses.toSorted((a, b) => a.sort - b.sort)
  if (!incoming || !first) throw new Error('no stages')
  expect(await amo.directory.stage(pipeline.id, 142)).toMatchObject({ id: 142 })
  expect(await amo.directory.stage(pipeline.id + 1, 142)).toBeNull()
  const at = { pipeline_id: pipeline.id, responsible_user_id: 77 }
  expect(await amo.directory.isIncoming({ ...at, status_id: incoming.id })).toBeTrue()
  expect(await amo.directory.isIncoming({ ...at, status_id: first.id })).toBeFalse()
  /* «No» would have the request accepted by the next write. */
  await expect(amo.directory.isIncoming({ ...at, status_id: 999 })).rejects.toMatchObject({
    kind: 'not_found',
    faults: [{ code: 'unknown_stage' }],
  })
  expect(await amo.directory.isIncoming({ ...at, status_id: 999, responsible_user_id: 0 })).toBeTrue()
})

test('a person amo does not know any more is null, and so is nobody', async () => {
  const { amo, server } = await start()
  expect(await amo.directory.person(77)).toMatchObject({ name: 'Example Person' })
  expect(await amo.directory.person(78)).toBeNull()
  const before = server.requests.length
  expect(await amo.directory.person(0)).toBeNull()
  expect(await amo.directory.person(77)).toMatchObject({ id: 77 })
  expect(server.requests).toHaveLength(before)
  /* A page of a server in front of amo says nothing of the person. */
  const pages = [new Response('<html>not found</html>', { status: 404 })]
  const front = clientOf({ fetch: async (url, init) => pages.shift() ?? server.fetch(url, init) })
  expect(await front.directory.person(77)).toMatchObject({ id: 77 })
})

test('the memory is dated by the moment of the question; a date from the future is not believed', async () => {
  let row: Cached | undefined
  const cache = {
    get: () => row,
    set: (_key: string, entry: Cached) => {
      row = entry
      /* The answer is at hand whether it could be written down or not. */
      throw new Error('the table is locked')
    },
  }
  let sent = 0
  const amo = clientOf({
    cache,
    fetch: async () => {
      sent += 1
      later(MINUTE)
      return json({ _embedded: { custom_fields: [{ id: 501, name: 'Source', type: 'text' }] } })
    },
  })
  const from = Date.now()
  expect(await amo.directory.field('leads', 501)).toMatchObject({ id: 501 })
  expect((row?.at ?? 0) - from).toBeLessThan(MINUTE)
  /* Another program on the same table has asked since. */
  row = { at: Date.now(), value: [{ id: 503, name: 'Theirs', type: 'text' }] }
  expect(await amo.directory.field('leads', 503)).toMatchObject({ name: 'Theirs' })
  expect(sent).toBe(1)
  row = { ...row, at: Date.now() + 24 * 60 * MINUTE }
  await amo.directory.fields('leads')
  expect(sent).toBe(2)
})

test('one memory for several accounts keeps them apart', async () => {
  const cache = createMemoryCache()
  const first = await start({ cache })
  const second = await start({ cache, origin: 'https://other.amocrm.ru' })
  const field = second.server.world.fields.leads.find(({ id }) => id === 501)
  if (field) field.name = 'Theirs'
  expect(await first.amo.directory.field('leads', 501)).toMatchObject({ name: 'Source' })
  expect(await second.amo.directory.field('leads', 501)).toMatchObject({ name: 'Theirs' })
})

test('the memory may be a table of the project; what does not read any more is asked anew', async () => {
  const table = new Map<string, string>()
  const cache = {
    get: async (key: string): Promise<Cached | undefined> => {
      const row = table.get(key)
      return row === undefined ? undefined : JSON.parse(row)
    },
    set: async (key: string, entry: Cached) => {
      table.set(key, JSON.stringify(entry))
    },
  }
  const { amo, server } = await start({ cache })
  await amo.directory.account()
  const second = await createSecond()
  expect(await second.directory.account()).toMatchObject({ _embedded: { datetime_settings: {} } })
  expect(asked(server, '/account')).toBe(1)
  for (const key of table.keys())
    table.set(key, JSON.stringify({ at: Date.now(), value: { from: 'an older version' } }))
  expect(await (await createSecond()).directory.account()).toMatchObject({ subdomain: expect.any(String) })
  expect(asked(server, '/account')).toBe(2)

  async function createSecond() {
    return createAmo({ origin: 'https://example.amocrm.ru', tokens: { get: () => 'key' }, fetch: server.fetch, cache })
  }
})

const oneField = (name: string) => json({ _embedded: { custom_fields: [{ id: 501, name, type: 'text' }] } })
const never = () => new Promise<Response>(() => {})

test('a list of nought has no fields; forgetting the fields of one kind leaves the others remembered', async () => {
  const { amo, server } = await start()
  await expect(amo.directory.fields({ catalog: 0 })).rejects.toMatchObject({ kind: 'invalid' })
  expect(server.requests).toEqual([])
  await amo.directory.fields('leads')
  await amo.directory.fields('contacts')
  await amo.directory.forget('fields', 'leads')
  await amo.directory.fields('leads')
  await amo.directory.fields('contacts')
  expect(asked(server, 'custom_fields')).toBe(3)
})

test('a look under a long-lived signal leaves no listener on it and no clock running', async () => {
  const { server } = await start()
  const { signal } = new AbortController()
  const amo = clientOf({ fetch: server.fetch }).with({ signal })
  jest.useFakeTimers()
  await amo.directory.field('leads', 501)
  /* The second look has an answer to fall back on, so it gives amo only two seconds. */
  later(11 * MINUTE)
  await amo.directory.field('leads', 501)
  expect(asked(server, 'custom_fields')).toBe(2)
  expect(getEventListeners(signal, 'abort')).toEqual([])
  expect(jest.getTimerCount()).toBe(0)
})

test('two programs that ask in one millisecond: the answer that came first stays for both', async () => {
  setSystemTime(new Date(1_800_000_000_000))
  const cache = createMemoryCache()
  const gate = Promise.withResolvers<void>()
  const program = (fetch: () => Promise<Response>) => clientOf({ cache, fetch }).directory
  const first = program(async () => {
    await gate.promise
    return oneField('Older')
  }).field('leads', 501)
  expect(await program(async () => oneField('Newer')).field('leads', 501)).toMatchObject({ name: 'Newer' })
  gate.resolve()
  expect(await first).toMatchObject({ name: 'Older' })
  expect(await program(never).field('leads', 501)).toMatchObject({ name: 'Newer' })
})

test('an answer asked for in the very millisecond of a write may be of before it: it is not kept', async () => {
  setSystemTime(new Date(1_800_000_000_000))
  const cache = createMemoryCache()
  const asking = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const first = clientOf({
    cache,
    fetch: async () => {
      asking.resolve()
      await gate.promise
      return oneField('Older')
    },
  }).directory.field('leads', 501)
  await asking.promise
  await clientOf({ cache, fetch: never }).directory.forget('fields')
  gate.resolve()
  await first
  /* A program whose queue is closed has only what is remembered to answer with. */
  const budget = { turn: async () => 60_000, limited: () => {} }
  const silent = clientOf({ cache, budget, fetch: never }).directory
  await expect(silent.field('leads', 501)).rejects.toMatchObject({ kind: 'limited' })
})

test('a look after a write of ours asks anew, even within the millisecond of the question before it', async () => {
  setSystemTime(new Date(1_800_000_000_000))
  const asking = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  let sent = 0
  const { directory } = clientOf({
    fetch: async () => {
      sent += 1
      asking.resolve()
      await gate.promise
      return oneField('Field')
    },
  })
  const before = directory.fields('leads')
  await asking.promise
  await directory.forget('fields')
  const after = directory.fields('leads')
  gate.resolve()
  await Promise.all([before, after])
  expect(sent).toBe(2)
})
