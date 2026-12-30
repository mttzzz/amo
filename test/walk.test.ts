import { afterEach, describe, expect, test } from 'bun:test'
import { setImmediate } from 'node:timers/promises'

import type { Event } from '../src/events.ts'
import { type Amo, type AmoError, type AmoOptions, createAmo, createBudget } from '../src/index.ts'
import { createPrivate } from '../src/private/index.ts'
import { type AmoServer, startAmo, type StartOptions, type TrapName, type TrapOptions } from '../src/test/index.ts'
import type { Lead, Note, Task, World } from '../src/test/types.ts'
import { addUnsorted, blank, emit } from '../src/test/world.ts'
import { follow } from '../src/walk/follow.ts'
import {
  type Cursor,
  createWalk,
  type Feed,
  FOLLOW_UP_TYPES,
  type Gone,
  type LetGo,
  type Steps,
  type Walk,
  type WalkOptions,
} from '../src/walk/index.ts'
import { pageAt } from '../src/walk/page.ts'
import { clientOf, refusalOf } from './support.ts'

/* READING A WHOLE ACCOUNT: nothing may be missed, whatever happens in it meanwhile, and whatever amo does not say. */

/* The clock of the account and of the walk: it moves only when a test says so. */
const T = 1_800_000_000
const servers: AmoServer[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

interface Bench {
  server: AmoServer
  amo: Amo
  walk: Walk
  clock: { now: number }
}

async function start(
  seed: StartOptions = {},
  options: WalkOptions = {},
  client: Partial<AmoOptions> = {},
): Promise<Bench> {
  const clock = { now: T }
  const server = await startAmo({ now: () => clock.now, ...seed })
  servers.push(server)
  const amo = clientOf({ fetch: server.fetch, ...client })
  return { server, amo, walk: createWalk(amo, { now: () => clock.now, ...options }), clock }
}

/** Every id that steps of the walk give, one entry each time it is given. */
/* An answer changed on the way keeps amo's clock, as a project's own `fetch` has to. */
const passed = (answer: Response, body: unknown) =>
  Response.json(body, { headers: { date: answer.headers.get('date') ?? '' } })

async function given<F extends Feed>(walk: Walk, cursors: Cursor<F>[]): Promise<(number | string)[]> {
  const ids: (number | string)[] = []
  for await (const step of walk.run(cursors)) ids.push(...idsOf(step.items))
  return ids
}
/** What the walk fails with: a feed's failure as its step tells it. */
async function failureOf<F extends Feed>(walk: Walk, cursors: Cursor<F>[]): Promise<AmoError> {
  let failure: AmoError | undefined
  for await (const step of walk.run(cursors)) failure = step.failure ?? failure
  if (!failure) throw new Error('expected a feed to fail')
  return failure
}
/* Every element is known by `id`, an incoming request by `uid`. */
function idsOf(items: readonly object[]): (number | string)[] {
  return items.map((item): number | string => Reflect.get(item, 'id') ?? Reflect.get(item, 'uid'))
}
const unique = (ids: (number | string)[]) => [...new Set(ids)].map(Number).toSorted((a, b) => a - b)
const range = (from: number, count: number) => Array.from({ length: count }, (_, index) => from + index)
const sorted = (ids: number[]) => ids.toSorted((a, b) => a - b)

/** Leads of the ids from 1000 on, changed one a second, the last of them a minute before `T`. */
const leads = (count: number, over: (index: number) => object = () => ({})) =>
  range(0, count).map((index) => ({ id: 1000 + index, updated_at: T - 60 - count + index, ...over(index) }))

describe('a load', () => {
  test('gives every card, newest windows first or from the beginning', async () => {
    const seed = { leads: leads(40, (index) => ({ updated_at: T - index * 86_400 * 3 })) }
    const { walk } = await start(seed, { pageSize: 7, windowItems: 14 })
    const newest = await given(walk, [walk.load('leads')])
    expect(unique(newest)).toEqual(range(1000, 40))
    /* The newest come first: a load that is stopped has the fresh ones. */
    expect(newest.indexOf(1000)).toBeLessThan(newest.indexOf(1039))
    expect(unique(await given(walk, [walk.load('leads', { newest: false })]))).toEqual(range(1000, 40))
    const bounded = await given(walk, [walk.load('leads', { from: T - 86_400 * 30, to: T - 86_400 * 3 })])
    /* A second to spare on both sides: what lies on the border comes, and may come from the next range too. */
    expect(unique(bounded)).toEqual(range(1001, 10))
  })

  test('stopped after any step goes on from the stored cursor, in another process', async () => {
    const { walk, amo, clock } = await start({ leads: leads(33) }, { pageSize: 5, windowItems: 8 })
    let cursor: Cursor<'leads'> = walk.load('leads')
    const ids: number[] = []
    for (let steps = 0; steps < 500; steps += 1) {
      const fresh = createWalk(amo, { now: () => clock.now, pageSize: 5, windowItems: 8 })
      const step = await fresh.step(JSON.parse(JSON.stringify(cursor)) as Cursor<'leads'>)
      ids.push(...step.items.map(({ id }) => id))
      cursor = step.cursor
      if (step.done) break
    }
    expect(unique(ids)).toEqual(range(1000, 33))
  })

  test('misses nobody when those already read leave the window between two pages', async () => {
    const { walk, server, clock } = await start({ leads: leads(60) }, { pageSize: 10 })
    const cursor = walk.load('leads')
    const ids: number[] = []
    for await (const step of walk.run([cursor])) {
      ids.push(...step.items.map(({ id }) => id))
      if (ids.length !== 20) continue
      /* Changed while the walk runs: they move out of its window, and all after them shift back. */
      clock.now += 100
      for (const id of range(1000, 15)) server.world.leads.get(id)!.updated_at = clock.now
    }
    expect(unique(ids)).toEqual(range(1000, 60))
  })

  test('reads a second that holds more than many pages, for each kind of list', async () => {
    const many = 3000
    const { walk } = await start(
      {
        leads: range(1000, many).map((id) => ({ id, updated_at: T - 100 })),
        tasks: range(1, many).map((id) => ({ id, updated_at: T - 100, complete_till: T })),
        notes: range(1, many).map((id) => ({ id, entity_id: 1000, updated_at: T - 100 })),
      },
      { windowItems: 500 },
    )
    for (const feed of ['leads', 'tasks', 'notes:leads'] as const) {
      const ids = await given(walk, [walk.load(feed)])
      expect(unique(ids)).toHaveLength(many)
    }
  })

  test('ranges of one feed run side by side, each told by its place among the cursors', async () => {
    const { walk } = await start({ leads: leads(30, (index) => ({ updated_at: T - index * 86_400 })) }, { pageSize: 5 })
    const cursors = [walk.load('leads', { to: T - 15 * 86_400 }), walk.load('leads', { from: T - 15 * 86_400 + 1 })]
    const found: number[][] = [[], []]
    for await (const step of walk.run(cursors)) found[step.index]!.push(...step.items.map(({ id }) => id))
    /* A second to spare on both sides: the card next to the border comes from both ranges. */
    expect(unique(found[1]!)).toEqual(range(1000, 16))
    expect(unique(found[0]!)).toEqual(range(1015, 15))
  })

  test('asks the same page once more when one in the middle of a window goes unanswered', async () => {
    const { walk, server } = await start({ leads: leads(40) }, { pageSize: 10 })
    const ids: number[] = []
    let steps = 0
    for await (const step of walk.run([walk.load('leads')])) {
      ids.push(...step.items.map(({ id }) => id))
      steps += 1
      if (steps === 2) server.trap('unavailable', { on: 'GET /api/v4/leads', times: 1 })
    }
    expect(unique(ids)).toEqual(range(1000, 40))
    const asked = server.requests.map(({ query }) => JSON.stringify(query))
    expect(asked[2]).toBe(asked[3])
  })

  test('takes a page that is one short and without `next` for no end', async () => {
    const { walk, server } = await start({ leads: leads(600) })
    server.trap('short_page', { on: 'GET /api/v4/leads' })
    expect(unique(await given(walk, [walk.load('leads')]))).toEqual(range(1000, 600))
  })

  test('takes the deals among the incoming requests, which the list leaves out', async () => {
    const { walk, server } = await start({ leads: leads(3) })
    const incoming = server.world.leads.get(1001)!
    Object.assign(incoming, { status_id: 101, responsible_user_id: 0 })
    expect(unique(await given(walk, [walk.load('leads')]))).toEqual([1000, 1001, 1002])
  })

  test('has nothing to look for where no pipeline takes requests', async () => {
    const { walk, server } = await start({
      pipelines: [{ id: 100, is_unsorted_on: false, _embedded: { statuses: [{ id: 102, type: 0 }] } }],
      leads: leads(3),
    })
    expect(unique(await given(walk, [walk.load('leads')]))).toEqual([1000, 1001, 1002])
    expect(server.requests.some(({ query }) => query.some(([name]) => name.startsWith('filter[statuses]')))).toBeFalse()
  })

  test('reads elements, buyers and requests, which have no filter by time', async () => {
    const { walk, amo, server } = await start(
      {
        account: { customers_mode: 'segments' },
        catalogs: [{ id: 60, name: 'Goods' }],
        catalogElements: range(1, 30).map((id) => ({ id, catalog_id: 60 })),
        customers: range(1, 23).map((id) => ({ id })),
      },
      { pageSize: 5 },
    )
    const elements = await given(walk, [walk.load('elements:60')])
    expect(unique(elements)).toEqual(range(1, 30))
    expect(unique(await given(walk, [walk.load('customers')]))).toEqual(range(1, 23))
    for (const source of range(1, 14))
      await amo.unsorted.addForm({
        source_name: 'site',
        source_uid: `request-${source}`,
        created_at: T - source,
        metadata: { form_id: '1', form_name: 'f', form_page: 'https://example.com', form_sent_at: T - source },
      })
    server.requests.length = 0
    const requests = await given(walk, [walk.load('unsorted')])
    expect(new Set(requests)).toHaveProperty('size', 14)
  })

  test('reads incoming requests of several pages twice, in pages of two sizes', async () => {
    const server = await startAmo({ now: T })
    servers.push(server)
    for (const index of range(1, 14))
      addUnsorted(server.world, { pipeline_id: 100, _embedded: { leads: [], contacts: [], companies: [] } }, T - index)
    /* Requests of one second have no order: the pages of one reading may lose the same one every time. */
    const lost = [...server.world.unsorted.keys()][7]!
    /* The same question gets the same answer: what a page of the first reading leaves out, it leaves out again. */
    const lossyPages = new Set<string>()
    let isAgain = false
    const lossy: AmoOptions['fetch'] = async (url, init) => {
      const answer = await server.fetch(url, init)
      const question = new URL(url).search
      if (!isAgain) lossyPages.add(question)
      if (!lossyPages.has(question) || answer.status !== 200) return answer
      const body = (await answer.json()) as { _embedded: { unsorted: { uid: string }[] } }
      body._embedded.unsorted = body._embedded.unsorted.filter(({ uid }) => uid !== lost)
      return passed(answer, body)
    }
    const walk = createWalk(clientOf({ fetch: lossy }), { now: () => T, pageSize: 5 })
    const uids: string[] = []
    let cursor = walk.load('unsorted')
    for (let steps = 0; steps < 100; steps += 1) {
      const step = await walk.step(cursor)
      cursor = step.cursor
      isAgain ||= cursor.window?.lane === 1
      uids.push(...step.items.map(({ uid }) => uid))
      if (step.done) break
    }
    expect(new Set(uids).size).toBe(14)
  })

  test('reads requests gone from its head during the second reading again, from the head', async () => {
    const server = await startAmo({ now: T })
    servers.push(server)
    for (const index of range(1, 40))
      addUnsorted(server.world, { pipeline_id: 100, _embedded: { leads: [], contacts: [], companies: [] } }, T - index)
    const all = [...server.world.unsorted.keys()]
    const lost = all[19]!
    let isAgain = false
    const lossy: AmoOptions['fetch'] = async (url, init) => {
      const answer = await server.fetch(url, init)
      if (isAgain || answer.status !== 200) return answer
      const body = (await answer.json()) as { _embedded: { unsorted: { uid: string }[] } }
      body._embedded.unsorted = body._embedded.unsorted.filter(({ uid }) => uid !== lost)
      return passed(answer, body)
    }
    const walk = createWalk(clientOf({ fetch: lossy }), { now: () => T, pageSize: 5 })
    const uids = new Set<string>()
    let cursor = walk.load('unsorted')
    let isGone = false
    for (let steps = 0; steps < 200; steps += 1) {
      const step = await walk.step(cursor)
      cursor = step.cursor
      isAgain ||= cursor.window?.lane === 1
      for (const { uid } of step.items) uids.add(uid)
      /* Sixteen newer than the one still unread are accepted by people. */
      if (!isGone && cursor.window?.lane === 1 && cursor.window.offset >= 12) {
        isGone = true
        for (const uid of all.slice(0, 16)) server.world.unsorted.delete(uid)
      }
      if (step.done) break
    }
    expect(isGone).toBeTrue()
    expect(uids.has(lost)).toBeTrue()
  })

  test('reads elements whole even when some are removed between two pages', async () => {
    const { walk, server } = await start(
      { catalogs: [{ id: 60, name: 'Goods' }], catalogElements: range(1, 30).map((id) => ({ id, catalog_id: 60 })) },
      { pageSize: 5 },
    )
    const ids: number[] = []
    for await (const step of walk.run([walk.load('elements:60')])) {
      ids.push(...step.items.map(({ id }) => id))
      if (ids.length === 10) for (const id of range(21, 10)) server.world.catalogElements.delete(id)
    }
    expect(unique(ids).filter((id) => id <= 20)).toEqual(range(1, 20))
  })

  test('reads the notes of buyers one buyer after another', async () => {
    const { walk } = await start(
      {
        account: { customers_mode: 'segments' },
        customers: range(1, 12).map((id) => ({ id })),
        notes: range(1, 40).map((id) => ({
          id,
          entity_type: 'customers',
          entity_id: (id % 12) + 1,
          updated_at: T - id,
        })),
      },
      { pageSize: 5 },
    )
    expect(unique(await given(walk, [walk.load('notes:customers')]))).toEqual(range(1, 40))
  })
})

describe('events', () => {
  const events = (count: number, at: (index: number) => number) =>
    range(1, count).map((index) => ({
      id: `e${String(index).padStart(6, '0')}`,
      type: 'lead_added',
      entity_id: 1000 + index,
      entity_type: 'lead' as const,
      created_at: at(index),
    }))

  test('are read by shrinking the range, a second of thousands page by page', async () => {
    const seed = [
      ...events(3000, () => T - 100),
      ...range(3001, 200).map((index) => ({
        id: `e${String(index).padStart(6, '0')}`,
        type: 'lead_added',
        entity_id: 1000 + index,
        entity_type: 'lead' as const,
        created_at: T - 101 - (index % 50),
      })),
    ]
    const { walk, server } = await start({ events: seed })
    const ids = await given(walk, [walk.load('events')])
    expect(new Set(ids).size).toBe(3200)
    /* No deep page of the whole list: only of the second that does not fit, and of the one before it, whose range holds
       a part of the crowded one too. */
    const deep = server.requests.filter(({ query }) => Number(new URLSearchParams(query).get('page')) > 1)
    const from = deep.map(({ query }) => Number(new URLSearchParams(query).get('filter[created_at][from]')))
    expect(Math.min(...from)).toBeGreaterThanOrEqual(T - 101)
  })

  test('whose pages overlap inside a full second do not pass for a page asked in vain', async () => {
    const crowd = range(1, 30).map((index) => ({
      id: `c${String(index).padStart(3, '0')}`,
      type: 'lead_added',
      entity_id: index,
      created_at: T - 100,
    }))
    const alone = { id: 'z', type: 'lead_added', entity_id: 99, created_at: T - 200 }
    const { walk, server } = await start({ events: [...crowd, alone] }, { pageSize: 8 })
    server.trap('loose_seconds')
    const ids = await given(walk, [walk.load('events')])
    /* amo has no order inside a second: all of a full one cannot be promised, the rest can. */
    expect(new Set(ids).size).toBeGreaterThan(25)
    expect(ids).toContain('z')
  })

  test('never come with half of a second that lies before what is asked', async () => {
    const at = (id: string, type: string, created_at: number) => ({ id, type, entity_id: 7, created_at })
    const { walk } = await start(
      {
        events: [
          at('a', 'lead_added', T - 10),
          at('b', 'lead_added', T - 20),
          at('b2', 'lead_added', T - 21),
          at('b3', 'lead_added', T - 22),
          at('c', 'lead_deleted', T - 30),
          at('d', 'lead_restored', T - 30),
        ],
      },
      { pageSize: 5 },
    )
    /* A page ends inside that second: a deletion told without the restore that followed it would remove a live card. */
    const cursor = walk.load('events', { from: T - 29, to: T })
    expect(await given(walk, [cursor])).toEqual(['a', 'b', 'b2', 'b3'])
  })

  test('of one type only when only that is wanted', async () => {
    const { walk } = await start({
      events: [...events(5, (index) => T - index), { id: 'x', type: 'lead_deleted', entity_id: 1, created_at: T - 1 }],
    })
    expect(await given(walk, [walk.load('events', { types: ['lead_deleted'] })])).toEqual(['x'])
  })
})

describe('what amo answers wrongly', () => {
  test('a range too heavy to answer is split until it does, remembered, and widened again', async () => {
    const seed = { leads: leads(30, (index) => ({ updated_at: T - index * 86_400 })) }
    const { walk, server } = await start(seed)
    server.trap('heavy_range', { wider: 86_400 * 8, status: 504 })
    const widths: number[] = []
    const ids: number[] = []
    let failures = 0
    for await (const step of walk.run([walk.load('leads')])) {
      ids.push(...step.items.map(({ id }) => id))
      widths.push(step.cursor.width)
      if (step.failure) failures += 1
    }
    expect(unique(ids)).toEqual(range(1000, 30))
    expect(failures).toBeGreaterThan(0)
    expect(Math.min(...widths)).toBeLessThanOrEqual(86_400 * 8)
    expect(Math.max(...widths.slice(widths.indexOf(Math.min(...widths))))).toBeGreaterThan(Math.min(...widths))
    const asked = server.requests.map(({ query }) => JSON.stringify(query))
    const times = Math.max(...asked.map((one) => asked.filter((other) => other === one).length))
    expect(times).toBe(1)
    /* Seconds of real waiting: every range that hangs runs into the deadline. */
  }, 20_000)

  test('a range that never answers is given up as unavailable, not asked for ever', async () => {
    const { server, amo, clock } = await start({ leads: leads(3) })
    server.trap('heavy_range', { wider: 0 })
    const impatient = createWalk(amo.with({ timeoutsMs: [20] }), { now: () => clock.now })
    let steps = 0
    let kind: string | undefined
    for await (const step of impatient.run([impatient.load('leads')])) {
      steps += 1
      kind = step.failure?.kind
    }
    expect(kind).toBe('unavailable')
    expect(steps).toBeLessThan(10)
    expect(server.requests.length).toBeLessThan(10)
  })

  test('a second that cannot be split is asked in smaller pages, and no question more than three times', async () => {
    const { walk, server } = await start({ events: [{ id: 'a', type: 'lead_added', entity_id: 1, created_at: T - 5 }] })
    server.trap('unavailable', { on: 'GET /api/v4/events' })
    const cursor = walk.load('events', { from: T - 5, to: T - 5 })
    await failureOf(walk, [cursor])
    const asked = server.requests.map(({ query }) => JSON.stringify(query))
    const sizes = server.requests.map(({ query }) => new URLSearchParams(query).get('limit'))
    expect([...new Set(sizes)]).toEqual(['250', '125', '62', '31', '25'])
    expect(Math.max(...asked.map((one) => asked.filter((other) => other === one).length))).toBeLessThanOrEqual(3)
  })

  test.each([
    ['same_page', 'same_page'],
    ['filters_ignored', 'filter_ignored'],
  ] as const)('%s fails aloud instead of looping or reading all', async (trap: TrapName, code) => {
    const { walk, server } = await start(
      { leads: leads(40, (index) => ({ updated_at: T - (40 - index) * 86_400 * 10 })) },
      { pageSize: 5 },
    )
    server.trap(trap, { on: 'GET /api/v4/leads' } satisfies TrapOptions)
    const error = await failureOf(walk, [walk.load('leads', { from: T - 86_400 * 100 })])
    expect(error.faults).toMatchObject([{ code }])
    expect(server.requests.length).toBeLessThan(60)
  })

  test('a type of note that amo does not know fails the walk instead of giving every note', async () => {
    const { walk } = await start({
      leads: [{ id: 1000 }],
      notes: range(1, 6).map((id) => ({ id, entity_id: 1000, updated_at: T - 100 + id })),
    })
    const error = await failureOf(walk, [walk.load('notes:leads', { types: ['nonsense'] })])
    expect(error.faults).toMatchObject([{ code: 'filter_ignored' }])
  })

  /* A server that does not hear one filter, and obeys the others. */
  test.each([
    ['filter[updated_at]', 'the range of a window: every window would read the whole account'],
    ['filter[statuses]', 'the stages of the incoming requests: those deals would be missed in silence'],
  ])('ignoring %s fails aloud (%s)', async (filter) => {
    const server = await startAmo({ now: T, leads: leads(8, (index) => ({ updated_at: T - 86_400 * 100 + index })) })
    servers.push(server)
    const deaf: AmoOptions['fetch'] = (url, init) => {
      const asked = new URL(url)
      const names = Array.from(asked.searchParams.keys())
      for (const name of names) if (name.startsWith(filter)) asked.searchParams.delete(name)
      return server.fetch(asked.href, init)
    }
    const walk = createWalk(clientOf({ fetch: deaf }), { now: () => T })
    const error = await failureOf(walk, [walk.load('leads')])
    expect(error.faults).toMatchObject([{ code: 'filter_ignored' }])
  })

  test('an element nobody can read is told with its id, and the walk goes on', async () => {
    const { walk, server } = await start({ leads: leads(12) }, { pageSize: 5 })
    Object.assign(server.world.leads.get(1002)!, { price: 'much' })
    const rejected: unknown[] = []
    const ids: number[] = []
    for await (const step of walk.run([walk.load('leads')])) {
      ids.push(...step.items.map(({ id }) => id))
      rejected.push(...step.rejected.map(({ id }) => id))
    }
    /* It may be told twice: pages overlap. */
    expect(new Set(rejected)).toEqual(new Set([1002]))
    expect(unique(ids)).toEqual(range(1000, 12).filter((id) => id !== 1002))
  })

  test('a list in which every element is broken is a failure, not an empty account', async () => {
    const { walk, server } = await start({ leads: leads(12) })
    for (const id of range(1000, 12)) Object.assign(server.world.leads.get(id)!, { price: 'much' })
    const error = await failureOf(walk, [walk.load('leads')])
    expect(error.faults).toMatchObject([{ code: 'unreadable' }])
  })

  test('too many requests end the run after what was under way, and the cursor goes on later', async () => {
    const { walk, server, clock } = await start(
      { leads: leads(30), contacts: [{ id: 5, updated_at: T - 9 }] },
      { pageSize: 5 },
    )
    const cursors = new Map<Feed, Cursor>((['leads', 'contacts'] as const).map((feed) => [feed, walk.load(feed)]))
    const ids: number[] = []
    server.trap('limited', { on: 'GET /api/v4/leads', times: 1 })
    const goOn = async (reader: Walk) => {
      for await (const step of reader.run([...cursors.values()])) {
        ids.push(...step.items.map((item) => Number(Reflect.get(item, 'id'))))
        cursors.set(step.feed, step.cursor)
      }
    }
    const error = await refusalOf(goOn(walk))
    expect(error.kind).toBe('limited')
    /* The budget of this client is quiet for a minute: the next run is another's. */
    await goOn(createWalk(clientOf({ fetch: server.fetch }), { now: () => clock.now, pageSize: 5 }))
    expect(unique(ids)).toEqual([5, ...range(1000, 30)])
  })

  test('a feed that fails by itself gives a step that says so, and the others go on', async () => {
    const { walk, server } = await start({ leads: leads(8) }, { pageSize: 5 })
    server.trap('switched_off', { on: 'GET /api/v4/customers', text: 'Customers disabled', status: 422 })
    server.trap('no_list', { on: 'GET /api/v4/contacts' })
    const ids: number[] = []
    const failed: [Feed, number, string | undefined][] = []
    const cursors = [walk.load('customers'), walk.load('leads'), walk.load('contacts')]
    for await (const step of walk.run(cursors)) {
      if (step.failure && step.cursor.window?.tries === undefined) {
        failed.push([step.feed, step.index, step.failure.kind])
      }
      if (step.feed === 'leads') ids.push(...step.items.map(({ id }) => id))
    }
    expect(unique(ids)).toEqual(range(1000, 8))
    expect(failed).toContainEqual(['customers', 0, 'switched_off'])
  })

  test('what closes the account ends the run: no other feed asks', async () => {
    const { walk, server } = await start({ leads: leads(8) })
    server.trap('not_paid')
    const cursors = [walk.load('leads'), walk.load('contacts'), walk.load('companies')]
    const error = await refusalOf(
      (async () => {
        for await (const _ of walk.run(cursors, { parallel: 1 })) expect.unreachable()
      })(),
    )
    expect(error.kind).toBe('not_paid')
    expect(server.requests).toHaveLength(1)
  })

  test('the signal ends a run with its reason', async () => {
    const { walk } = await start({ leads: leads(30) }, { pageSize: 5 })
    const stop = new AbortController()
    let steps = 0
    const running = (async () => {
      for await (const _ of walk.run([walk.load('leads')], { signal: stop.signal })) {
        steps += 1
        if (steps === 2) stop.abort(new Error('enough'))
      }
    })()
    await expect(running).rejects.toThrow('enough')
    expect(steps).toBe(2)
  })

  test('a cursor of another version, or a torn one, is told', async () => {
    const { walk } = await start()
    const cursor = walk.load('leads')
    const old = await refusalOf(walk.step({ ...cursor, v: 0 } as unknown as Cursor<'leads'>))
    expect(old.faults).toEqual([{ path: 'cursor.v', code: 'version' }])
    const torn = await refusalOf(walk.step({ ...cursor, width: -1 }))
    expect(torn.faults).toMatchObject([{ path: 'cursor.width' }])
  })

  test('types are only for events and notes', async () => {
    const { walk } = await start()
    expect(() => walk.load('leads', { types: ['common'] })).toThrow('types')
  })
})

describe('feeds side by side', () => {
  test('take turns: none waits for another to end', async () => {
    const { walk } = await start(
      { leads: leads(30), contacts: range(1, 30).map((id) => ({ id, updated_at: T - 100 - id })) },
      { pageSize: 5 },
    )
    const turns: Feed[] = []
    for await (const step of walk.run([walk.load('leads'), walk.load('contacts')], { parallel: 1 })) {
      turns.push(step.feed)
    }
    expect(turns.slice(0, 6)).toEqual(['leads', 'contacts', 'leads', 'contacts', 'leads', 'contacts'])
  })
})

describe('by ids', () => {
  test('tells who is gone, those among the incoming requests are not', async () => {
    const { walk, server } = await start({ leads: leads(600) })
    server.world.leads.get(1001)!.is_deleted = true
    Object.assign(server.world.leads.get(1002)!, { status_id: 101, responsible_user_id: 0 })
    const found = await byAllIds(walk, 'leads', [...range(1000, 600), 999_999])
    expect(found.missing).toEqual([1001, 999_999])
    expect(found.items).toHaveLength(599)
  })

  test('asks once more for whom a page has left out before saying that he is gone', async () => {
    const server = await startAmo({ now: T, leads: leads(10) })
    servers.push(server)
    let isShort = true
    const forgetful: AmoOptions['fetch'] = async (url, init) => {
      const answer = await server.fetch(url, init)
      if (!isShort) return answer
      isShort = false
      const body = (await answer.json()) as { _embedded: { leads: unknown[] } }
      body._embedded.leads.pop()
      return passed(answer, body)
    }
    const walk = createWalk(clientOf({ fetch: forgetful }))
    const found = await byAllIds(walk, 'leads', range(1000, 10))
    expect(found.missing).toEqual([])
    expect(found.items).toHaveLength(10)
  })

  test('a server that ignores the ids is a failure, not a list of the deleted', async () => {
    const { walk, server } = await start({ leads: leads(600) })
    server.trap('filters_ignored', { on: 'GET /api/v4/leads' })
    const error = await refusalOf(byAllIds(walk, 'leads', [1599, 5]))
    expect(error.faults).toMatchObject([{ code: 'filter_ignored' }])
  })

  test('takes notes, tasks and events too, and refuses an id that is none', async () => {
    const { walk } = await start({
      tasks: [{ id: 40, complete_till: T }],
      notes: [{ id: 50, entity_id: 1000 }],
      leads: [{ id: 1000 }],
      events: [{ id: 'e1', type: 'lead_added', entity_id: 1000, created_at: T }],
    })
    expect((await byAllIds(walk, 'tasks', [40, 41])).missing).toEqual([41])
    expect((await byAllIds(walk, 'notes:leads', [50, 51])).missing).toEqual([51])
    expect((await byAllIds(walk, 'events', ['e1', 'e2'])).missing).toEqual(['e2'])
    expect((await refusalOf(byAllIds(walk, 'leads', [0]))).kind).toBe('invalid')
  })
})

/** All the chunks of `byIds` at once. */
async function byAllIds(walk: Walk, feed: Exclude<Feed, 'notes:customers'>, ids: (number | string)[]) {
  const items: unknown[] = []
  const missing: (number | string)[] = []
  for await (const chunk of walk.byIds(feed, ids)) {
    items.push(...chunk.items)
    missing.push(...chunk.missing)
  }
  return { items, missing }
}

/* A server that does not hear the parameters that begin with `name`. */
const deaf =
  (server: AmoServer, name: string): AmoOptions['fetch'] =>
  (url, init) => {
    const asked = new URL(url)
    for (const one of Array.from(asked.searchParams.keys())) if (one.startsWith(name)) asked.searchParams.delete(one)
    return server.fetch(asked.href, init)
  }

/* The server's answer with its list and its links changed on the way. */
const changed =
  (
    server: AmoServer,
    change: (list: unknown[], asked: URLSearchParams, links: Record<string, unknown>) => unknown[] | undefined,
  ): AmoOptions['fetch'] =>
  async (url, init) => {
    const answer = await server.fetch(url, init)
    const asked = new URL(url).searchParams
    const body = (answer.status === 200 ? await answer.json() : undefined) as
      | { _embedded?: Record<string, unknown[]>; _links?: Record<string, unknown> }
      | undefined
    const [name] = Object.keys(body?._embedded ?? {})
    if (name === undefined) return body === undefined ? answer : passed(answer, body)
    const links = body!._links ?? {}
    const list = change(body!._embedded![name]!, asked, links)
    if (list === undefined) return new Response(null, { status: 204, headers: { date: answer.headers.get('date')! } })
    return passed(answer, { ...body, _links: links, _embedded: { [name]: list } })
  }

/** A server, and a walk whose way to it goes through `way`. */
async function through(
  way: (server: AmoServer) => AmoOptions['fetch'],
  seed: StartOptions,
  options: WalkOptions = {},
): Promise<Bench> {
  const bench = await start(seed)
  const amo = clientOf({ fetch: way(bench.server) })
  return { ...bench, amo, walk: createWalk(amo, { now: () => bench.clock.now, ...options }) }
}

describe('a list that changes between two pages', () => {
  const unsorted = (count: number) => ({ count, stage: { pipeline_id: 100 } })

  test('requests gone from its head make it be read again', async () => {
    const { walk, server, clock } = await start({}, { pageSize: 10 })
    const { count, stage } = unsorted(60)
    for (let index = 0; index < count; index += 1)
      addUnsorted(server.world, { ...stage, _embedded: { leads: [], contacts: [], companies: [] } }, clock.now - index)
    const uids = [...server.world.unsorted.keys()]
    const seen = new Set<string>()
    let steps = 0
    for await (const step of walk.run([walk.load('unsorted')])) {
      for (const { uid } of step.items) seen.add(uid)
      steps += 1
      if (steps === 2) for (const uid of uids.slice(0, 8)) server.world.unsorted.delete(uid)
    }
    expect(uids.filter((uid) => !seen.has(uid))).toEqual([])
  })

  test('elements removed by the dozen make it be read again', async () => {
    const seed = {
      catalogs: [{ id: 60, name: 'Goods' }],
      catalogElements: range(1, 80).map((id) => ({ id, catalog_id: 60 })),
    }
    const { walk, server } = await start(seed, { pageSize: 10 })
    const ids: number[] = []
    let steps = 0
    for await (const step of walk.run([walk.load('elements:60')])) {
      ids.push(...step.items.map(({ id }) => id))
      steps += 1
      if (steps === 2) for (const id of range(66, 15)) server.world.catalogElements.delete(id)
    }
    /* The fifteen gone had been read: every one of those that stayed comes too. */
    expect(unique(ids)).toEqual(range(1, 80))
  })

  test('cards gone before the walk, then a page one short and without `next`, lose nobody', async () => {
    const { walk, server, clock } = await start({ leads: leads(150) }, { pageSize: 10 })
    let cursor: Cursor<'leads'> = walk.load('leads', { newest: false, from: T - 86_400 })
    const ids: number[] = []
    let isArmed = false
    for (let steps = 0; steps < 300; steps += 1) {
      const step = await walk.step(cursor)
      cursor = step.cursor
      ids.push(...step.items.map(({ id }) => id))
      /* Moved out of the window: all after them shift back by more than the pages overlap. */
      if (steps === 3) for (const id of range(1000, 25)) server.world.leads.get(id)!.updated_at = clock.now + 100
      if (cursor.window?.backs && !isArmed) {
        isArmed = true
        server.trap('short_page', { times: 1 })
      }
      if (step.done) break
    }
    expect(isArmed).toBeTrue()
    expect(unique(ids)).toEqual(range(1000, 150))
  })

  test('a page asked for reaches two elements beyond what is read, at any place and size', () => {
    const short: [number, number][] = []
    for (let size = 4; size <= 250; size += 1)
      for (let offset = 1; offset < 3000; offset += 1) {
        const page = pageAt(offset, size, Math.ceil(size / 25))
        if (page.start + page.limit < offset + 2 || page.start >= offset) short.push([size, offset])
      }
    expect(short).toEqual([])
  })

  /* Every page that has a `next` comes one short and without it. */
  test.each([5, 6, 7, 10, 13])('pages one short lose nobody, %d to a page', async (pageSize) => {
    const { walk, server } = await start({ leads: leads(200) }, { pageSize })
    server.trap('short_page', { on: 'GET /api/v4/leads' })
    expect(unique(await given(walk, [walk.load('leads', { from: T - 86_400 })]))).toEqual(range(1000, 200))
  })

  test('far more gone than a page holds are gone back over, not taken for a repeat', async () => {
    const { walk, server, clock } = await start({ leads: leads(400) }, { pageSize: 10 })
    const ids: number[] = []
    let isMoved = false
    for await (const step of walk.run([walk.load('leads', { from: T - 86_400, newest: false })])) {
      expect(step.failure).toBeUndefined()
      ids.push(...step.items.map(({ id }) => id))
      /* The hundred that leave were read long before: the way back overshoots, and much is read again. */
      if (isMoved || ids.length < 330) continue
      isMoved = true
      for (const id of range(1000, 100)) server.world.leads.get(id)!.updated_at = clock.now + 100
    }
    expect(unique(ids)).toEqual(range(1000, 400))
  })

  test('requests gone from its head during both readings lose none', async () => {
    const { walk, server, clock } = await start({}, { pageSize: 10 })
    for (let index = 0; index < 120; index += 1)
      addUnsorted(
        server.world,
        { pipeline_id: 100, _embedded: { leads: [], contacts: [], companies: [] } },
        clock.now - index,
      )
    const uids = [...server.world.unsorted.keys()]
    const seen = new Set<string>()
    const emptied = new Set<boolean>()
    let cursor: Cursor<'unsorted'> = walk.load('unsorted')
    for (let steps = 0; steps < 200; steps += 1) {
      const step = await walk.step(cursor)
      cursor = step.cursor
      for (const { uid } of step.items) seen.add(uid)
      if (step.done) break
      const isSecond = cursor.window?.lane === 1
      /* The second reading loses its head where what the first has stepped over would be. */
      if (emptied.has(isSecond) || (cursor.window?.offset ?? 0) < (isSecond ? 16 : 40)) continue
      emptied.add(isSecond)
      for (const uid of [...server.world.unsorted.keys()].slice(0, 25)) server.world.unsorted.delete(uid)
    }
    expect(emptied.size).toBe(2)
    expect(uids.filter((uid) => server.world.unsorted.has(uid) && !seen.has(uid))).toEqual([])
  })

  test('a server whose pages after the first are empty is given up, not asked for ever', async () => {
    const { walk, server } = await through(
      (at) =>
        changed(at, (list, asked, links) => {
          links.next = { href: 'https://example.amocrm.ru/api/v4/leads?page=2' }
          return Number(asked.get('page')) > 1 ? undefined : list
        }),
      { leads: leads(40) },
      { pageSize: 10 },
    )
    const error = await failureOf(walk, [walk.load('leads')])
    expect(error.faults).toMatchObject([{ code: 'same_page' }])
    expect(server.requests.length).toBeLessThan(100)
  })
})

describe('a filter or an order amo does not obey', () => {
  test.each([
    ['leads', 'updated_at'],
    ['events', 'created_at'],
  ] as const)('%s upside down fail aloud', async (feed) => {
    const { walk } = await through((server) => changed(server, (list) => list.toReversed()), {
      leads: leads(8),
      events: range(1, 8).map((id) => ({ id: `e${id}`, type: 'lead_added', entity_id: id, created_at: T - id })),
    })
    const error = await failureOf(walk, [walk.load(feed)])
    expect(error.faults).toMatchObject([{ code: 'order_ignored' }])
  })

  test('a range that is not held at its far end fails aloud', async () => {
    const { walk } = await through((server) => deaf(server, 'filter[updated_at][to]'), { leads: leads(8) })
    const error = await failureOf(walk, [walk.load('leads', { from: T - 86_400 * 100, to: T - 86_400 * 50 })])
    expect(error.faults).toMatchObject([{ code: 'filter_ignored' }])
  })

  test('a range that is not held at its near end fails aloud', async () => {
    const seed = { leads: leads(8, (index) => ({ updated_at: T - 86_400 * 100 + index })) }
    const { walk } = await through((server) => deaf(server, 'filter[updated_at][from]'), seed)
    const error = await failureOf(walk, [walk.load('leads', { from: T - 86_400 * 50 })])
    expect(error.faults).toMatchObject([{ code: 'filter_ignored' }])
  })

  test('events of any time for a range fail aloud', async () => {
    const events = range(1, 8).map((id) => ({ id: `e${id}`, type: 'lead_added', entity_id: id, created_at: T - id }))
    const { walk } = await through((server) => deaf(server, 'filter[created_at]'), { events })
    const error = await failureOf(walk, [walk.load('events', { from: T - 1000, to: T - 500 })])
    expect(error.faults).toMatchObject([{ code: 'filter_ignored' }])
  })

  test('notes of a buyer of any time, or of any type, fail aloud', async () => {
    const seed = {
      account: { customers_mode: 'segments' },
      customers: [{ id: 1 }],
      notes: range(1, 6).map((id) => ({
        id,
        entity_type: 'customers' as const,
        entity_id: 1,
        updated_at: T - 86_400 * 100 + id,
      })),
    }
    const late = await through((server) => deaf(server, 'filter[updated_at]'), seed)
    const range_ = await failureOf(late.walk, [late.walk.load('notes:customers', { from: T - 86_400 * 50 })])
    expect(range_.faults).toMatchObject([{ code: 'filter_ignored' }])
    const { walk } = await start(seed)
    const types = await failureOf(walk, [walk.load('notes:customers', { types: ['nonsense'] })])
    expect(types.faults).toMatchObject([{ code: 'filter_ignored' }])
  })

  test('the same page of a crowded second again and again fails aloud', async () => {
    const events = range(1, 40).map((id) => ({
      id: `e${String(id).padStart(3, '0')}`,
      type: 'lead_added',
      entity_id: id,
      created_at: T - 100,
    }))
    const { walk, server } = await start({ events }, { pageSize: 10 })
    server.trap('same_page', { on: 'GET /api/v4/events' })
    const error = await failureOf(walk, [walk.load('events', { from: T - 100, to: T - 100 })])
    expect(error.faults).toMatchObject([{ code: 'same_page' }])
    expect(server.requests.length).toBeLessThan(10)
  })
})

describe('windows', () => {
  test('a page of a crowded second that goes unanswered is asked again as it was', async () => {
    const events = range(1, 60).map((id) => ({
      id: `e${String(id).padStart(3, '0')}`,
      type: 'lead_added',
      entity_id: id,
      created_at: T - 100,
    }))
    const { walk, server } = await start({ events }, { pageSize: 10 })
    let cursor: Cursor<'events'> = walk.load('events', { from: T - 200 })
    const ids: (number | string)[] = []
    for (let steps = 0; steps < 100; steps += 1) {
      if (steps === 3) server.trap('unavailable', { times: 2 })
      const step = await walk.step(cursor)
      cursor = step.cursor
      ids.push(...idsOf(step.items))
      if (step.done) break
    }
    expect(new Set(ids).size).toBe(60)
    const asked = server.requests.map(({ query }) => JSON.stringify(query))
    expect(asked[3]).toBe(asked[4])
    expect(asked[4]).toBe(asked[5])
  })
  /* Two thousand deals changed within a few seconds: two hundred pages of ten hold them. */
  test('reads a bulk change page by page, never one twice for being deep', async () => {
    const seed = { leads: range(1000, 2000).map((id) => ({ id, updated_at: T - 86_400 * 5 + ((id * 7919) % 5) })) }
    const { walk, server } = await start(seed, { pageSize: 10, windowItems: 40 })
    expect(unique(await given(walk, [walk.load('leads', { from: T - 86_400 * 30 })]))).toEqual(range(1000, 2000))
    expect(server.requests.length).toBeLessThan(420)
  })

  test('one second that is deep in a list is read through, not split', async () => {
    const seed = { leads: range(1000, 600).map((id) => ({ id, updated_at: T - 100 })) }
    const { walk, server } = await start(seed, { pageSize: 10, windowItems: 5 })
    const ids = await given(walk, [walk.load('leads', { from: T - 1000 })])
    expect(unique(ids)).toEqual(range(1000, 600))
    expect(server.requests.length).toBeLessThan(120)
  })

  test('grow narrow after many, so that the next hold about what they should', async () => {
    const seed = { leads: range(1000, 400).map((id) => ({ id, updated_at: T - (id - 999) * 60 })) }
    const { walk } = await start(seed, { pageSize: 50, windowItems: 100 })
    const widths: number[] = []
    for await (const step of walk.run([walk.load('leads')])) widths.push(step.cursor.width)
    expect(Math.min(...widths)).toBeLessThan(30 * 86_400)
  })

  test('split in the middle of a pass keeps what is left of it, no more', async () => {
    const events = range(1, 200).map((id) => ({
      id: `e${String(id).padStart(3, '0')}`,
      type: 'lead_added',
      entity_id: id,
      created_at: T - id * 60,
    }))
    const { walk, server } = await start({ events }, { pageSize: 10 })
    let cursor: Cursor<'events'> = walk.load('events', { from: T - 86_400 })
    const ids: (number | string)[] = []
    let oldest = T
    for (let steps = 0; steps < 200; steps += 1) {
      if (steps === 5) server.trap('unavailable', { times: 2 })
      const step = await walk.step(cursor)
      cursor = step.cursor
      ids.push(...idsOf(step.items))
      const times = step.items.map((item): number => Reflect.get(item, 'created_at'))
      /* Once split, nothing newer than what was reached is read again. */
      if (steps > 6 && times.length > 0) expect(Math.max(...times)).toBeLessThanOrEqual(oldest + 1)
      oldest = Math.min(oldest, ...times)
      if (step.done) break
    }
    expect(new Set(ids).size).toBe(200)
  })

  test('a range asked from the first second of all gives what is there', async () => {
    const { walk } = await start({ leads: [{ id: 1 }], notes: [{ id: 2, entity_id: 1, updated_at: 5 }] })
    expect(await given(walk, [walk.load('notes:leads', { from: 1, to: 1000 })])).toEqual([2])
  })

  test('reads a second of 150 events whole, though a range that ends on it holds only a part', async () => {
    const events = range(1, 150).map((id) => ({
      id: `e${String(id).padStart(3, '0')}`,
      type: 'lead_added',
      entity_id: id,
      created_at: T - 100,
    }))
    const { walk } = await start({ events })
    const ids = await given(walk, [walk.load('events', { from: T - 200, to: T - 100 })])
    expect(new Set(ids).size).toBe(150)
  })
})

describe('passes of changes by two clocks', () => {
  test.each([86_400, 3600, -3600])('a machine %d seconds off amo misses nothing', async (skew) => {
    const { server, amo, clock } = await start({ leads: [{ id: 1, updated_at: T - 9 }] })
    const walk = createWalk(amo, { now: () => clock.now + skew })
    let cursor = walk.changes('leads', { overlap: 30 })
    const seen: number[] = []
    for (let round = 0; round < 4; round += 1) {
      clock.now += 300
      const id = 10 + round
      server.world.leads.set(id, { ...(blank(server.world, 'leads', id, clock.now - 100) as Lead) })
      for await (const step of walk.run([cursor])) {
        seen.push(...step.items.map((one) => one.id))
        cursor = step.cursor
      }
      /* In the pass that follows it, and never past amo's own present, whatever this machine says. */
      expect(seen).toContain(id)
      expect(cursor.since).toBeLessThanOrEqual(clock.now)
    }
  })

  test('a machine whose clock jumps between two passes misses nothing', async () => {
    const { server, amo, clock } = await start({ leads: [{ id: 1, updated_at: T - 9 }] })
    let skew = 0
    const walk = createWalk(amo, { now: () => clock.now + skew })
    let cursor = walk.changes('leads', { overlap: 30 })
    const seen: number[] = []
    for (let round = 0; round < 4; round += 1) {
      clock.now += 300
      const id = 10 + round
      server.world.leads.set(id, { ...(blank(server.world, 'leads', id, clock.now - 100) as Lead) })
      for await (const step of walk.run([cursor])) {
        seen.push(...step.items.map((one) => one.id))
        cursor = step.cursor
      }
      expect(cursor.since).toBeLessThanOrEqual(clock.now)
      skew = 86_400
    }
    expect(seen).toEqual(expect.arrayContaining(range(10, 4)))
  })

  test('a load that is bounded by a moment to come does not begin its changes there', async () => {
    const { walk } = await start()
    expect(walk.load('leads', { to: T + 86_400 }).since).toBe(T)
  })
})

describe('the incoming stages', () => {
  test('are asked anew in every pass', async () => {
    const { walk, server, clock } = await start()
    let cursor = walk.changes('leads')
    const run = async () => {
      const ids: number[] = []
      for await (const step of walk.run([cursor])) {
        ids.push(...step.items.map(({ id }) => id))
        cursor = step.cursor
      }
      return ids
    }
    await run()
    /* A pipeline made meanwhile, with a deal among its incoming requests. */
    const [first] = server.world.pipelines.values()
    const statuses = first!._embedded.statuses.map((stage) => ({ ...stage, id: stage.id + 5000, pipeline_id: 700 }))
    server.world.pipelines.set(700, { ...first!, id: 700, _embedded: { statuses } })
    const incoming = statuses.find((stage) => stage.type === 1)!
    clock.now += 100
    const lead = blank(server.world, 'leads', 9, clock.now - 5) as Lead
    server.world.leads.set(9, { ...lead, pipeline_id: 700, status_id: incoming.id })
    expect(await run()).toContain(9)
  })

  test('silent pipelines are a failure, never the list known before', async () => {
    const { walk, server } = await start({ leads: leads(3) })
    for await (const _ of walk.run([walk.load('leads')])) {
      /* The list of pipelines has been read once. */
    }
    server.trap('unavailable', { on: 'GET /api/v4/leads/pipelines' })
    const error = await failureOf(walk, [walk.load('leads')])
    expect(error.operation).toBe('GET /api/v4/leads/pipelines')
  })

  test('are not looked for by a list of requests of one page: it is read once', async () => {
    const { walk, server, clock } = await start()
    addUnsorted(server.world, { pipeline_id: 100, _embedded: { leads: [], contacts: [], companies: [] } }, clock.now)
    await given(walk, [walk.load('unsorted')])
    expect(server.requests).toHaveLength(1)
  })
})

describe('notes of buyers', () => {
  const seed = {
    account: { customers_mode: 'segments' },
    customers: range(1, 30).map((id) => ({ id })),
    notes: range(1, 60).map((id) => ({
      id,
      entity_type: 'customers' as const,
      entity_id: (id % 30) + 1,
      updated_at: T - id,
    })),
  }

  test('each buyer is asked once, though the pages of their list overlap', async () => {
    const { walk, server } = await start(seed, { pageSize: 5 })
    expect(unique(await given(walk, [walk.load('notes:customers')]))).toEqual(range(1, 60))
    const asked = server.requests.filter(({ path }) => path.endsWith('/notes')).map(({ path }) => path)
    expect(asked).toHaveLength(30)
  })
})

describe('a run', () => {
  test('gives what was under way when one feed closes the account', async () => {
    const { promise: refused, resolve } = Promise.withResolvers<void>()
    const { walk, server } = await through(
      (at) => async (url, init) => {
        /* The contacts answer only after the refusal of the deals has been taken in. */
        if (url.includes('/contacts')) await refused.then(() => setImmediate())
        const answer = await at.fetch(url, init)
        if (url.includes('/leads')) resolve()
        return answer
      },
      { leads: leads(3), contacts: [{ id: 5, updated_at: T - 9 }] },
    )
    server.trap('limited', { on: 'GET /api/v4/leads', times: 1 })
    const given_: Feed[] = []
    const error = await refusalOf(
      (async () => {
        for await (const step of walk.run([walk.load('leads'), walk.load('contacts')])) given_.push(step.feed)
      })(),
    )
    expect(error.kind).toBe('limited')
    expect(given_).toEqual(['contacts'])
  })

  test('stops what is under way when the one who reads it leaves', async () => {
    const signals: AbortSignal[] = []
    const { walk } = await through(
      (at) => async (url, init) => {
        signals.push(init.signal!)
        /* The contacts never answer: only whoever has asked can end the question. */
        if (url.includes('/contacts')) return Promise.withResolvers<Response>().promise
        return at.fetch(url, init)
      },
      { leads: leads(3), contacts: [{ id: 5, updated_at: T - 9 }] },
    )
    for await (const _ of walk.run([walk.load('leads'), walk.load('contacts')])) break
    expect(signals[1]!.aborted).toBeTrue()
  })

  test('gives way to whoever waits for an answer, unless told otherwise', async () => {
    const priorities: string[] = []
    const budget = createBudget({ perSecond: 1000 })
    const server = await startAmo({ now: T })
    servers.push(server)
    const amo = clientOf({
      fetch: server.fetch,
      budget: { ...budget, turn: (priority, signal) => (priorities.push(priority), budget.turn(priority, signal)) },
    })
    for (const walk of [createWalk(amo, { now: () => T }), createWalk(amo, { now: () => T, priority: 'high' })]) {
      await given(walk, [walk.load('contacts', { from: T - 100 })])
    }
    expect(priorities).toEqual(['low', 'high'])
  })

  test('names the cursor it cannot read by its place', async () => {
    const { walk } = await start()
    const torn = { ...walk.load('leads'), width: -1 }
    const error = await refusalOf(given(walk, [walk.load('contacts') as never, torn]))
    expect(error.faults).toMatchObject([{ path: 'cursors.1.width' }])
  })
})

describe('options that would be taken in silence', () => {
  test.each([{ pageSize: 0 }, { pageSize: 251 }, { pageSize: 2.5 }, { windowItems: 0 }, { windowItems: Number.NaN }])(
    '%p is refused',
    async (options) => {
      const { amo } = await start()
      expect(() => createWalk(amo, options)).toThrow('out_of_range')
    },
  )

  test('a run of no feeds at once, a range of a list without one, and one that ends before it begins', async () => {
    const { walk } = await start()
    const error = await refusalOf(walk.run([walk.load('leads')], { parallel: Number.NaN }).next())
    expect(error.faults).toMatchObject([{ path: 'parallel' }])
    expect(() => walk.load('elements:60', { from: T })).toThrow('from')
    expect(() => walk.load('customers', { newest: false })).toThrow('newest')
    expect(() => walk.load('leads', { from: T, to: T - 1 })).toThrow('from')
    expect(() => walk.changes('leads', { follow: ['leads'] })).toThrow('follow')
    expect(() => walk.changes('leads', { overlap: -1 })).toThrow('overlap')
  })
})

describe('by ids, a chunk at a time', () => {
  test('keeps what has been answered when a later question fails', async () => {
    const { walk, server } = await start({ leads: leads(600) })
    const kept: number[] = []
    const error = await refusalOf(
      (async () => {
        for await (const { items } of walk.byIds('leads', range(1000, 600))) {
          kept.push(items.length)
          server.trap('limited')
        }
      })(),
    )
    expect(error.kind).toBe('limited')
    expect(kept).toEqual([250])
  })
})

describe('what is asked after an event', () => {
  test('is asked once more before anyone is told gone', async () => {
    let isShort = true
    const { walk, server } = await through(
      (at) =>
        changed(at, (list, asked) => {
          if (!isShort || !asked.has('filter[id][]')) return list
          isShort = false
          return list.slice(1)
        }),
      { leads: [{ id: 1 }, { id: 2 }] },
    )
    for (const id of [1, 2]) emit(server.world, 'entity_responsible_changed', { type: 'leads', id }, T - 5)
    const { read, gone } = await followed(walk, walk.changes('events', { since: T - 100 }))
    expect(read).toEqual({ leads: [1, 2] })
    expect(gone).toEqual([])
  })

  test('and not answered is kept and asked again', async () => {
    const { walk, server } = await start({ leads: [{ id: 1 }] })
    emit(server.world, 'entity_responsible_changed', { type: 'leads', id: 1 }, T - 5)
    server.trap('unavailable', { on: 'GET /api/v4/leads', times: 2 })
    let cursor = walk.changes('events', { since: T - 100 })
    const read: number[] = []
    for (let runs = 0; runs < 3; runs += 1) {
      for await (const step of walk.run([cursor])) {
        cursor = step.cursor
        if (step.feed === 'leads') read.push(...step.items.map(({ id }) => id))
      }
    }
    expect(read).toEqual([1])
  })

  test('of a restored card is read page by page', async () => {
    const { walk, server } = await start(
      {
        leads: [{ id: 1 }],
        tasks: range(1, 40).map((id) => ({ id, entity_id: 1, complete_till: T })),
        notes: range(1, 40).map((id) => ({ id, entity_id: 1 })),
      },
      { pageSize: 10 },
    )
    emit(server.world, 'lead_restored', { type: 'leads', id: 1 }, T - 5)
    const { read } = await followed(walk, walk.changes('events', { since: T - 100 }))
    expect(unique(read.tasks!)).toEqual(range(1, 40))
    expect(unique(read['notes:leads']!)).toEqual(range(1, 40))
  })

  test('and answered for ids nobody asked is a failure, not a list of the deleted', async () => {
    const { walk, server } = await start({ leads: [{ id: 1 }, { id: 2 }] })
    emit(server.world, 'entity_responsible_changed', { type: 'leads', id: 1 }, T - 5)
    server.trap('filters_ignored', { on: 'GET /api/v4/leads' })
    const gone: Gone[] = []
    let code: string | undefined
    for await (const step of walk.run([walk.changes('events', { since: T - 100 })])) {
      gone.push(...step.gone)
      code = step.failure?.faults[0]?.code ?? code
    }
    expect(code).toBe('filter_ignored')
    expect(gone).toEqual([])
  })

  test('is refused: it is let go and told, the rest is done', async () => {
    const { walk, server } = await start({ leads: [{ id: 1 }], contacts: [{ id: 5 }] })
    emit(server.world, 'entity_responsible_changed', { type: 'contacts', id: 5 }, T - 5)
    emit(server.world, 'entity_responsible_changed', { type: 'leads', id: 1 }, T - 4)
    server.trap('invalid_scope', { on: 'GET /api/v4/contacts' })
    const failed: string[] = []
    const read: Feed[] = []
    let cursor = walk.changes('events', { since: T - 100 })
    for await (const step of walk.run([cursor])) {
      cursor = step.cursor
      if (step.failure) failed.push(step.failure.kind)
      else if (step.items.length > 0) read.push(step.feed)
    }
    expect(failed).toEqual(['forbidden'])
    expect(read).toEqual(['events', 'leads'])
    expect(cursor.todo).toBeUndefined()
  })
})

/* An answer that is none: amo gives up on a heavy question so. */
const unanswered = () => new Response('<html></html>', { status: 504 })
const asked = (url: string) => new URL(url).searchParams

/** `runs` runs of one cursor, a tick apart, and all they have told. */
async function ticks(bench: Bench, cursor: Cursor, runs: number, between: (tick: number) => void = () => {}) {
  const read = new Map<Feed, Set<number>>()
  const gone: Gone[] = []
  const letGo: LetGo[] = []
  const rejected: unknown[] = []
  const failures: string[] = []
  let at = cursor
  for (let tick = 0; tick < runs; tick += 1) {
    for await (const step of bench.walk.run([at])) {
      at = step.cursor
      gone.push(...step.gone)
      letGo.push(...step.letGo)
      rejected.push(...step.rejected.map(({ id }) => id))
      if (step.failure) failures.push(step.failure.kind)
      const items = read.get(step.feed) ?? new Set<number>()
      read.set(step.feed, items)
      for (const item of step.items) items.add(Number(Reflect.get(item, 'id')))
    }
    between(tick)
    bench.clock.now += 300
  }
  return { read, gone, letGo, rejected, failures, cursor: at }
}
const idsGone = (gone: Gone[], feed: Feed) =>
  sorted([...new Set(gone.filter((one) => one.feed === feed).map((one) => one.id))])
const changedTo = (bench: Bench, type: 'tasks' | 'leads' | 'contacts', ids: number[]) => {
  for (const id of ids) emit(bench.server.world, 'entity_responsible_changed', { type, id }, T - 5)
}

describe('a list that grows ahead of the walk', () => {
  test.each([false, true])('is read to its end (a page comes short: %p)', async (isShort) => {
    const catalogElements = range(1, 500).map((id) => ({ id, catalog_id: 60 }))
    const { walk, server } = await start({ catalogs: [{ id: 60, name: 'Goods' }], catalogElements }, { pageSize: 25 })
    const ids = new Set<number>()
    let steps = 0
    for await (const step of walk.run([walk.load('elements:60')])) {
      expect(step.failure).toBeUndefined()
      for (const { id } of step.items) ids.add(id)
      if ((steps += 1) !== 1) continue
      const sample = server.world.catalogElements.get(1)!
      for (const id of range(10_001, 100)) server.world.catalogElements.set(id, { ...sample, id })
      if (isShort) server.trap('short_page', { times: 1 })
    }
    expect(range(1, 500).filter((id) => !ids.has(id))).toEqual([])
  })
})

describe('a cursor given back after a failure', () => {
  test.each(['same_page', 'filters_ignored', 'unavailable', 'no_list'] as const)(
    '%s: the next run, with amo well again, reads all from it',
    async (trap) => {
      const old = range(1, 20).map((id) => ({ id, updated_at: T - 86_400 * 10 }))
      const { walk, server } = await start({ leads: [...old, ...leads(60)] }, { pageSize: 10 })
      let cursor = walk.load('leads', { from: T - 86_400, newest: false })
      const ids: number[] = []
      const run = async () => {
        let failure: AmoError | undefined
        for await (const step of walk.run([cursor])) {
          cursor = step.cursor
          failure = step.failure ?? failure
          ids.push(...step.items.map(({ id }) => id))
        }
        return failure
      }
      const remove = server.trap(trap, { on: 'GET /api/v4/leads' })
      expect(await run()).toBeDefined()
      expect(cursor.window).toBeNull()
      remove()
      expect(await run()).toBeUndefined()
      expect(unique(ids.filter((id) => id >= 1000))).toEqual(range(1000, 60))
    },
  )

  test('a feed given up ends its run with a failure and no `done`: that is how it is known', async () => {
    const { walk, server } = await start({ leads: leads(3) })
    server.trap('no_list', { on: 'GET /api/v4/leads' })
    const last = new Map<number, boolean>()
    for await (const step of walk.run([walk.load('leads'), walk.load('contacts')])) {
      last.set(step.index, step.failure !== undefined && !step.done)
    }
    expect([...last.entries()].toSorted(([a], [b]) => a - b)).toEqual([
      [0, true],
      [1, false],
    ])
  })

  test('one step tells a failure in its answer, with a cursor to go on from', async () => {
    const { walk, server } = await start({ leads: leads(3) })
    server.trap('same_page', { on: 'GET /api/v4/leads' })
    server.trap('no_list', { on: 'GET /api/v4/leads', times: 1 })
    const step = await walk.step(walk.load('leads'))
    expect(step.failure?.faults).toMatchObject([{ code: 'no_list' }])
    expect(server.requests).toHaveLength(1)
    expect((await walk.step(step.cursor)).failure).toBeUndefined()
  })
})

describe('a question after an event that gets no answer', () => {
  test('is asked in halves, and the next events are read before it is asked again', async () => {
    const bench = await through(
      (server) => async (url, init) =>
        asked(url).getAll('filter[id][]').length > 100 ? unanswered() : server.fetch(url, init),
      { leads: range(1, 300).map((id) => ({ id })), contacts: [{ id: 5 }] },
    )
    changedTo(bench, 'leads', range(1, 300))
    const out = await ticks(bench, bench.walk.changes('events', { since: T - 500 }), 5, (tick) => {
      if (tick !== 0) return
      bench.server.world.contacts.get(5)!.is_deleted = true
      emit(bench.server.world, 'contact_deleted', { type: 'contacts', id: 5 }, bench.clock.now)
    })
    expect(sorted([...out.read.get('leads')!])).toEqual(range(1, 300))
    expect(idsGone(out.gone, 'contacts')).toEqual([5])
    expect(out.letGo).toEqual([])
    expect(out.cursor.todo).toBeUndefined()
  })

  test('of one id is let go and named after three runs, and holds nobody up', async () => {
    const bench = await through(
      (server) => async (url, init) =>
        asked(url).getAll('filter[id][]').includes('2') ? unanswered() : server.fetch(url, init),
      { leads: [{ id: 2 }], contacts: [{ id: 5 }] },
    )
    changedTo(bench, 'leads', [2])
    changedTo(bench, 'contacts', [5])
    const out = await ticks(bench, bench.walk.changes('events', { since: T - 500 }), 2)
    expect(out.letGo).toEqual([])
    expect([...out.read.get('contacts')!]).toEqual([5])
    const last = await ticks(bench, out.cursor, 1)
    expect(last.letGo).toEqual([{ feed: 'leads', ids: [2] }])
    expect(last.gone).toEqual([])
    expect(last.cursor.todo).toBeUndefined()
  })

  test('of the notes of a restored card does not stop the deletions; its card is let go and named', async () => {
    const bench = await through(
      (server) => async (url, init) =>
        new URL(url).pathname.endsWith('/notes') ? unanswered() : server.fetch(url, init),
      { leads: range(1, 20).map((id) => ({ id })) },
    )
    emit(bench.server.world, 'lead_restored', { type: 'leads', id: 1 }, T - 5)
    const out = await ticks(bench, bench.walk.changes('events', { since: T - 100 }), 9, (tick) => {
      bench.server.world.leads.get(tick + 2)!.is_deleted = true
      emit(bench.server.world, 'lead_deleted', { type: 'leads', id: tick + 2 }, bench.clock.now)
    })
    expect(idsGone(out.gone, 'leads')).toEqual(range(2, 8))
    expect(out.letGo).toEqual([{ feed: 'notes:leads', ids: [1], card: 'leads' }])
  })

  test('about cards nobody can read is cut until they can be told apart', async () => {
    const bench = await start({ tasks: range(1, 12).map((id) => ({ id, complete_till: T })), leads: [{ id: 1 }] })
    for (const task of bench.server.world.tasks.values()) Object.assign(task, { text: 7 })
    changedTo(bench, 'tasks', range(1, 12))
    const out = await ticks(bench, bench.walk.changes('events', { since: T - 100 }), 2)
    expect(sorted([...new Set(out.rejected.map(Number))])).toEqual(range(1, 12))
    expect(out.cursor.todo).toBeUndefined()
  })
})

describe('a question after an event that amo refuses', () => {
  test.each(['invalid_scope', 'switched_off'] as const)('%s: is let go and named, the rest is done', async (trap) => {
    const bench = await start({ leads: range(1, 30).map((id) => ({ id })), contacts: [{ id: 5 }] })
    changedTo(bench, 'leads', range(1, 30))
    changedTo(bench, 'contacts', [5])
    bench.server.trap(trap, { on: 'GET /api/v4/leads', times: 1 })
    const out = await ticks(bench, bench.walk.changes('events', { since: T - 100 }), 1)
    expect(out.letGo.map((one) => [one.feed, sorted(one.ids)])).toEqual([['leads', range(1, 30)]])
    expect([...out.read.get('contacts')!]).toEqual([5])
  })

  test('not found: is let go and named', async () => {
    const bench = await through(
      (server) => async (url, init) =>
        new URL(url).pathname.endsWith('/customers/7/notes')
          ? new Response('{"title":"Not Found","status":404,"detail":"Not found"}', {
              status: 404,
              headers: { 'content-type': 'application/problem+json' },
            })
          : server.fetch(url, init),
      { account: { customers_mode: 'segments' }, customers: [{ id: 7 }] },
    )
    emit(bench.server.world, 'entity_merged', { type: 'customers', id: 7 }, T - 5)
    const out = await ticks(bench, bench.walk.changes('events', { since: T - 100 }), 1)
    expect(out.letGo).toEqual([{ feed: 'notes:customers', ids: [7], card: 'customers' }])
  })
})

describe('an element whose id cannot be read', () => {
  test.each(['string', 'missing'] as const)('%s: nobody of its page is told gone', async (id) => {
    const bench = await start({ leads: range(1, 5).map((one) => ({ id: one })), contacts: [{ id: 50 }] })
    changedTo(bench, 'leads', range(1, 5))
    bench.server.trap('bad_element', { on: 'GET /api/v4/leads', id })
    bench.server.world.contacts.get(50)!.is_deleted = true
    emit(bench.server.world, 'contact_deleted', { type: 'contacts', id: 50 }, T - 5)
    const out = await ticks(bench, bench.walk.changes('events', { since: T - 100 }), 1)
    expect(idsGone(out.gone, 'leads')).toEqual([])
    expect(idsGone(out.gone, 'contacts')).toEqual([50])
    expect(out.letGo.map((one) => [one.feed, one.ids.length])).toEqual([['leads', 1]])
    const found = await byAllIds(bench.walk, 'leads', range(1, 5))
    expect(found.missing).toEqual([])
  })
})

describe('the clock of the machine', () => {
  test.each([1200, 86_400, 172_800] as const)(
    'a cursor made while it ran %d seconds ahead reads what has changed since, whenever it was put right',
    async (ahead) => {
      const { amo, server, clock } = await start({ leads: [{ id: 1, updated_at: T - 9 }] })
      let skew: number = ahead
      const walk = createWalk(amo, { now: () => clock.now + skew })
      let cursor = walk.changes('leads')
      /* A clock more than a day off is only seen while it still is off. */
      skew = ahead > 86_400 ? ahead : 0
      clock.now += 1800
      server.world.leads.set(2, { ...(blank(server.world, 'leads', 2, clock.now - 1700) as Lead) })
      const seen: number[] = []
      for await (const step of walk.run([cursor])) {
        seen.push(...step.items.map(({ id }) => id))
        cursor = step.cursor
      }
      expect(seen).toContain(2)
    },
  )

  test.each(['leads', 'events'] as const)(
    'a pass of %s after the clock went back still reaches amo now',
    async (feed) => {
      const { amo, server, clock } = await start({ leads: [{ id: 1, updated_at: T - 9 }] })
      let skew = 86_400
      const walk = createWalk(amo, { now: () => clock.now + skew })
      let cursor = walk.changes(feed)
      const run = async () => {
        const ids: unknown[] = []
        for await (const step of walk.run([cursor])) {
          ids.push(...step.items.map((item) => Reflect.get(item, 'entity_id') ?? Reflect.get(item, 'id')))
          cursor = step.cursor
        }
        return ids
      }
      await run()
      skew = 0
      clock.now += 1800
      server.world.leads.set(2, { ...(blank(server.world, 'leads', 2, clock.now - 60) as Lead) })
      emit(server.world, 'lead_added', { type: 'leads', id: 2 }, clock.now - 60)
      expect(await run()).toContain(2)
    },
  )

  test('a `fetch` that drops the `Date` of amo fails aloud, naming it', async () => {
    const { walk } = await through(
      (server) => async (url, init) => {
        const answer = await server.fetch(url, init)
        return new Response(answer.status === 204 ? null : await answer.text(), { status: answer.status })
      },
      { leads: leads(3) },
    )
    const running = given(walk, [walk.changes('leads')])
    await expect(running).rejects.toThrow('`Date`')
    await expect(walk.step(walk.changes('leads'))).rejects.toThrow('`fetch`')
    expect(unique(await given(walk, [walk.load('leads')]))).toEqual(range(1000, 3))
  })
})

describe('where a cursor of events may be begun anew from', () => {
  test('is behind everything that still waits, and at the end of the pass once nothing does', async () => {
    let isDeaf = true
    const bench = await through(
      (server) => async (url, init) =>
        isDeaf && asked(url).has('filter[id][]') ? unanswered() : server.fetch(url, init),
      { leads: range(1, 40).map((id) => ({ id })) },
    )
    for (const id of range(1, 40)) {
      bench.server.world.leads.get(id)!.is_deleted = true
      emit(bench.server.world, 'lead_deleted', { type: 'leads', id }, T - 86_400 * 3 + id)
    }
    const stuck = await ticks(bench, bench.walk.changes('events', { since: T - 86_400 * 4 }), 1)
    expect(stuck.cursor.since).toBeLessThan(T - 86_400 * 3)
    isDeaf = false
    const anew = await ticks(bench, bench.walk.changes('events', { since: stuck.cursor.since }), 1)
    expect(idsGone(anew.gone, 'leads')).toEqual(range(1, 40))
    expect(anew.cursor.since).toBeGreaterThan(T - 600)
    const after = await ticks(bench, stuck.cursor, 2)
    expect(after.cursor.since).toBeGreaterThan(T - 600)
  })

  test('moves on: a pass begins where the last one ended', async () => {
    const bench = await start({ leads: leads(3) })
    const first = await ticks(bench, bench.walk.changes('leads'), 1)
    bench.clock.now += 86_400
    const before = bench.server.requests.length
    await ticks(bench, first.cursor, 1)
    const from = Number(new URLSearchParams(bench.server.requests[before]!.query).get('filter[updated_at][from]'))
    expect(from).toBeGreaterThanOrEqual(T - 601)
  })
})

describe('what amo cannot answer however it is asked', () => {
  test('a width that has not been answered is not tried again at every window', async () => {
    const seed = { leads: range(1, 300).map((id) => ({ id, updated_at: T - id * 86_400 * 12 })) }
    const { walk, server } = await start(seed)
    server.trap('heavy_range', { wider: 86_400 * 8, status: 504 })
    let failures = 0
    const ids: number[] = []
    for await (const step of walk.run([walk.load('leads', { from: T - 86_400 * 3650 })])) {
      ids.push(...step.items.map(({ id }) => id))
      if (step.failure) failures += 1
    }
    expect(unique(ids)).toEqual(range(1, 300))
    expect(failures).toBeLessThan(60)
  })

  test.each([
    ['leads of one second', 'leads'],
    ['products', 'elements:60'],
  ] as const)('a page of %s too heavy at 250 is asked halved', async (_, feed) => {
    const seed = {
      leads: range(1, 1000).map((id) => ({ id, updated_at: T - 100 })),
      catalogs: [{ id: 60, name: 'Goods' }],
      catalogElements: range(1, 1000).map((id) => ({ id, catalog_id: 60 })),
    }
    /* amo gives up on a page for its weight: more than a hundred elements in one answer. */
    const { walk } = await through(
      (server) => async (url, init) => {
        const answer = await server.fetch(url, init)
        if (answer.status !== 200 || url.includes('pipelines')) return answer
        const body = (await answer.json()) as { _embedded: Record<string, unknown[]> }
        return Object.values(body._embedded)[0]!.length > 100
          ? unanswered()
          : new Response(JSON.stringify(body), { headers: answer.headers })
      },
      seed,
    )
    const cursor = walk.load(feed, feed === 'leads' ? { from: T - 130, to: T } : {})
    expect(unique(await given(walk, [cursor]))).toEqual(range(1, 1000))
  })

  /* What docs/walk.md tells the project to do about it. */
  test.each([true, false])(
    'a second that never answers is the end of `left` that is read from, and is stepped over (newest: %p)',
    async (newest) => {
      const bad = T - 500
      const holds = (url: string) => {
        const from = asked(url).get('filter[updated_at][from]')
        return from !== null && Number(from) + 1 <= bad && bad <= Number(asked(url).get('filter[updated_at][to]')) - 1
      }
      const { walk } = await through(
        (server) => async (url, init) => (holds(url) ? unanswered() : server.fetch(url, init)),
        { contacts: range(1, 20).map((id) => ({ id, updated_at: T - id * 50 })) },
        { pageSize: 5 },
      )
      const stuck = await ticks({ walk, clock: { now: T } } as Bench, walk.load('contacts', { newest }), 2)
      expect(stuck.failures.length).toBeGreaterThan(0)
      const left = stuck.cursor.left!
      expect(newest ? left.to : left.from).toBe(bad)
      const past = { ...left, ...(newest ? { to: left.to - 1 } : { from: left.from + 1 }) }
      const rest = await ticks({ walk, clock: { now: T } } as Bench, { ...stuck.cursor, left: past }, 1)
      expect(rest.cursor.left).toBeNull()
      const ids = new Set([...(stuck.read.get('contacts') ?? []), ...rest.read.get('contacts')!])
      /* Nobody else is lost; the one of that second may still come on the border of a neighbouring range. */
      expect(range(1, 20).filter((id) => !ids.has(id) && T - id * 50 !== bad)).toEqual([])
    },
  )

  test('the pipelines, silent in the middle of a pass, are asked no smaller and no more than three times', async () => {
    const { walk, server } = await start({ leads: leads(3) })
    server.trap('unavailable', { on: 'GET /api/v4/leads/pipelines' })
    const error = await failureOf(walk, [walk.load('leads', { from: T - 86_400 })])
    expect(error.operation).toBe('GET /api/v4/leads/pipelines')
    expect(server.requests.filter(({ path }) => path.endsWith('pipelines'))).toHaveLength(3)
  })
})

describe('tasks and notes read anew', () => {
  test('of the cards asked for, or the walk fails aloud', async () => {
    const tasks = range(1, 60).map((id) => ({ id, entity_id: 2, complete_till: T }))
    const bench = await start({ leads: [{ id: 1 }, { id: 2 }], tasks })
    emit(bench.server.world, 'lead_restored', { type: 'leads', id: 1 }, T - 5)
    bench.server.trap('filters_ignored', { on: 'GET /api/v4/tasks' })
    const out = await ticks(bench, bench.walk.changes('events', { since: T - 100 }), 1)
    expect(out.failures).toContain('unavailable')
    expect([...(out.read.get('tasks') ?? [])]).toEqual([])
  })

  test('are all of them: many cards and many pages', async () => {
    const tasks = range(1, 260).map((id) => ({ id, entity_id: 1 + (id % 130), complete_till: T }))
    const bench = await start({ leads: range(1, 130).map((id) => ({ id })), tasks }, { pageSize: 20 })
    for (const id of range(1, 130)) emit(bench.server.world, 'lead_restored', { type: 'leads', id }, T - 5)
    const out = await ticks(bench, bench.walk.changes('events', { since: T - 100, follow: ['tasks'] }), 1)
    expect(sorted([...out.read.get('tasks')!])).toEqual(range(1, 260))
    const cards = bench.server.requests.map(({ query }) => new URLSearchParams(query).getAll('filter[entity_id][]'))
    expect(Math.max(...cards.map((ids) => ids.length))).toBe(50)
  })

  test('of merged buyers, buyer by buyer', async () => {
    const notes = range(1, 8).map((id) => ({ id, entity_type: 'customers' as const, entity_id: 5 + (id % 2) }))
    const bench = await start({ account: { customers_mode: 'segments' }, customers: [{ id: 5 }, { id: 6 }], notes })
    for (const id of [5, 6]) emit(bench.server.world, 'entity_merged', { type: 'customers', id }, T - 5)
    const out = await ticks(bench, bench.walk.changes('events', { since: T - 100 }), 1)
    expect(sorted([...out.read.get('customers')!])).toEqual([5, 6])
    expect(sorted([...out.read.get('notes:customers')!])).toEqual(range(1, 8))
  })

  test('only of the types kept, when told', async () => {
    const notes = [
      { id: 50, entity_id: 1, note_type: 'common' },
      { id: 51, entity_id: 1, note_type: 'call_in' },
    ]
    const bench = await start({ leads: [{ id: 1 }], notes })
    emit(bench.server.world, 'lead_restored', { type: 'leads', id: 1 }, T - 5)
    const cursor = bench.walk.changes('events', { since: T - 100, noteTypes: ['common'] })
    const out = await ticks(bench, cursor, 1)
    expect([...out.read.get('notes:leads')!]).toEqual([50])
  })

  test('wait for the end of the events of the pass', async () => {
    const events = range(1, 30).map((id) => ({
      id: `e${id}`,
      type: 'lead_added',
      entity_id: 1,
      created_at: T - 50 - id,
    }))
    const bench = await start({ leads: [{ id: 1 }], events }, { pageSize: 5 })
    emit(bench.server.world, 'lead_restored', { type: 'leads', id: 1 }, T - 5)
    await ticks(bench, bench.walk.changes('events', { since: T - 100, follow: ['tasks'] }), 1)
    const paths = bench.server.requests.map(({ path }) => path)
    expect(paths.indexOf('/api/v4/tasks')).toBeGreaterThan(paths.lastIndexOf('/api/v4/events'))
  })
})

describe('what the events of every kind of card ask', () => {
  test('deletions of companies and buyers, and an untying told alone', async () => {
    const bench = await start({
      account: { customers_mode: 'segments' },
      leads: [{ id: 1 }],
      contacts: [{ id: 5 }],
    })
    const world = bench.server.world
    emit(world, 'company_deleted', { type: 'companies', id: 30 }, T - 9)
    emit(world, 'customer_deleted', { type: 'customers', id: 7 }, T - 8)
    emit(world, 'entity_unlinked', { type: 'leads', id: 1 }, T - 7, {
      before: [{ link: { entity: { type: 'contact', id: 5 } } }],
    })
    const out = await ticks(bench, bench.walk.changes('events', { since: T - 100 }), 1)
    expect(idsGone(out.gone, 'companies')).toEqual([30])
    expect(idsGone(out.gone, 'customers')).toEqual([7])
    expect([...out.read.get('leads')!]).toEqual([1])
    expect([...out.read.get('contacts')!]).toEqual([5])
  })

  test('more than one question holds: every one of 420 deleted deals is told', async () => {
    const bench = await start({ leads: range(1, 420).map((id) => ({ id })) })
    for (const id of range(1, 420)) {
      bench.server.world.leads.get(id)!.is_deleted = true
      emit(bench.server.world, 'lead_deleted', { type: 'leads', id }, T - 600 + id)
    }
    const out = await ticks(bench, bench.walk.changes('events', { since: T - 700 }), 1)
    expect(idsGone(out.gone, 'leads')).toEqual(range(1, 420))
  })

  test('the deals of a company that goes and comes back are read with the deals that changed', async () => {
    const bench = await start({
      leads: [{ id: 1, updated_at: T - 90_000, _embedded: { companies: [{ id: 30 }] } }],
      companies: [{ id: 30 }],
    })
    const own = createPrivate(bench.amo)
    const first = await ticks(bench, bench.walk.changes('leads'), 1)
    await own.remove('companies', [30])
    const gone = await ticks(bench, first.cursor, 1)
    expect([...gone.read.get('leads')!]).toEqual([1])
    bench.clock.now += 3600
    await own.restore('companies', [30])
    const back = await ticks(bench, gone.cursor, 1)
    expect([...back.read.get('leads')!]).toEqual([1])
  })

  test('the deals of a contact that comes back are read again: the tie is back', async () => {
    const bench = await start({
      leads: [{ id: 1, _embedded: { contacts: [{ id: 5 }] } }],
      contacts: [{ id: 5 }],
    })
    const own = createPrivate(bench.amo)
    await own.remove('contacts', [5])
    bench.clock.now += 10
    const first = await ticks(bench, bench.walk.changes('events', { follow: ['leads'] }), 1)
    await own.restore('contacts', [5])
    bench.clock.now += 10
    const out = await ticks(bench, first.cursor, 1)
    expect([...out.read.get('leads')!]).toEqual([1])
  })

  test('a task and a note removed by themselves are told gone', async () => {
    const bench = await start({
      leads: [{ id: 1 }],
      tasks: [{ id: 40, entity_id: 1, complete_till: T }],
      notes: [{ id: 50, entity_id: 1 }],
    })
    const own = createPrivate(bench.amo)
    await own.remove('tasks', [40])
    await own.remove('notes', [50])
    bench.clock.now += 10
    const out = await ticks(bench, bench.walk.changes('events', { since: T - 100 }), 1)
    expect(idsGone(out.gone, 'tasks')).toEqual([40])
    expect(idsGone(out.gone, 'notes:leads')).toEqual([50])
  })
})

describe('what a step tells of what nobody can read', () => {
  test('of a whole list, of events, and of what is read after them', async () => {
    const bench = await start({
      catalogs: [{ id: 60, name: 'Goods' }],
      catalogElements: range(1, 3).map((id) => ({ id, catalog_id: 60 })),
      leads: range(1, 3).map((id) => ({ id })),
    })
    bench.server.trap('bad_element', { on: 'GET /api/v4/catalogs/{list_id}/elements', times: 1 })
    const elements = await ticks(bench, bench.walk.changes('elements:60'), 1)
    expect(elements.rejected).toHaveLength(1)
    changedTo(bench, 'leads', range(1, 3))
    bench.server.world.events.push({ ...bench.server.world.events.at(-1)!, id: 'odd', created_by: 'nobody' as never })
    bench.server.trap('bad_element', { on: 'GET /api/v4/leads', times: 1 })
    const events = await ticks(bench, bench.walk.changes('events', { since: T - 100 }), 1)
    expect(events.rejected).toContain('odd')
    expect(events.rejected).toHaveLength(2)
  })
})

describe('a run and the account', () => {
  test.each([
    ['blocked', 'blocked'],
    ['not_paid', 'not_paid'],
    ['limited', 'limited'],
    ['renamed', 'moved'],
  ] as const)('%s ends it, whichever feed hears it', async (trap, kind) => {
    const { walk, server } = await start({ leads: leads(3) })
    server.trap(trap)
    expect((await refusalOf(given(walk, [walk.load('leads')]))).kind).toBe(kind)
  })

  test('a key that is dead ends it', async () => {
    const { walk, server } = await start({ leads: leads(3) })
    server.keys = []
    expect((await refusalOf(given(walk, [walk.load('leads')]))).kind).toBe('unauthorized')
  })

  test('the signal of the client ends it too', async () => {
    const { amo } = await start({ leads: leads(30) })
    const stop = new AbortController()
    const walk = createWalk(amo.with({ signal: stop.signal }), { pageSize: 5 })
    const running = (async () => {
      for await (const _ of walk.run([walk.load('leads')])) stop.abort(new Error('enough'))
    })()
    await expect(running).rejects.toThrow('enough')
  })
})

describe('what amo is asked', () => {
  const queries = (bench: Bench, path: string) =>
    bench.server.requests.filter((one) => one.path === path).map(({ query }) => new URLSearchParams(query))

  test('to add to the elements of every feed, and by their ids too', async () => {
    const bench = await start(
      {
        account: { customers_mode: 'segments' },
        customers: [{ id: 7 }],
        companies: [{ id: 30 }],
        catalogs: [{ id: 1, name: 'Goods' }],
        catalogElements: [{ id: 1, catalog_id: 1 }],
      },
      {
        with: {
          companies: ['contacts'],
          customers: ['contacts'],
          events: ['lead_name'],
          notes: ['is_pinned'],
        },
      },
    )
    emit(bench.server.world, 'lead_added', { type: 'leads', id: 1 }, T - 5)
    await given(bench.walk, [
      bench.walk.load('companies'),
      bench.walk.load('customers'),
      bench.walk.load('events'),
      bench.walk.load('notes:leads'),
      bench.walk.load('elements:1'),
      bench.walk.load('tasks'),
    ])
    await byAllIds(bench.walk, 'companies', [30])
    expect(new Set(queries(bench, '/api/v4/companies').map((one) => one.get('with')))).toEqual(new Set(['contacts']))
    expect(queries(bench, '/api/v4/customers')[0]!.get('with')).toBe('contacts')
    expect(queries(bench, '/api/v4/events')[0]!.get('with')).toBe('lead_name')
    expect(queries(bench, '/api/v4/leads/notes')[0]!.get('with')).toBe('is_pinned')
    expect(queries(bench, '/api/v4/tasks')[0]!.get('with')).toBeNull()
    expect(queries(bench, '/api/v4/catalogs/1/elements')[0]!.get('with')).toBeNull()
  })

  test('the tasks of a card of its own kind; incoming requests by their `uid`', async () => {
    const bench = await start({
      contacts: [{ id: 1 }],
      leads: [{ id: 1 }],
      tasks: [
        { id: 40, entity_id: 1, entity_type: 'contacts', complete_till: T },
        { id: 41, entity_id: 1, entity_type: 'leads', complete_till: T },
      ],
    })
    emit(bench.server.world, 'contact_restored', { type: 'contacts', id: 1 }, T - 5)
    const out = await ticks(bench, bench.walk.changes('events', { since: T - 100 }), 1)
    expect([...out.read.get('tasks')!]).toEqual([40])
    addUnsorted(bench.server.world, { pipeline_id: 100, _embedded: { leads: [], contacts: [], companies: [] } }, T)
    const [uid] = bench.server.world.unsorted.keys()
    expect((await byAllIds(bench.walk, 'unsorted', [uid!, 'gone'])).missing).toEqual(['gone'])
  })

  test('each id once, fifty requests or a hundred events at a time, and again if unanswered', async () => {
    const { walk, server } = await start({ leads: leads(3) })
    const uids = range(1, 120).map(String)
    await byAllIds(walk, 'unsorted', [...uids, ...uids])
    await byAllIds(walk, 'events', uids)
    const sizes = (path: string, name: string) =>
      server.requests
        .filter((one) => one.path === path)
        .map(({ query }) => new URLSearchParams(query))
        .map((one) => (name === 'filter[id]' ? one.get(name)!.split(',').length : one.getAll(name).length))
    expect(sizes('/api/v4/leads/unsorted', 'filter[uid][]')).toEqual([50, 50, 50, 50, 20, 20])
    expect(sizes('/api/v4/events', 'filter[id]')).toEqual([100, 100, 20, 20])
    server.trap('unavailable', { on: 'GET /api/v4/leads', times: 1 })
    expect((await byAllIds(walk, 'leads', [1000])).missing).toEqual([])
    await expect(byAllIds(walk, 'unsorted', [''])).rejects.toThrow('ids.0')
  })
})

describe('options of a walk', () => {
  test.each([{ pageSize: 4 }, { pageSize: 1 }])('%p is refused', async (options) => {
    const { amo } = await start()
    expect(() => createWalk(amo, options)).toThrow('out_of_range')
  })

  test('milliseconds are not seconds; feeds and keys amo has not are told', async () => {
    const { walk } = await start()
    expect(() => walk.load('leads', { from: T * 1000 })).toThrow('not_seconds')
    expect(() => walk.changes('leads', { since: T * 1000 })).toThrow('not_seconds')
    const cursor = walk.load('leads')
    expect((await refusalOf(walk.step({ ...cursor, feed: 'deals' as never }))).faults).toMatchObject([
      { path: 'cursor.feed' },
    ])
    expect((await refusalOf(walk.step({ ...cursor, extra: 1 } as never))).kind).toBe('invalid')
    expect(() => walk.changes('events', { types: ['lead_added'] })).toThrow('without_follow_up_types')
    expect(walk.changes('events', { types: ['lead_added'], follow: false }).types).toEqual(['lead_added'])
    expect(walk.changes('events', { types: FOLLOW_UP_TYPES }).follow).toBeDefined()
  })

  test('a load reaches from the beginning of amo to now; a pass of changes reads ten minutes again', async () => {
    const bench = await start()
    expect(bench.walk.load('leads').left).toEqual({ from: 1_230_768_000, to: T })
    expect(bench.walk.load('leads', { to: T - 100 }).since).toBe(T - 100)
    const first = await ticks(bench, bench.walk.changes('leads'), 1)
    const before = bench.server.requests.length
    await ticks(bench, first.cursor, 1)
    const from = Number(new URLSearchParams(bench.server.requests[before]!.query).get('filter[updated_at][from]'))
    expect(from).toBe(T - 600 - 1)
  })

  test('an account without pipelines is no account', async () => {
    const { walk, server } = await start({ leads: leads(3) })
    server.world.pipelines.clear()
    const error = await failureOf(walk, [walk.load('leads')])
    expect(error.operation).toBe('GET /api/v4/leads/pipelines')
  })
})

/* One event, as `follow` reads it. */
const told = (type: string, entity_type: string, entity_id: number, value_after: unknown[] = []): Event =>
  ({ type, entity_type, entity_id, created_at: T, value_before: [], value_after }) as unknown as Event

describe('the questions the events add to those that wait', () => {
  test('a list under way takes no more: its cards named again are read anew, and the cursor given out stays', () => {
    const place = { offset: 5, seen: [5], stale: 0, tries: 0 }
    const under = { feed: 'tasks' as const, ids: [1], card: 'leads' as const, place }
    const before = { since: T - 9, isWaiting: true, asks: [under] }
    const { todo } = follow([told('lead_restored', 'lead', 1)], new Set(['tasks']), before, T)
    expect(todo!.asks).toEqual([under, { feed: 'tasks', ids: [1], card: 'leads' }])
    expect(before.asks).toEqual([under])
  })

  test('hold 250 ids each, and go before those amo has not answered', () => {
    const slow = { feed: 'notes:leads' as const, ids: [1], card: 'leads' as const, isSlow: true as const }
    const events = range(1, 600).map((id) => told('entity_responsible_changed', 'lead', id))
    const { todo } = follow(events, new Set(['leads']), { since: T, isWaiting: false, asks: [slow] }, T)
    expect(todo!.asks.map((ask) => [ask.feed, ask.ids.length])).toEqual([
      ['leads', 250],
      ['leads', 250],
      ['leads', 100],
      ['notes:leads', 1],
    ])
  })

  test('tell of a deleted note only when its notes are kept', () => {
    const event = told('common_note_deleted', 'lead', 1, [{ note: { id: 50 } }])
    expect(follow([event], new Set(['tasks']), undefined, T).gone).toEqual([])
    expect(follow([event], new Set(['notes:leads']), undefined, T).gone).toEqual([
      { feed: 'notes:leads', id: 50, at: T },
    ])
  })
})

/* Steps of one cursor until it is done, fails or has taken `most` steps. */
async function stepped(walk: Walk, cursor: Cursor, most: number, each: (items: unknown[]) => void = () => {}) {
  const ids: number[] = []
  let at = cursor
  for (let steps = 0; steps < most; steps += 1) {
    const step = await walk.step(at)
    at = step.cursor
    ids.push(...step.items.map((item) => Number(Reflect.get(item, 'id'))))
    each(step.items)
    if (step.done || step.failure) return { ids, failure: step.failure }
  }
  return { ids, failure: undefined }
}

/** The answers of the server to `path` with their list changed on the way. */
const changedList =
  (path: string, change: (list: Record<string, unknown>[], query: URLSearchParams) => void) =>
  (server: AmoServer): AmoOptions['fetch'] =>
  async (url, init) => {
    const answer = await server.fetch(url, init)
    if (new URL(url).pathname !== path || answer.status !== 200) return answer
    const body = (await answer.json()) as { _embedded: Record<string, Record<string, unknown>[]> }
    change(Object.values(body._embedded)[0]!, asked(url))
    return new Response(JSON.stringify(body), { headers: answer.headers })
  }

describe('a list that moves under the walk', () => {
  const products = (count: number) => ({
    catalogs: [{ id: 60, name: 'Goods' }],
    catalogElements: range(1, count).map((id) => ({ id, catalog_id: 60 })),
  })

  test('loses far more than a page holds: it is gone back over twice as far each time', async () => {
    const { walk, server } = await start(products(1500), { pageSize: 5 })
    let isGone = false
    const out = await stepped(walk, walk.load('elements:60'), 900, (items) => {
      /* Newest first: all above 600 have been read when 600 comes. */
      if (isGone || !items.some((item) => Reflect.get(Object(item), 'id') === 600)) return
      isGone = true
      for (const id of range(620, 700)) server.world.catalogElements.delete(id)
    })
    expect(out.failure).toBeUndefined()
    expect(unique(out.ids)).toEqual(range(1, 1500))
  })

  test('loses some again and again, far apart: each return is counted anew', async () => {
    const { walk, server } = await start(products(600), { pageSize: 5 })
    let steps = 0
    let top = 600
    const out = await stepped(walk, walk.load('elements:60'), 900, () => {
      if ((steps += 1) % 5 !== 0 || top <= 444) return
      /* Six of those already read go: more than two pages have in common. */
      for (const id of range(top - 5, 6)) server.world.catalogElements.delete(id)
      top -= 6
    })
    expect(out.failure).toBeUndefined()
    expect(unique(out.ids)).toEqual(range(1, 600))
  })

  test('has an element whose id is no number: it says nothing of where the page stands', async () => {
    const { walk } = await through(
      changedList('/api/v4/leads', (list) => {
        for (const one of list) if (one.id === 1004) one.id = 'x'
      }),
      { leads: leads(30) },
      { pageSize: 5 },
    )
    const out = await stepped(walk, walk.load('leads', { from: T - 86_400 }), 100)
    expect(out.failure).toBeUndefined()
    expect(unique(out.ids)).toEqual(range(1000, 30).filter((id) => id !== 1004))
  })
})

describe('incoming requests amo lists wrongly', () => {
  const crowd = async (spoil: (list: Record<string, unknown>[], query: URLSearchParams) => void) => {
    const bench = await through(changedList('/api/v4/leads/unsorted', spoil), {}, { pageSize: 5 })
    for (const index of range(1, 14)) {
      addUnsorted(
        bench.server.world,
        { pipeline_id: 100, _embedded: { leads: [], contacts: [], companies: [] } },
        T - index,
      )
    }
    return bench
  }

  test('one page again and again, whatever is asked, is a failure', async () => {
    const { walk, server } = await crowd(() => {})
    server.trap('same_page', { on: 'GET /api/v4/leads/unsorted' })
    const out = await stepped(walk, walk.load('unsorted'), 100)
    expect(out.failure?.faults).toMatchObject([{ code: 'same_page' }])
  })

  test('pages that never join the ones before are a failure, not an endless reading', async () => {
    const { walk } = await crowd((list, query) => {
      if (query.get('page') !== '1') for (const one of list) one.uid = `foreign ${String(one.uid)}`
    })
    const out = await stepped(walk, walk.load('unsorted'), 200)
    expect(out.failure?.faults).toMatchObject([{ code: 'same_page' }])
  })
})

describe('a moment that does not fit its window', () => {
  test('of one element or two is no ignored filter: it has changed meanwhile', async () => {
    const { walk } = await through(
      changedList('/api/v4/leads', (list) => {
        if (list[0]) list[0].updated_at = T + 10_000
        if (list[1]) list[1].updated_at = 1
      }),
      { leads: leads(30) },
      { pageSize: 10 },
    )
    const out = await stepped(walk, walk.load('leads', { from: T - 86_400 }), 100)
    expect(out.failure).toBeUndefined()
    expect(unique(out.ids)).toEqual(range(1000, 30))
  })
})

describe('notes of buyers while the list of buyers moves or fails', () => {
  const seed = {
    account: { customers_mode: 'segments' },
    customers: range(1, 40).map((id) => ({ id })),
    notes: range(1, 40).map((id) => ({ id, entity_type: 'customers' as const, entity_id: id })),
  }

  test('a list that goes unanswered before every page is still read to its end', async () => {
    let asks = 0
    const { walk } = await through(
      (server) => async (url, init) =>
        new URL(url).pathname === '/api/v4/customers' && (asks += 1) % 2 === 1 ? unanswered() : server.fetch(url, init),
      seed,
      { pageSize: 5 },
    )
    expect(unique(await given(walk, [walk.load('notes:customers')]))).toEqual(range(1, 40))
  })

  test('failures far apart do not add up, though the pages between them bring no buyer to ask', async () => {
    let asks = 0
    let isArmed = false
    const bench = await through(
      (server) => async (url, init) =>
        new URL(url).pathname === '/api/v4/customers' && isArmed && (asks += 1) % 2 === 1
          ? unanswered()
          : server.fetch(url, init),
      { ...seed, customers: range(1, 200).map((id) => ({ id })) },
      { pageSize: 5 },
    )
    const ids: number[] = []
    for await (const step of bench.walk.run([bench.walk.load('notes:customers')])) {
      ids.push(...step.items.map(({ id }) => id))
      if (isArmed || !bench.server.requests.some(({ path }) => path === '/api/v4/customers/41/notes')) continue
      isArmed = true
      /* A hundred of those already read leave: page after page of the way back brings nobody new. */
      for (const id of range(60, 100)) bench.server.world.customers.delete(id)
    }
    expect(isArmed).toBeTrue()
    expect(unique(ids)).toEqual(range(1, 40))
  })

  test('each buyer is asked once, though those read leave the list', async () => {
    const { walk, server } = await start(seed, { pageSize: 5 })
    let isGone = false
    const out = await stepped(walk, walk.load('notes:customers'), 200, () => {
      const paths = server.requests.filter(({ path }) => path.endsWith('/notes'))
      if (isGone || paths.length < 10) return
      isGone = true
      for (const id of range(36, 3)) server.world.customers.delete(id)
    })
    expect(unique(out.ids)).toEqual(range(1, 40))
    const paths = server.requests.filter(({ path }) => path.endsWith('/notes')).map(({ path }) => path)
    expect(new Set(paths).size).toBe(paths.length)
  })
})

describe('a crowded second of events', () => {
  const second = (count: number) =>
    range(1, count).map((id) => ({
      id: `e${String(id).padStart(4, '0')}`,
      type: 'lead_added',
      entity_id: id,
      created_at: T - 50,
    }))

  test('pages that repeat some of each other are no repeated page', async () => {
    const { walk, server } = await start({ events: second(134) }, { pageSize: 10 })
    server.trap('loose_seconds')
    const out = await stepped(walk, walk.load('events', { from: T - 100 }), 200)
    expect(out.failure).toBeUndefined()
  })

  test('that never ends, a new page every time, is a failure', async () => {
    let answers = 0
    /* Every page is the first one under new ids, with a next one. */
    const endless = changedList('/api/v4/events', (list) => {
      answers += 1
      for (const one of list) one.id = `${answers} ${String(one.id)}`
    })
    const { walk } = await through(
      (server) => {
        const endlessly = endless(server)!
        return (url, init) => endlessly(url.replace(/(?<name>[?&]page=)\d+/u, '$<name>1'), init)
      },
      { events: second(20) },
      { pageSize: 5 },
    )
    const out = await stepped(walk, walk.load('events', { from: T - 100 }), 1100)
    expect(out.failure?.faults).toMatchObject([{ code: 'same_page' }])
  })
})

describe('the window of events', () => {
  test('ends at a page that reaches into the second before it', async () => {
    const events = [
      ...range(1, 3).map((id) => ({ id: `in${id}`, type: 'lead_added', entity_id: 1, created_at: T - 5 })),
      ...range(1, 20).map((id) => ({ id: `out${id}`, type: 'lead_added', entity_id: 1, created_at: T - 101 })),
    ]
    const { walk, server } = await start({ events }, { pageSize: 5 })
    const out = await stepped(walk, walk.load('events', { from: T - 100 }), 100)
    expect(out.ids).toHaveLength(3)
    expect(server.requests).toHaveLength(1)
  })

  test('with a full page nobody can read is a failure, not an end', async () => {
    const events = range(1, 8).map((id) => ({ id: `e${id}`, type: 'lead_added', entity_id: 1, created_at: T - id }))
    const { walk, server } = await start({ events }, { pageSize: 5 })
    for (const event of server.world.events) Object.assign(event, { created_by: 'nobody' })
    const out = await stepped(walk, walk.load('events', { from: T - 100 }), 10)
    expect(out.failure?.faults).toMatchObject([{ code: 'unreadable' }])
  })

  test('is a day at first: a month of a large account never answers', async () => {
    const { walk, server } = await start()
    await walk.step(walk.load('events'))
    const query = new URLSearchParams(server.requests.at(-1)!.query)
    const span = Number(query.get('filter[created_at][to]')) - Number(query.get('filter[created_at][from]'))
    expect(span).toBeLessThanOrEqual(86_400 + 3)
  })
})

describe('what one card asks after its restore', () => {
  test('a page of its notes too heavy at 250 is asked halved, and all of them come', async () => {
    const notes = range(1, 300).map((id) => ({ id, entity_id: 1 }))
    const bench = await through(
      (server) => async (url, init) =>
        new URL(url).pathname.endsWith('/notes') && Number(asked(url).get('limit')) > 150
          ? unanswered()
          : server.fetch(url, init),
      { leads: [{ id: 1 }], notes },
    )
    emit(bench.server.world, 'lead_restored', { type: 'leads', id: 1 }, T - 5)
    const out = await ticks(bench, bench.walk.changes('events', { since: T - 100 }), 4)
    expect(sorted([...out.read.get('notes:leads')!])).toEqual(range(1, 300))
    expect(out.letGo).toEqual([])
  })

  test('is read with what is to add to notes', async () => {
    const bench = await start({ leads: [{ id: 1 }] }, { with: { notes: ['is_pinned'] } })
    emit(bench.server.world, 'lead_restored', { type: 'leads', id: 1 }, T - 5)
    await ticks(bench, bench.walk.changes('events', { since: T - 100 }), 1)
    const notes = bench.server.requests.find(({ path }) => path === '/api/v4/leads/notes')!
    expect(new URLSearchParams(notes.query).get('with')).toBe('is_pinned')
  })
})

describe('an account that closes on a question after an event', () => {
  test('ends the run: it is no fault of the question', async () => {
    const bench = await start({ leads: [{ id: 1 }] })
    changedTo(bench, 'leads', [1])
    bench.server.trap('not_paid', { on: 'GET /api/v4/leads' })
    const error = await refusalOf(ticks(bench, bench.walk.changes('events', { since: T - 100 }), 1))
    expect(error.kind).toBe('not_paid')
  })

  test('questions refused one after another do not end the feed', async () => {
    const open = new Set(['/api/v4/events', '/api/v4/account'])
    const bench = await through(
      (server) => async (url, init) =>
        open.has(new URL(url).pathname)
          ? server.fetch(url, init)
          : new Response('{"title":"Forbidden","status":403,"detail":"Forbidden"}', {
              status: 403,
              headers: { 'content-type': 'application/problem+json' },
            }),
      { account: { customers_mode: 'segments' }, leads: [{ id: 1 }] },
    )
    for (const [type, id] of [
      ['lead_restored', 'leads'],
      ['contact_restored', 'contacts'],
      ['company_restored', 'companies'],
      ['entity_merged', 'customers'],
    ] as const) {
      emit(bench.server.world, type, { type: id, id: 1 }, T - 5)
    }
    const out = await ticks(bench, bench.walk.changes('events', { since: T - 100 }), 1)
    expect(out.letGo).toHaveLength(12)
  })
})

describe('small things a project would notice', () => {
  test('a load that is over gives no step', async () => {
    const { walk } = await start()
    const over = await walk.step({ ...walk.load('contacts'), left: null })
    let steps = 0
    for await (const _ of walk.run([over.cursor])) steps += 1
    expect(steps).toBe(0)
  })

  test('a step is one question, never repeated', async () => {
    const { walk, server } = await start()
    server.trap('unavailable', { on: 'GET /api/v4/contacts' })
    expect((await walk.step(walk.load('contacts'))).failure?.kind).toBe('unavailable')
    expect(server.requests).toHaveLength(1)
  })

  test('notes of the types asked for are the only ones read, of buyers too', async () => {
    const { walk } = await start({
      account: { customers_mode: 'segments' },
      leads: [{ id: 1 }],
      customers: [{ id: 7 }],
      notes: [
        { id: 50, entity_id: 1, note_type: 'common' },
        { id: 51, entity_id: 1, note_type: 'call_in' },
        { id: 52, entity_type: 'customers', entity_id: 7, note_type: 'common' },
        { id: 53, entity_type: 'customers', entity_id: 7, note_type: 'call_in' },
      ],
    })
    const types = ['common']
    expect(unique(await given(walk, [walk.load('notes:leads', { types })]))).toEqual([50])
    expect(unique(await given(walk, [walk.load('notes:customers', { types })]))).toEqual([52])
  })

  test('a pass that begins before there was any time asks from its first second', async () => {
    const { walk, server } = await start()
    await walk.step(walk.changes('tasks', { since: 100 }))
    expect(Number(new URLSearchParams(server.requests[0]!.query).get('filter[updated_at][from]'))).toBeGreaterThan(0)
  })

  test('a machine that is steadily behind amo still asks one question for a quiet pass', async () => {
    const { amo, server, clock } = await start({ contacts: [{ id: 5, updated_at: T - 9 }] })
    const walk = createWalk(amo, { now: () => clock.now - 3600 })
    const bench = { walk, clock } as Bench
    const first = await ticks(bench, walk.changes('contacts'), 2)
    const before = server.requests.length
    await ticks(bench, first.cursor, 1)
    expect(server.requests.length - before).toBe(1)
  })

  test('quiet passes do not narrow the windows of a later long silence', async () => {
    const bench = await start({ contacts: [{ id: 5, updated_at: T - 9 }] })
    const quiet = await ticks(bench, bench.walk.changes('contacts'), 3)
    bench.clock.now += 86_400 * 60
    const before = bench.server.requests.length
    await ticks(bench, quiet.cursor, 1)
    expect(bench.server.requests.length - before).toBeLessThanOrEqual(2)
  })

  test('what is no word of amo is thrown as it is, from a run and from a step', async () => {
    const { server } = await start({ leads: leads(3) })
    const amo = createAmo({
      origin: 'https://example.amocrm.ru',
      tokens: {
        get: () => {
          throw new Error('the vault is down')
        },
      },
      budget: createBudget({ perSecond: 1000 }),
      fetch: server.fetch,
    })
    const walk = createWalk(amo, { now: () => T })
    await expect(given(walk, [walk.load('leads')])).rejects.toThrow('the vault is down')
    await expect(walk.step(walk.load('leads'))).rejects.toThrow('the vault is down')
    const events = {
      ...walk.changes('events'),
      todo: { since: T, isWaiting: false, asks: [{ feed: 'leads' as const, ids: [1] }] },
    }
    await expect(walk.step(events)).rejects.toThrow('the vault is down')
  })
})

const LATE =
  'incoming_mail,outgoing_mail,incoming_call,outgoing_call,entity_direct_message,lead_added,incoming_chat_message,outgoing_chat_message'

/* One run of a cursor of events: the moments of what it gives, what failed, and what it has asked. */
async function ran(bench: Bench, cursor: Cursor<'events'>) {
  const times: number[] = []
  const ids = new Set<string>()
  const failures: AmoError[] = []
  const gone: Gone[] = []
  let at = cursor
  const before = bench.server.requests.length
  for await (const step of bench.walk.run([at])) {
    at = step.cursor
    if (step.feed === 'events') {
      for (const event of step.items) ids.add(event.id)
      times.push(...step.items.map((event) => event.created_at))
    }
    gone.push(...step.gone)
    if (step.failure) failures.push(step.failure)
  }
  const events = bench.server.requests.slice(before).filter(({ path }) => path === '/api/v4/events')
  return { times, ids, failures, gone, cursor: at, asked: events.map(({ query }) => new URLSearchParams(query)) }
}
const called = (bench: Bench, at: number) => emit(bench.server.world, 'incoming_call', { type: 'leads', id: 1 }, at)
const typesOf = (queries: URLSearchParams[]) => queries.map((query) => query.get('filter[type]'))
/* amo's refusal of a type it does not know: it names the first one. */
const unknownType = (value?: string) =>
  new Response(JSON.stringify({ errors: { key: 'type', ...(value && { value }) }, detail: 'Invalid params.' }), {
    status: 400,
    headers: { 'content-type': 'application/problem+json' },
  })

describe('the events that come late', () => {
  test('a call dated an hour back and added now is read by the next reading back, which comes once an hour', async () => {
    const bench = await start({ leads: [{ id: 1 }] })
    const first = await ran(bench, bench.walk.changes('events'))
    bench.clock.now += 300
    called(bench, bench.clock.now - 3600)
    const soon = await ran(bench, first.cursor)
    expect(soon.times).toEqual([])
    expect(typesOf(soon.asked)).toEqual([null])
    bench.clock.now += 3600
    /* Of another type, a few seconds late: the overlap of the pass reads it, not the reading back. */
    emit(bench.server.world, 'common_note_added', { type: 'leads', id: 1 }, T + 100)
    const later = await ran(bench, soon.cursor)
    expect(later.times).toEqual([T + 300 - 3600, T + 100])
    expect(typesOf(later.asked)).toEqual([LATE, null])
    /* A day back from where the last pass ended, to where this one begins to read all types. */
    expect(Number(later.asked[0]!.get('filter[created_at][from]'))).toBe(T + 300 - 86_400 - 1)
    expect(later.cursor.late).toBeUndefined()
    bench.clock.now += 300
    expect(typesOf((await ran(bench, later.cursor)).asked)).toEqual([null])
  })

  test('are read back a day whatever the overlap, and only those of the types of the cursor', async () => {
    const passes = async (options: Parameters<Walk['changes']>[1]) => {
      const bench = await start({ leads: [{ id: 1 }] })
      const first = await ran(bench, bench.walk.changes('events', options))
      bench.clock.now += 3600
      called(bench, bench.clock.now - 80_000)
      return ran(bench, first.cursor)
    }
    expect((await passes({ overlap: 0 })).times).toHaveLength(1)
    const narrow = await passes({ types: ['incoming_call', 'common_note_added'], follow: false })
    expect(typesOf(narrow.asked)).toEqual(['incoming_call', 'incoming_call,common_note_added'])
    expect(narrow.times).toHaveLength(1)
    const none = await passes({ types: ['common_note_added'], follow: false })
    expect(typesOf(none.asked)).toEqual(['common_note_added'])
  })

  test('leave alone an overlap that reaches further than the reading back', async () => {
    const bench = await start({ leads: [{ id: 1 }] })
    const first = await ran(bench, bench.walk.changes('events', { overlap: 3 * 86_400 }))
    bench.clock.now += 3600
    called(bench, bench.clock.now - 2 * 86_400)
    const later = await ran(bench, first.cursor)
    expect(later.times).toEqual([T + 3600 - 2 * 86_400])
    expect(typesOf(later.asked)).toEqual([null])
  })

  test('a type the account does not know is left out of the reading back, the rest are read', async () => {
    const bench = await through(
      (server) => async (url, init) => {
        const types = asked(url).get('filter[type]')?.split(',') ?? []
        const unknown = types.find((type) => type.endsWith('_mail'))
        return unknown ? unknownType(unknown) : server.fetch(url, init)
      },
      { leads: [{ id: 1 }] },
    )
    const first = await ran(bench, bench.walk.changes('events'))
    bench.clock.now += 3600
    called(bench, bench.clock.now - 3000)
    const later = await ran(bench, first.cursor)
    expect(later.failures).toEqual([])
    expect(later.times).toHaveLength(1)
    expect(typesOf(later.asked)).toEqual([
      LATE.split(',')
        .filter((type) => !type.endsWith('_mail'))
        .join(),
      null,
    ])
  })

  test.each([
    ['refused without a name', () => unknownType(), 1],
    ['refused for a type that is not asked', () => unknownType('nothing'), 1],
    ['refused by a right', () => new Response('{"detail":"Forbidden"}', { status: 403 }), 0],
    ['never answered', () => new Response('<html></html>', { status: 504 }), 3],
  ])('a reading back %s is let go, is told, and stops nothing', async (name, answer, failures) => {
    const bench = await through(
      (server) => async (url, init) =>
        asked(url).get('filter[type]') && !url.includes('account') ? answer() : server.fetch(url, init),
      { leads: [{ id: 1 }, { id: 2 }] },
    )
    const first = await ran(bench, bench.walk.changes('events'))
    bench.clock.now += 3600
    bench.server.world.leads.get(2)!.is_deleted = true
    emit(bench.server.world, 'lead_deleted', { type: 'leads', id: 2 }, bench.clock.now - 60)
    const later = await ran(bench, first.cursor)
    if (name !== 'refused by a right') expect(later.failures).toHaveLength(failures)
    expect(later.gone.map(({ id }) => id)).toEqual([2])
    expect(later.cursor.left).toBeNull()
    expect(later.cursor.late).toBeUndefined()
    /* The pass goes on from where it reads all types, not from a day back. */
    expect(Number(later.asked.at(-1)!.get('filter[created_at][from]'))).toBeGreaterThan(T - 700)
    /* Not asked again before its hour. */
    bench.clock.now += 300
    expect(typesOf((await ran(bench, later.cursor)).asked)).toEqual([null])
  })

  test.each([3600, -3600])('come on time to a machine whose clock is %d seconds off amo', async (skew) => {
    const { amo, clock, server } = await start({ leads: [{ id: 1 }] })
    const walk = createWalk(amo, { now: () => clock.now + skew })
    const bench: Bench = { walk, amo, clock, server }
    let cursor = (await ran(bench, walk.changes('events', { since: T }))).cursor
    clock.now += 60
    called(bench, clock.now - 3600)
    let seen = 0
    for (let tick = 0; tick < 13; tick += 1) {
      clock.now += 300
      const out = await ran(bench, cursor)
      cursor = out.cursor
      seen += out.ids.size
    }
    expect(seen).toBeGreaterThan(0)
  })

  test('come on time when the machine clock is set anew and only follow-ups have heard amo since', async () => {
    const { amo, clock, server } = await start({ leads: [{ id: 1 }, { id: 2 }] })
    let skew = 3600
    const walk = createWalk(amo, { now: () => clock.now + skew })
    const bench: Bench = { walk, amo, clock, server }
    let cursor = (await ran(bench, walk.changes('events', { since: T }))).cursor
    clock.now += 60
    server.world.leads.get(2)!.is_deleted = true
    emit(server.world, 'lead_deleted', { type: 'leads', id: 2 }, clock.now - 10)
    /* The pass is stopped with its events read and its question not asked. */
    do cursor = (await walk.step(cursor)).cursor
    while (cursor.left !== null)
    expect(cursor.todo).toBeDefined()
    skew = 0
    clock.now += 60
    cursor = (await ran(bench, cursor)).cursor
    clock.now += 3600
    called(bench, clock.now - 80_000)
    expect((await ran(bench, cursor)).times).toContain(clock.now - 80_000)
  })

  test('are read through the pages of the reading back, stopped at any step, and the pass is done after it', async () => {
    const bench = await start({ leads: [{ id: 1 }] }, { pageSize: 5 })
    let cursor = (await ran(bench, bench.walk.changes('events'))).cursor
    bench.clock.now += 3600
    for (const index of range(1, 40)) called(bench, T - index * 1000)
    const times = new Set<number>()
    for (let steps = 0; steps < 100; steps += 1) {
      const walk = createWalk(bench.amo, { now: () => bench.clock.now, pageSize: 5 })
      const step = await walk.step(JSON.parse(JSON.stringify(cursor)) as Cursor<'events'>)
      cursor = step.cursor
      if (step.feed === 'events') for (const event of step.items) times.add(event.created_at)
      if (step.done) break
    }
    expect(cursor.left).toBeNull()
    expect(times.size).toBe(40)
  })

  test('an account that closes on the reading back ends the run: it is no fault of that question', async () => {
    const bench = await start({ leads: [{ id: 1 }] })
    const first = await ran(bench, bench.walk.changes('events'))
    bench.clock.now += 3600
    bench.server.trap('not_paid', { on: 'GET /api/v4/events', times: 1 })
    expect((await refusalOf(ran(bench, first.cursor))).kind).toBe('not_paid')
  })

  test('a silent reading back is asked narrower, and what is read of it stays read', async () => {
    let silences = 0
    const bench = await through(
      (server) => async (url, init) => {
        const query = asked(url)
        const span = Number(query.get('filter[created_at][to]')) - Number(query.get('filter[created_at][from]'))
        if (!query.get('filter[type]') || span <= 50_000) return server.fetch(url, init)
        silences += 1
        return unanswered()
      },
      { leads: [{ id: 1 }] },
    )
    const first = await ran(bench, bench.walk.changes('events'))
    bench.clock.now += 3600
    called(bench, bench.clock.now - 80_000)
    called(bench, bench.clock.now - 5000)
    const later = await ran(bench, first.cursor)
    expect(later.times).toHaveLength(2)
    expect(silences).toBe(1)
    /* After the silent one, which the server never saw: the two halves of the reading back, then all types. */
    expect(typesOf(later.asked)).toEqual([LATE, LATE, null])
  })

  test('a cursor stored by version 0.1.0 is read, between passes and in the middle of one', async () => {
    const bench = await start({
      leads: [{ id: 1 }],
      events: range(1, 3).map((id) => ({ id: `e${id}`, type: 'lead_added', entity_id: 1, created_at: T - 100 })),
    })
    const between = `{"v":1,"feed":"events","mode":"changes","left":null,"newest":false,"since":${T - 200},"overlap":600,
      "width":86400,"window":null,"skew":0,"read":${T - 200},"follow":["leads"]}`
    const next = await ran(bench, JSON.parse(between) as Cursor<'events'>)
    expect(next.ids.size).toBe(3)
    expect(typesOf(next.asked)[0]).toBe(LATE)
    const within = `{"v":1,"feed":"events","mode":"changes","left":{"from":${T - 800},"to":${T}},"newest":false,
      "since":${T - 200},"overlap":600,"width":86400,"window":{"offset":5,"seen":[],"stale":0,"tries":0,
      "from":${T - 800},"to":${T},"at":${T - 100},"cluster":{"at":${T - 100},"isSecond":true,"page":1}},
      "skew":0,"clock":${T},"read":${T - 200},"follow":["leads"]}`
    expect((await ran(bench, JSON.parse(within) as Cursor<'events'>)).ids.size).toBe(3)
  })
})

describe('a window a bulk change has made too heavy to read by id', () => {
  /* Two thousand cards changed within an hour, three days back. */
  const moment = (id: number) => T - 3 * 86_400 + ((id * 7919) % 3600)
  const bulk = () => range(1, 2000).map((id) => ({ id, updated_at: moment(id) }))
  async function walked(walk: Walk, cursor: Cursor) {
    const ids = new Set<number>()
    let failures = 0
    for await (const step of walk.run([cursor])) {
      for (const item of step.items) ids.add(Reflect.get(item, 'id') as number)
      if (step.failure) failures += 1
    }
    return { ids, failures }
  }
  const byTime = (server: AmoServer) =>
    server.requests.filter(({ query }) => new URLSearchParams(query).has('order[updated_at]'))

  test.each([true, false])(
    'is asked once by updated_at where its elements lie, and laid there (newest: %p)',
    async (newest) => {
      const { walk, server } = await start({ contacts: bulk() }, { pageSize: 50, windowItems: 200 })
      server.trap('heavy_range', { rows: 400, byId: true, status: 504 })
      const out = await walked(walk, walk.load('contacts', { from: T - 30 * 86_400, newest }))
      expect(out.ids.size).toBe(2000)
      expect(out.failures).toBe(1)
      expect(byTime(server)).toHaveLength(1)
    },
  )

  test('whose question by updated_at is silent too is halved, and it is not asked again', async () => {
    const { walk, server } = await start({ contacts: bulk() }, { pageSize: 50 })
    server.trap('heavy_range', { wider: 86_400 * 2, status: 504 })
    const out = await walked(walk, walk.load('contacts', { from: T - 30 * 86_400 }))
    expect(out.ids.size).toBe(2000)
    expect(byTime(server)).toHaveLength(1)
    expect(out.failures).toBeLessThan(8)
  })

  test('of a list that does not obey the order is halved: tasks, newest first', async () => {
    const tasks = range(1, 600).map((id) => ({ id, updated_at: T - 86_400 + id, complete_till: T }))
    const { walk, server } = await start({ tasks }, { pageSize: 50, windowItems: 100 })
    server.trap('heavy_range', { rows: 200, byId: true, status: 504 })
    const out = await walked(walk, walk.load('tasks', { from: T - 30 * 86_400 }))
    expect(out.ids.size).toBe(600)
    expect(byTime(server)).toHaveLength(1)
  })

  test.each([true, false])('takes nothing on the word of that question (newest: %p)', async (newest) => {
    const { walk, server } = await through(
      (inner) => async (url, init) => {
        const answer = await inner.fetch(url, init)
        if (!asked(url).has('order[updated_at]') || answer.status !== 200) return answer
        /* The twenty it should begin with are not shown. */
        const body = (await answer.json()) as { _embedded: { contacts: object[] } }
        body._embedded.contacts.splice(0, 20)
        return passed(answer, body)
      },
      { contacts: bulk() },
      { pageSize: 50, windowItems: 200 },
    )
    server.trap('heavy_range', { rows: 400, byId: true, status: 504 })
    const out = await walked(walk, walk.load('contacts', { from: T - 30 * 86_400, newest }))
    expect(out.ids.size).toBe(2000)
  })

  test('of the incoming stage is not asked where its elements lie: that would read another list', async () => {
    let isDeaf = false
    const { walk, server } = await through(
      (inner) => async (url, init) => {
        if (isDeaf || !asked(url).has('filter[statuses][0][status_id]')) return inner.fetch(url, init)
        isDeaf = true
        return unanswered()
      },
      { leads: range(1, 40).map((id) => ({ id, updated_at: T - id, ...(id % 2 && { status_id: 101 }) })) },
      { pageSize: 10 },
    )
    const out = await walked(walk, walk.load('leads', { from: T - 86_400 }))
    expect(out.ids.size).toBe(40)
    expect(isDeaf).toBeTrue()
    expect(byTime(server)).toEqual([])
  })

  test.each([
    ['finds nothing', () => new Response(null, { status: 204 })],
    ['is never answered', () => unanswered()],
  ])('whose question by updated_at %s is halved', async (_, answer) => {
    const { walk, server } = await through(
      (inner) => async (url, init) => (asked(url).has('order[updated_at]') ? answer() : inner.fetch(url, init)),
      { contacts: bulk() },
      { pageSize: 50 },
    )
    server.trap('heavy_range', { wider: 86_400 * 2, status: 504 })
    expect((await walked(walk, walk.load('contacts', { from: T - 30 * 86_400 }))).ids.size).toBe(2000)
  })

  test('reads no density from an element changed since the window was asked', async () => {
    const { walk, server } = await through(
      (inner) => async (url, init) => {
        const answer = await inner.fetch(url, init)
        if (!asked(url).has('order[updated_at]') || answer.status !== 200) return answer
        const body = (await answer.json()) as { _embedded: { contacts: { updated_at: number }[] } }
        body._embedded.contacts[0]!.updated_at = T + 1000
        return passed(answer, body)
      },
      { contacts: bulk() },
      { pageSize: 50, windowItems: 200 },
    )
    server.trap('heavy_range', { rows: 400, byId: true, status: 504 })
    const out = await walked(walk, walk.load('contacts', { from: T - 30 * 86_400 }))
    expect(out.ids.size).toBe(2000)
    expect(out.failures).toBe(1)
  })

  test('never asks again a question that has gone unanswered, however thin the list is', async () => {
    const contacts = range(1, 60).map((id) => ({ id, updated_at: T - id * 40_000 }))
    const silent: string[] = []
    const { walk } = await through(
      (server) => async (url, init) => {
        const query = asked(url)
        const span = Number(query.get('filter[updated_at][to]')) - Number(query.get('filter[updated_at][from]'))
        if (!query.has('order[id]') || span <= 86_400 * 3) return server.fetch(url, init)
        silent.push(url)
        return unanswered()
      },
      { contacts },
      { pageSize: 50 },
    )
    expect((await walked(walk, walk.load('contacts', { from: T - 30 * 86_400 }))).ids.size).toBe(60)
    expect(new Set(silent).size).toBe(silent.length)
  })

  test('laid by that question and silent by id again is halved, not asked once more', async () => {
    const contacts = range(1, 60).map((id) => ({ id, updated_at: T - (id - 1) * 40_000 }))
    const orders: string[] = []
    const { walk } = await through(
      (server) => async (url, init) => {
        const query = asked(url)
        const span = Number(query.get('filter[updated_at][to]')) - Number(query.get('filter[updated_at][from]'))
        const isSilent = query.has('order[id]') && span > 86_400 * 3
        if (query.has('filter[updated_at][from]')) {
          orders.push(query.has('order[id]') ? (isSilent ? 'silent' : 'id') : 'time')
        }
        return isSilent ? unanswered() : server.fetch(url, init)
      },
      { contacts },
      { pageSize: 50 },
    )
    expect((await walked(walk, walk.load('contacts', { from: T - 30 * 86_400 }))).ids.size).toBe(60)
    /* The first window, asked by time; its laid window, silent too: no second question by time for that one. */
    expect(orders.slice(0, 4)).toEqual(['silent', 'time', 'silent', 'silent'])
  })

  test('after that question is kept from the width that failed', async () => {
    const contacts = range(1, 600).map((id) => ({ id, updated_at: T - 86_400 - id }))
    const { walk, server } = await through(
      (inner) => async (url, init) => {
        const query = asked(url)
        const span = Number(query.get('filter[updated_at][to]')) - Number(query.get('filter[updated_at][from]'))
        return query.has('order[id]') && span > 86_400 * 20 ? unanswered() : inner.fetch(url, init)
      },
      { contacts },
      { pageSize: 50, windowItems: 200 },
    )
    const out = await walked(walk, walk.load('contacts', { from: T - 100 * 86_400 }))
    expect(out.ids.size).toBe(600)
    expect(out.failures).toBe(1)
    expect(byTime(server)).toHaveLength(1)
  })

  test('keeps the question in the cursor, so that a stop between loses nothing', async () => {
    const { walk, server, amo } = await start({ contacts: bulk() }, { pageSize: 50, windowItems: 200 })
    server.trap('heavy_range', { rows: 400, byId: true, status: 504 })
    const silent = await walk.step(walk.load('contacts', { from: T - 30 * 86_400 }))
    expect(silent.failure?.kind).toBe('unavailable')
    const other = createWalk(amo, { now: () => T, pageSize: 50, windowItems: 200 })
    const stored = JSON.parse(JSON.stringify(silent.cursor)) as Cursor<'contacts'>
    const out = await walked(other, stored)
    expect(out.ids.size).toBe(2000)
    expect(out.failures).toBe(0)
    expect(new URLSearchParams(server.requests[1]!.query).get('order[updated_at]')).toBe('desc')
  })
})

describe('a load of the events of some entities', () => {
  test('asks amo for them alone, and keeps that in its cursor; a cursor of changes takes none', async () => {
    const events = (['lead', 'contact', 'task'] as const).flatMap((type, kind) =>
      range(1, 20).map((id) => ({
        id: `${type}${id}`,
        type: 'entity_responsible_changed',
        entity_type: type,
        entity_id: id,
        created_at: T - 100 * id - kind,
      })),
    )
    const { walk, amo } = await start({ events }, { pageSize: 5 })
    const stored = await walk.step(walk.load('events', { from: T - 86_400, entity: ['lead', 'contact'] }))
    const other = createWalk(amo, { now: () => T, pageSize: 5 })
    const ids = await given(other, [JSON.parse(JSON.stringify(stored.cursor)) as Cursor<'events'>])
    expect(new Set([...ids, ...stored.items.map(({ id }) => id)]).size).toBe(40)
    expect(() => walk.load('leads', { entity: ['lead'] })).toThrow('not_of_feed')
    expect(() => walk.changes('events', { entity: ['lead'] } as never)).toThrow('unrecognized_keys')
    expect(() => walk.load('events', { entity: [] })).toThrow('too_small')
  })
})

describe('a second of more events than a page', () => {
  const crowd = () =>
    range(1, 300).map((id) => ({
      id: `e${String(id).padStart(4, '0')}`,
      type: 'lead_added',
      entity_id: 1,
      created_at: T - 50,
    }))

  test('is asked by itself once, for the one every wider range leaves out', async () => {
    const { walk, server } = await start({ events: crowd() })
    const ids = await given(walk, [walk.load('events', { from: T - 100 })])
    expect(new Set(ids).size).toBe(300)
    const alone = server.requests.filter(({ query }) => {
      const sent = new URLSearchParams(query)
      return sent.get('filter[created_at][from]') === sent.get('filter[created_at][to]')
    })
    expect(alone.length).toBeGreaterThan(0)
  })

  test('is whole for a load of that second alone, as a late note asks for it', async () => {
    const { walk } = await start({ events: crowd() })
    expect(new Set(await given(walk, [walk.load('events', { from: T - 50, to: T - 50 })])).size).toBe(300)
  })
})

/* What a run of a cursor of events gives beside the events: what it has read again, and who is gone. */
async function followed(walk: Walk, cursor: Cursor<'events'>) {
  const read: Record<string, number[]> = {}
  const gone: Gone[] = []
  for await (const step of walk.run([cursor])) {
    gone.push(...step.gone)
    if (step.feed === 'events') continue
    expect(step.isFollowUp).toBe(true)
    read[step.feed] = sorted([...(read[step.feed] ?? []), ...step.items.map(({ id }) => id)])
  }
  return { read, gone }
}

describe('what a list never tells', () => {
  test('after the events, the walk asks who is deleted, restored, untied and reassigned', async () => {
    const { walk, server } = await start({
      leads: [{ id: 1, _embedded: { contacts: [{ id: 5 }] } }, { id: 2 }],
      contacts: [{ id: 5 }],
      tasks: [
        { id: 40, entity_id: 1, complete_till: T },
        { id: 42, entity_id: 5, entity_type: 'contacts', complete_till: T },
      ],
      notes: [{ id: 60, entity_id: 1 }],
    })
    const world = server.world
    emit(world, 'lead_deleted', { type: 'leads', id: 2 }, T - 30)
    emit(world, 'lead_deleted', { type: 'leads', id: 1 }, T - 20)
    emit(world, 'lead_restored', { type: 'leads', id: 1 }, T - 10)
    emit(world, 'entity_responsible_changed', { type: 'tasks', id: 40 }, T - 4)
    emit(world, 'task_deleted', { type: 'tasks', id: 41 }, T - 3)
    emit(world, 'common_note_deleted', { type: 'leads', id: 1 }, T - 2, { after: [{ note: { id: 50 } }] })
    emit(world, 'entity_merged', { type: 'contacts', id: 5 }, T - 1)
    world.leads.get(2)!.is_deleted = true

    const { read, gone } = await followed(walk, walk.changes('events', { since: T - 100 }))
    /* The card restored and the one that has taken others in are read with what hangs on them. */
    expect(read).toEqual({ leads: [1], contacts: [5], tasks: [40, 40, 42], 'notes:leads': [60], 'notes:contacts': [] })
    expect(sorted(gone.map(({ id }) => id))).toEqual([2, 41, 50])
    expect(gone.find(({ id }) => id === 50)).toEqual({ feed: 'notes:leads', id: 50, at: T - 2 })
    expect(gone.find(({ id }) => id === 2)).toEqual({ feed: 'leads', id: 2, at: T })
  })

  test('reads a deal again after a product is tied to it or untied, which both sides tell their own way', async () => {
    const { walk, server, amo, clock } = await start({
      leads: [{ id: 1 }, { id: 2 }],
      catalogs: [{ id: 30, name: 'Goods' }],
      catalogElements: [{ id: 900, catalog_id: 30 }],
    })
    const tie = { catalog_elements: [{ id: 900, catalog_id: 30, quantity: 2 }] }
    await amo.leads.link(1, tie)
    clock.now += 5
    const first = await followed(walk, walk.changes('events', { since: T - 100, follow: ['leads'] }))
    expect(first).toEqual({ read: { leads: [1] }, gone: [] })
    /* The product's own event alone names the deal: the walk reads it too. */
    server.world.events = server.world.events.filter((event) => event.entity_type === 'catalog_element')
    await amo.leads.unlink(1, { catalog_elements: [{ id: 900, catalog_id: 30 }] })
    server.world.events = server.world.events.filter((event) => event.entity_type === 'catalog_element')
    clock.now += 5
    const second = await followed(walk, walk.changes('events', { since: T - 100, follow: ['leads'] }))
    expect(second).toEqual({ read: { leads: [1] }, gone: [] })
  })

  test('what an event asks is in the cursor that has passed it: a walk stopped there does it later', async () => {
    const { walk, server } = await start({ leads: [{ id: 1 }] })
    emit(server.world, 'entity_responsible_changed', { type: 'leads', id: 1 }, T - 5)
    emit(server.world, 'lead_deleted', { type: 'leads', id: 2 }, T - 4)
    const first = await walk.step(walk.changes('events', { since: T - 100 }))
    expect(first.done).toBe(false)
    const stored = JSON.parse(JSON.stringify(first.cursor)) as Cursor<'events'>
    const { read, gone } = await followed(walk, stored)
    expect(read).toEqual({ leads: [1] })
    expect(gone).toEqual([{ feed: 'leads', id: 2, at: T }])
  })

  test('follows only the copies that are kept, and none when told so', async () => {
    const { walk, server } = await start({ leads: [{ id: 1 }], contacts: [{ id: 5 }] })
    emit(server.world, 'entity_linked', { type: 'leads', id: 1 }, T - 5, {
      after: [{ link: { entity: { type: 'contact', id: 5 } } }],
    })
    const since = { since: T - 100 }
    expect((await followed(walk, walk.changes('events', { ...since, follow: ['contacts'] }))).read).toEqual({
      contacts: [5],
    })
    const before = server.requests.length
    expect((await followed(walk, walk.changes('events', { ...since, follow: false }))).read).toEqual({})
    expect(server.requests.slice(before).filter(({ path }) => path !== '/api/v4/events')).toEqual([])
  })

  test('asks many named ids 250 at a time, and before the events pass ends', async () => {
    const { walk, server } = await start({ tasks: range(1, 600).map((id) => ({ id, complete_till: T })) })
    for (const id of range(1, 600)) emit(server.world, 'entity_responsible_changed', { type: 'tasks', id }, T - id)
    const { read, gone } = await followed(walk, walk.changes('events', { since: T - 700 }))
    expect(unique(read.tasks!)).toEqual(range(1, 600))
    expect(gone).toEqual([])
    const named = server.requests.filter(({ path }) => path === '/api/v4/tasks')
    expect(named).toHaveLength(3)
    expect(server.requests.at(-1)!.path).toBe('/api/v4/tasks')
    /* The first two full questions are asked between the pages of the events, not after them all. */
    const events = server.requests.map(({ path }) => path === '/api/v4/events')
    expect(server.requests.findIndex(({ path }) => path === '/api/v4/tasks')).toBeLessThan(events.lastIndexOf(true))
  })
})

/* A COPY THAT FOLLOWS THE ACCOUNT, kept exactly as `docs/walk.md` says, while the account is changed under it. */
interface Row {
  updated_at: number
  /** Of a task or a note: its card. */
  card?: number
  name?: string | null
  responsible_user_id?: number
  text?: unknown
}
type Kept = 'leads' | 'contacts' | 'tasks' | 'notes:leads'
interface Copy {
  rows: Record<Kept, Map<number, Row>>
  links: Map<number, number[]>
  marks: Map<string, number>
  events: Set<string>
}
const KEPT: Kept[] = ['leads', 'contacts', 'tasks', 'notes:leads']

const emptyCopy = (): Copy => ({
  rows: { leads: new Map(), contacts: new Map(), tasks: new Map(), 'notes:leads': new Map() },
  links: new Map(),
  marks: new Map(),
  events: new Set(),
})

function rowOf(feed: Kept, item: object): Row {
  const get = (key: string): unknown => Reflect.get(item, key)
  const updated_at = Number(get('updated_at'))
  if (feed === 'leads' || feed === 'contacts') return { updated_at, name: String(get('name')) }
  const card = Number(get('entity_id'))
  if (feed === 'notes:leads') return { updated_at, card, text: Reflect.get(Object(get('params')), 'text') }
  return { updated_at, card, responsible_user_id: Number(get('responsible_user_id')), text: get('text') }
}

function write(copy: Copy, step: Steps<Feed>): void {
  if (step.feed === 'events') for (const event of step.items) copy.events.add(event.id)
  if (KEPT.includes(step.feed as Kept)) {
    const feed = step.feed as Kept
    for (const item of step.items) {
      const id = Number(Reflect.get(item, 'id'))
      const row = rowOf(feed, item)
      /* A page that was on its way does not bring back the gone, nor what hangs on a gone card; what was asked for after
         an event does. */
      const isOfGone = row.card !== undefined && copy.marks.has(`leads:${row.card}`)
      if (!step.isFollowUp && (isOfGone || (copy.marks.get(`${feed}:${id}`) ?? -1) >= row.updated_at)) continue
      if ((copy.rows[feed].get(id)?.updated_at ?? -1) > row.updated_at) continue
      copy.marks.delete(`${feed}:${id}`)
      copy.rows[feed].set(id, row)
      if (feed === 'leads') {
        const contacts = (Reflect.get(Reflect.get(item, '_embedded') as object, 'contacts') ?? []) as { id: number }[]
        copy.links.set(id, sorted(contacts.map((one) => one.id)))
      }
    }
  }
  for (const { feed, id, at } of step.gone) {
    const rows = copy.rows[feed as Kept]
    if ((rows.get(id)?.updated_at ?? 0) > at) continue
    rows.delete(id)
    copy.marks.set(`${feed}:${id}`, at)
    if (feed !== 'leads') continue
    copy.links.delete(id)
    /* A card takes what hangs on it. */
    for (const hung of [copy.rows.tasks, copy.rows['notes:leads']])
      for (const [other, row] of hung) if (row.card === id) hung.delete(other)
  }
}

/* A new load, then by ids what it has not given, and what is held marked although it has. */
async function reconcile(walk: Walk, copy: Copy, feed: Kept): Promise<void> {
  const loaded = new Set<number>()
  for await (const step of walk.run([walk.load(feed)])) {
    write(copy, step)
    for (const item of step.items) loaded.add(Reflect.get(item, 'id'))
  }
  const marked = [...loaded].filter((id) => copy.marks.has(`${feed}:${id}`))
  const suspects = [...[...copy.rows[feed].keys()].filter((id) => !loaded.has(id)), ...marked]
  for await (const { items, missing } of walk.byIds(feed, suspects)) {
    const gone = missing.map((id) => ({ feed, id: Number(id), at: copy.rows[feed].get(Number(id))!.updated_at }))
    write(copy, { feed, items, gone, isFollowUp: true } as unknown as Steps<Feed>)
  }
}

/** What the copy ought to hold: the living cards, what hangs on them, and their ties. */
function truth({ leads: allLeads, contacts, tasks, notes, links }: World) {
  const living = <T extends { id: number; is_deleted: boolean; updated_at: number; name: string }>(
    map: Map<number, T>,
  ) =>
    new Map<number, Row>(
      [...map.values()]
        .filter((card) => !card.is_deleted)
        .map((card) => [card.id, { updated_at: card.updated_at, name: card.name }]),
    )
  const alive = living(allLeads)
  const aliveContacts = living(contacts)
  const hung = <T extends { id: number; entity_id: number | null }>(map: Map<number, T>, feed: Kept) =>
    new Map<number, Row>([...map.values()].map((one) => [one.id, rowOf(feed, one)]))
  const rows: Copy['rows'] = {
    leads: alive,
    contacts: aliveContacts,
    tasks: hung(tasks, 'tasks'),
    'notes:leads': hung(notes, 'notes:leads'),
  }
  const ties = new Map(
    [...alive.keys()].map((id) => {
      const tied = links.filter((one) => one.entity_type === 'leads' && one.entity_id === id)
      const kept = tied.filter((one) => one.to_entity_type === 'contacts' && aliveContacts.has(one.to_entity_id))
      return [id, sorted(kept.map((one) => one.to_entity_id))]
    }),
  )
  return { rows, ties }
}

/** The account at work: everything that happens to amo while nobody looks. */
function busy({ server, clock }: Bench, random: () => number) {
  const world = server.world
  let next = 100_000
  const bin = new Map<number, { tasks: Task[]; notes: Note[] }>()
  const pick = <T>(items: T[]): T | undefined => items[Math.floor(random() * items.length)]
  const living = () => [...world.leads.values()].filter((lead) => !lead.is_deleted)
  const lead = (incoming = false) => {
    next += 1
    const card = { ...(blank(world, 'leads', next, clock.now) as Lead), name: `Deal ${next}` }
    if (incoming) {
      Object.assign(card, { status_id: 101, responsible_user_id: 0 })
      addUnsorted(
        world,
        { pipeline_id: 100, _embedded: { leads: [{ id: next }], contacts: [], companies: [] } },
        clock.now,
      )
    }
    world.leads.set(next, card)
    emit(world, 'lead_added', { type: 'leads', id: next }, clock.now)
  }
  const task = () => {
    const owner = pick(living())
    if (!owner) return
    next += 1
    world.tasks.set(next, {
      id: next,
      created_by: 0,
      updated_by: 0,
      created_at: clock.now,
      updated_at: clock.now,
      responsible_user_id: 1,
      group_id: 0,
      entity_id: owner.id,
      entity_type: 'leads',
      duration: 0,
      is_completed: false,
      task_type_id: 1,
      text: `Task ${next}`,
      result: [],
      complete_till: clock.now + 3600,
      account_id: 1,
    })
    emit(world, 'task_added', { type: 'tasks', id: next }, clock.now)
  }
  const note = () => {
    const owner = pick(living())
    if (!owner) return
    next += 1
    const note_type = random() < 0.3 ? 'call_in' : 'common'
    world.notes.set(next, {
      id: next,
      entity_type: 'leads',
      entity_id: owner.id,
      created_by: 0,
      updated_by: 0,
      created_at: clock.now,
      updated_at: clock.now,
      responsible_user_id: 1,
      group_id: 0,
      note_type,
      params: { text: `Note ${next}` },
      account_id: 1,
    })
    emit(world, `${note_type}_note_added`, { type: 'leads', id: owner.id }, clock.now, {
      after: [{ note: { id: next } }],
    })
  }
  const link = (type: 'entity_linked' | 'entity_unlinked', leadId: number, contact: number) => {
    emit(world, type, { type: 'leads', id: leadId }, clock.now, {
      after: [{ link: { entity: { type: 'contact', id: contact } } }],
    })
    emit(world, type, { type: 'contacts', id: contact }, clock.now, {
      after: [{ link: { entity: { type: 'lead', id: leadId } } }],
    })
  }
  /* amo tells of the deletion of a common note alone. */
  const dropped = (one: Note) => {
    world.notes.delete(one.id)
    if (one.note_type !== 'common') return
    emit(world, 'common_note_deleted', { type: 'leads', id: one.entity_id }, clock.now, {
      after: [{ note: { id: one.id } }],
    })
  }
  const lost = (one: Task) => {
    world.tasks.delete(one.id)
    emit(world, 'task_deleted', { type: 'tasks', id: one.id }, clock.now)
  }
  const hanging = (id: number) => ({
    tasks: [...world.tasks.values()].filter((one) => one.entity_id === id),
    notes: [...world.notes.values()].filter((one) => one.entity_id === id),
  })
  const changes: (() => void)[] = [
    () => lead(),
    () => lead(),
    () => lead(true),
    () => task(),
    () => task(),
    () => note(),
    () => note(),
    () => {
      const card = pick(living())
      if (card) Object.assign(card, { updated_at: clock.now, name: `${card.name}!` })
    },
    /* Written late: amo shows it now with the time of a while ago. */
    () => {
      const card = pick(living())
      if (card) Object.assign(card, { updated_at: Math.max(card.updated_at, clock.now - 9), name: `${card.name}?` })
    },
    /* A change of many in one second. */
    () => {
      for (const card of living().slice(0, 25)) Object.assign(card, { updated_at: clock.now, name: `${card.name}+` })
    },
    () => {
      const card = pick(living())
      if (!card) return
      Object.assign(card, { is_deleted: true, updated_at: clock.now })
      const kept = hanging(card.id)
      bin.set(card.id, kept)
      emit(world, 'lead_deleted', { type: 'leads', id: card.id }, clock.now)
      for (const one of kept.tasks) lost(one)
      for (const one of kept.notes) dropped(one)
    },
    () => {
      const [id, kept] = pick([...bin]) ?? []
      const card = id === undefined ? undefined : world.leads.get(id)
      if (!card || !kept) return
      bin.delete(card.id)
      Object.assign(card, { is_deleted: false, updated_at: clock.now })
      /* The tasks come back as they were, a completed one with its old time; the notes with a new one. */
      for (const one of kept.tasks)
        world.tasks.set(one.id, { ...one, ...(one.is_completed ? {} : { updated_at: clock.now }) })
      for (const one of kept.notes) world.notes.set(one.id, { ...one, updated_at: clock.now })
      emit(world, 'lead_restored', { type: 'leads', id: card.id }, clock.now)
    },
    /* A merge: the taken card's notes are copied to the survivor under new ids with their old times, its tasks are made
       anew. */
    () => {
      const taken = pick(living())
      const survivor = pick(living().filter((one) => one !== taken))
      if (!taken || !survivor) return
      const kept = hanging(taken.id)
      for (const one of kept.notes) {
        dropped(one)
        next += 1
        world.notes.set(next, { ...one, id: next, entity_id: survivor.id })
      }
      for (const one of kept.tasks) {
        lost(one)
        next += 1
        /* A completed one keeps its old time: no list by the time of change names it. */
        const updated_at = one.is_completed ? one.updated_at : clock.now
        world.tasks.set(next, { ...one, id: next, entity_id: survivor.id, updated_at })
        emit(world, 'task_added', { type: 'tasks', id: next }, clock.now)
      }
      for (const tie of world.links.filter((one) => one.entity_type === 'leads' && one.entity_id === taken.id)) {
        world.links = world.links.filter((one) => one !== tie)
        link('entity_unlinked', taken.id, tie.to_entity_id)
        if (world.links.some((one) => one.entity_id === survivor.id && one.to_entity_id === tie.to_entity_id)) continue
        world.links.push({ ...tie, entity_id: survivor.id })
        link('entity_linked', survivor.id, tie.to_entity_id)
      }
      Object.assign(taken, { is_deleted: true, updated_at: clock.now })
      survivor.updated_at = clock.now
      emit(world, 'lead_deleted', { type: 'leads', id: taken.id }, clock.now)
      emit(world, 'entity_merged', { type: 'leads', id: survivor.id }, clock.now)
    },
    () => {
      const one = pick([...world.tasks.values()])
      if (one) Object.assign(one, { updated_at: clock.now, is_completed: true, text: `${one.text}.` })
      if (one) emit(world, 'task_completed', { type: 'tasks', id: one.id }, clock.now)
    },
    () => {
      const one = pick([...world.tasks.values()])
      if (one) lost(one)
    },
    /* Many tasks given to another at once: their `updated_at` stays. */
    () => {
      for (const one of [...world.tasks.values()].slice(0, 30)) {
        one.responsible_user_id = one.responsible_user_id === 1 ? 2 : 1
        emit(world, 'entity_responsible_changed', { type: 'tasks', id: one.id }, clock.now)
      }
    },
    () => {
      const one = pick([...world.notes.values()])
      if (one) Object.assign(one, { updated_at: clock.now, params: { text: `${String(one.params.text)}~` } })
    },
    () => {
      const one = pick([...world.notes.values()].filter((each) => each.note_type === 'common'))
      if (one) dropped(one)
    },
    /* A tie that moves no `updated_at`. */
    () => {
      const card = pick(living())
      const contact = pick([...world.contacts.values()].filter((one) => !one.is_deleted))
      if (!card || !contact) return
      const there = world.links.find((one) => one.entity_id === card.id && one.to_entity_id === contact.id)
      if (there) world.links = world.links.filter((one) => one !== there)
      else
        world.links.push({
          entity_type: 'leads',
          entity_id: card.id,
          to_entity_type: 'contacts',
          to_entity_id: contact.id,
          metadata: null,
        })
      link(there ? 'entity_unlinked' : 'entity_linked', card.id, contact.id)
    },
    () => {
      const contact = pick([...world.contacts.values()].filter((one) => !one.is_deleted))
      if (contact) Object.assign(contact, { updated_at: clock.now, name: `${contact.name}!` })
    },
    /* A call of an hour ago that amo adds now: its event carries the time of the call. */
    () => {
      const card = pick(living())
      if (card) emit(world, 'incoming_call', { type: 'leads', id: card.id }, clock.now - 3600)
    },
    /* An import: the list grows ahead of whoever reads it. */
    () => {
      if (random() < 0.15) for (let count = 0; count < 40; count += 1) lead()
    },
    /* A bulk change: every deal within two seconds, far more than a window should hold. */
    () => {
      if (random() > 0.3) return
      for (const card of living()) {
        const updated_at = Math.max(card.updated_at, clock.now - (card.id % 2))
        Object.assign(card, { updated_at, name: `${card.name}%` })
      }
    },
  ]
  return () => {
    clock.now += Math.floor(random() * 3)
    pick(changes)?.()
  }
}

function seeded(seed: number): () => number {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296
  }
}

