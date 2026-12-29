import { afterEach, describe, expect, test } from 'bun:test'
import { setImmediate } from 'node:timers/promises'

import { type Amo, type AmoError, type AmoOptions, createBudget } from '../src/index.ts'
import { type AmoServer, startAmo, type StartOptions, type TrapName, type TrapOptions } from '../src/test/index.ts'
import type { Lead, Note, Task, World } from '../src/test/types.ts'
import { addUnsorted, blank, emit } from '../src/test/world.ts'
import {
  type Cursor,
  createWalk,
  type Feed,
  type Gone,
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

  test('reads anew, in narrower windows, a window that turns out to hold far too many', async () => {
    const { walk, server } = await start({ leads: leads(600) }, { pageSize: 10, windowItems: 5 })
    expect(unique(await given(walk, [walk.load('leads')]))).toEqual(range(1000, 600))
    const reached = server.requests.map(({ query }) => {
      const asked = new URLSearchParams(query)
      return Number(asked.get('page') ?? 1) * Number(asked.get('limit') ?? 0)
    })
    /* No page deeper than a few windows' worth. */
    expect(Math.max(...reached)).toBeLessThan(150)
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
    let readings = 0
    const lossy: AmoOptions['fetch'] = async (url, init) => {
      const answer = await server.fetch(url, init)
      if (new URL(url).searchParams.get('page') === '1') readings += 1
      if (readings > 1 || answer.status !== 200) return answer
      const body = (await answer.json()) as { _embedded: { unsorted: { uid: string }[] } }
      body._embedded.unsorted = body._embedded.unsorted.filter(({ uid }) => uid !== lost)
      return Response.json(body)
    }
    const walk = createWalk(clientOf({ fetch: lossy }), { now: () => T, pageSize: 5 })
    const uids = await given(walk, [walk.load('unsorted')])
    expect(new Set(uids).size).toBe(14)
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
    const cursor = walk.changes('events', { since: T - 29, overlap: 0, follow: false })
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
  })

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

  test('a second that cannot be split is asked no more than three times', async () => {
    const { walk, server } = await start({ events: [{ id: 'a', type: 'lead_added', entity_id: 1, created_at: T - 5 }] })
    server.trap('unavailable', { on: 'GET /api/v4/events' })
    const cursor = walk.load('events', { from: T - 5, to: T - 5 })
    await failureOf(walk, [cursor])
    expect(server.requests).toHaveLength(3)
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
    server.trap('bad_element', { on: 'GET /api/v4/leads', times: 1 })
    const rejected: unknown[] = []
    const ids: number[] = []
    for await (const step of walk.run([walk.load('leads')])) {
      ids.push(...step.items.map(({ id }) => id))
      rejected.push(...step.rejected.map(({ id }) => id))
    }
    expect(rejected).toHaveLength(1)
    expect(unique(ids)).toHaveLength(11)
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
      return Response.json(body)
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
    if (name === undefined) return body === undefined ? answer : Response.json(body)
    const links = body!._links ?? {}
    const list = change(body!._embedded![name]!, asked, links)
    if (list === undefined) return new Response(null, { status: 204 })
    return Response.json({ ...body, _links: links, _embedded: { [name]: list } })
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
      if (cursor.window?.back && !isArmed) {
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
  /* Two thousand deals changed within a few minutes, somewhere in the month a window takes. */
  test.each([
    ['in the middle', T - 86_400 * 5, 500],
    ['at the far end', T - 86_400 * 30 + 5, 500],
    ['of a few seconds', T - 86_400 * 5, 5],
  ])('cut a bulk change %s where it lies, not in equal parts of the range', async (_, moment, seconds) => {
    const seed = { leads: range(1000, 2000).map((id) => ({ id, updated_at: moment + ((id * 7919) % seconds) })) }
    const { walk, server } = await start(seed, { pageSize: 10, windowItems: 40 })
    const ids = await given(walk, [walk.load('leads', { from: T - 86_400 * 30 })])
    expect(unique(ids)).toEqual(range(1000, 2000))
    /* 200 pages would hold them, a window too deep is told after 80 of them and each window of this size ends on a page
       of its own. Cut in equal parts the same takes thousands. */
    expect(server.requests.length).toBeLessThan(1100)
  })

  test('read the empty part of a split without taking the data for thin', async () => {
    const notes = range(1, 2000).map((id) => ({ id, entity_id: 1, updated_at: T - 86_400 * 6 + (id % 2) }))
    const { walk, server } = await start({ leads: [{ id: 1 }], notes }, { pageSize: 10, windowItems: 40 })
    const ids = await given(walk, [walk.load('notes:leads', { from: T - 86_400 * 7 })])
    expect(unique(ids)).toEqual(range(1, 2000))
    /* 200 pages hold them; a part that is empty must not widen the windows again. */
    expect(server.requests.length).toBeLessThan(530)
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
    const { read } = await followed(walk, walk.changes('events', { since: T - 100 }))
    expect(read).toEqual({ leads: [1] })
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
    expect(server.requests.length - before).toBe(1)
  })

  test('asks many named ids 250 at a time, and before the events pass ends', async () => {
    const { walk, server } = await start({ tasks: range(1, 600).map((id) => ({ id, complete_till: T })) })
    for (const id of range(1, 600)) emit(server.world, 'entity_responsible_changed', { type: 'tasks', id }, T - id)
    const { read, gone } = await followed(walk, walk.changes('events', { since: T - 700 }))
    expect(unique(read.tasks!)).toEqual(range(1, 600))
    expect(gone).toEqual([])
    const asked = server.requests.filter(({ path }) => path === '/api/v4/tasks')
    expect(asked).toHaveLength(3)
    expect(server.requests.at(-1)!.path).toBe('/api/v4/tasks')
    expect(server.requests.findIndex(({ path }) => path === '/api/v4/tasks')).toBeLessThan(2)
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
}
const KEPT: Kept[] = ['leads', 'contacts', 'tasks', 'notes:leads']

const emptyCopy = (): Copy => ({
  rows: { leads: new Map(), contacts: new Map(), tasks: new Map(), 'notes:leads': new Map() },
  links: new Map(),
  marks: new Map(),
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
  if (KEPT.includes(step.feed as Kept)) {
    const feed = step.feed as Kept
    for (const item of step.items) {
      const id = Number(Reflect.get(item, 'id'))
      const row = rowOf(feed, item)
      /* A page that was on its way does not bring back the gone, nor what hangs on a gone card; what was asked for after
         an event does. */
      const isOfGone = row.card !== undefined && copy.marks.has(`leads:${row.card}`)
      if (!step.isFollowUp && (isOfGone || (copy.marks.get(`${feed}:${id}`) ?? -1) >= row.updated_at)) continue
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
      if (card) Object.assign(card, { updated_at: clock.now - 9, name: `${card.name}?` })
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
        world.tasks.set(next, { ...one, id: next, entity_id: survivor.id, updated_at: clock.now })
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
  /* The first ten, and those that have caught a fault of the walk. Each pass may be killed at any step, lists come short,
     questions go unanswered, a feed is refused, and the machine's clock is wrong. */
  test.each([...range(1, 12), 323, 534, 1263])('equals the account after the last pass (seed %d)', async (seed) => {
    const random = seeded(seed)
    const skew = SKEWS[seed % SKEWS.length]!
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
      const follow = feed === 'events' ? { follow: ['leads', 'contacts', 'tasks', 'notes:leads'] as const } : {}
      cursors.set(`changes ${feed}`, walk.changes(feed, { since: load.since, overlap: 30, ...follow }))
    }
    const copy = emptyCopy()
    async function pass(names: string[], isBusy: boolean) {
      const traps = isBusy ? [server.trap('short_page', { times: 1 + Math.floor(random() * 3) })] : []
      /* Half of the busy passes are killed, at any step. */
      let left = isBusy && random() < 0.5 ? 1 + Math.floor(random() * 80) : Number.POSITIVE_INFINITY
      try {
        for await (const step of walk.run(names.map((name) => cursors.get(name)!))) {
          write(copy, step)
          /* Stored through a text, as a project would store it. */
          cursors.set(names[step.index]!, JSON.parse(JSON.stringify(step.cursor)) as Cursor)
          if (!isBusy) continue
          for (let times = Math.floor(random() * 4); times > 0; times -= 1) change()
          /* Any next question may go unanswered, or find the account closed, which ends the run. */
          if (random() < 0.05) traps.push(server.trap('unavailable', { times: 1 }))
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
    for (let round = 0; round < 4; round += 1) await pass(following(), true)
    await pass(all(), false)
    clock.now += 5
    await pass(following(), false)

    const { rows, ties } = truth(server.world)
    for (const feed of KEPT) expect(copy.rows[feed]).toEqual(rows[feed])
    for (const id of rows.leads.keys()) expect(copy.links.get(id) ?? []).toEqual(ties.get(id)!)
  })
})