const FEEDS = ['leads', 'contacts', 'tasks', 'notes:leads', 'events'] as const
/* Seconds the machine's clock is off amo's. */
const SKEWS = [0, 3600, -3600, 86_400]

describe('a copy that loads and follows while the account changes', () => {
  /* The first eleven, and those that have caught a fault of the walk. While a pass runs the account changes, grows and is
     changed in bulk; calls arrive dated an hour back; lists come short, questions go unanswered or are refused once, a
     range with many rows does not answer by id, the account closes; half of the passes are killed at any step; the
     machine's clock is wrong, and jumps, and hours pass between the passes. */
  test.each([...range(1, 12), 323, 534, 1263])(
    'equals the account after the last pass (seed %d)',
    async (seed) => {
      const random = seeded(seed)
      let skew = SKEWS[seed % SKEWS.length]!
      const bench = await start(
        {
          users: [
            { id: 1, name: 'A', rights: { is_admin: true } },
            { id: 2, name: 'B' },
          ],
          leads: leads(50, (index) => ({ updated_at: T - 7200 + index * 100, name: `Deal ${index}` })),
          contacts: range(1, 12).map((id) => ({ id, updated_at: T - 8000 + id, name: `C ${id}` })),
        },
        { pageSize: [5, 7, 12, 30][seed % 4]!, windowItems: 21, with: { leads: ['contacts'] } },
      )
      const { amo, clock, server } = bench
      const options: WalkOptions = { now: () => clock.now + skew, pageSize: [5, 7, 12, 30][seed % 4]!, windowItems: 21 }
      const walk = createWalk(amo, { ...options, with: { leads: ['contacts'] } })
      const change = busy(bench, random)
      const cursors = new Map<string, Cursor>()
      for (const feed of FEEDS) {
        const load = walk.load(feed)
        cursors.set(`load ${feed}`, load)
        const copies = feed === 'events' ? { follow: ['leads', 'contacts', 'tasks', 'notes:leads'] as const } : {}
        cursors.set(`changes ${feed}`, walk.changes(feed, { since: load.since, overlap: 30, ...copies }))
      }
      const copy = emptyCopy()
      const letGo = new Set<Kept>()
      async function pass(names: string[], isBusy: boolean) {
        const traps = isBusy ? [server.trap('short_page', { times: 1 + Math.floor(random() * 3) })] : []
        if (isBusy && random() < 0.3) traps.push(server.trap('heavy_range', { rows: 30, byId: true, status: 504 }))
        /* Half of the busy passes are killed, at any step. */
        let left = isBusy && random() < 0.5 ? 1 + Math.floor(random() * 80) : Number.POSITIVE_INFINITY
        /* One passing 403 to a pass: two in a row are met by the question after the account too, and it is closed. */
        let isRefused = false
        /* The account changes with every step of the walk: without an end the two would drive each other up. */
        let changes = 200
        try {
          for await (const step of walk.run(names.map((name) => cursors.get(name)!))) {
            write(copy, step)
            for (const { feed } of step.letGo) letGo.add(feed as Kept)
            /* Stored through a text, as a project would store it. */
            cursors.set(names[step.index]!, JSON.parse(JSON.stringify(step.cursor)) as Cursor)
            if (!isBusy) continue
            for (let times = Math.floor(random() * 4); times > 0 && changes > 0; times -= 1) {
              change()
              changes -= 1
            }
            /* Any next question may go unanswered, or find the account closed, which ends the run. */
            if (random() < 0.05) traps.push(server.trap('unavailable', { times: 1 }))
            if (!isRefused && random() < 0.01) {
              isRefused = true
              traps.push(server.trap('invalid_scope', { times: 1 }))
            }
            if (random() < 0.005) traps.push(server.trap('not_paid', { times: 1 }))
            /* Killed here: nothing but what is stored stays. */
            left -= 1
            if (left === 0) break
          }
        } catch (error) {
          expect(error).toMatchObject({ kind: 'not_paid' })
        } finally {
          for (const remove of traps) remove()
        }
      }
      const all = () => [...cursors.keys()]
      const following = () => FEEDS.map((feed) => `changes ${feed}`)
      await pass(all(), true)
      for (let round = 0; round < 4; round += 1) {
        if (random() < 0.3) skew = SKEWS[Math.floor(random() * SKEWS.length)]!
        if (random() < 0.5) clock.now += 3600
        await pass(following(), true)
      }
      await pass(all(), false)
      /* The last pass comes when the reading of the late types is due again. */
      clock.now += 3605
      await pass(following(), false)
      /* A refusal lets go what an event had asked: it is reconciled as docs/walk.md says. */
      for (const feed of letGo) await reconcile(walk, copy, feed)

      const { rows, ties } = truth(server.world)
      expect(server.world.events.filter(({ id }) => !copy.events.has(id)).map(({ type }) => type)).toEqual([])
      for (const feed of KEPT) expect(copy.rows[feed]).toEqual(rows[feed])
      for (const id of rows.leads.keys()) expect(copy.links.get(id) ?? []).toEqual(ties.get(id)!)
    },
    20_000,
  )
})
