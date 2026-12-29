import { afterEach, describe, expect, test } from 'bun:test'

import type { Amo, AmoOptions } from '../src/index.ts'
import { type AmoServer, startAmo, type StartOptions, type TrapName, type TrapOptions } from '../src/test/index.ts'
import type { Lead, Note, Task, World } from '../src/test/types.ts'
import { addUnsorted, blank, emit } from '../src/test/world.ts'
import {
  type Cursor,
  createWalk,
  type Feed,
  followUps,
  type Steps,
  type Walk,
  type WalkOptions,
} from '../src/walk/index.ts'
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
    const { walk, server } = await start({ leads: leads(600) }, { pageSize: 10, windowItems: 20 })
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
      { pageSize: 3 },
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
    /* No deep page of the whole list: only of the second that does not fit. */
    const deep = server.requests.filter(({ query }) => Number(new URLSearchParams(query).get('page')) > 1)
    expect(
      deep.every(({ query }) => new URLSearchParams(query).get('filter[created_at][from]') === String(T - 100)),
    ).toBeTrue()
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
          at('c', 'lead_deleted', T - 30),
          at('d', 'lead_restored', T - 30),
        ],
      },
      { pageSize: 3 },
    )
    /* A page ends inside that second: a deletion told without the restore that followed it would remove a live card. */
    expect(await given(walk, [walk.changes('events', { since: T - 29, overlap: 0 })])).toEqual(['a', 'b'])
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
    const error = await refusalOf(
      (async () => {
        for await (const _ of impatient.run([impatient.load('leads')])) steps += 1
      })(),
    )
    expect(error.kind).toBe('unavailable')
    expect(steps).toBeLessThan(10)
    expect(server.requests.length).toBeLessThan(10)
  })

  test('a second that cannot be split is asked no more than three times', async () => {
    const { walk, server } = await start({ events: [{ id: 'a', type: 'lead_added', entity_id: 1, created_at: T - 5 }] })
    server.trap('unavailable', { on: 'GET /api/v4/events' })
    const cursor = walk.load('events', { from: T - 5, to: T - 5 })
    await refusalOf(given(walk, [cursor]))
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
    const error = await refusalOf(given(walk, [walk.load('leads', { from: T - 86_400 * 100 })]))
    expect(error.faults).toMatchObject([{ code }])
    expect(server.requests.length).toBeLessThan(60)
  })

  test('a type of note that amo does not know fails the walk instead of giving every note', async () => {
    const { walk } = await start({
      leads: [{ id: 1000 }],
      notes: range(1, 6).map((id) => ({ id, entity_id: 1000, updated_at: T - 100 + id })),
    })
    const error = await refusalOf(given(walk, [walk.load('notes:leads', { types: ['nonsense'] })]))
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
    const error = await refusalOf(given(walk, [walk.load('leads')]))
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
    const error = await refusalOf(given(walk, [walk.load('leads')]))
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

  test('a feed that the account has not leaves the others going and is thrown at the end', async () => {
    const { walk, server } = await start({ leads: leads(8) }, { pageSize: 3 })
    server.trap('switched_off', { on: 'GET /api/v4/customers', text: 'Customers disabled', status: 422 })
    const ids: number[] = []
    const error = await refusalOf(
      (async () => {
        for await (const step of walk.run([walk.load('customers'), walk.load('leads')])) {
          ids.push(...step.items.map(({ id }) => id))
        }
      })(),
    )
    expect(error.kind).toBe('switched_off')
    expect(unique(ids)).toEqual(range(1000, 8))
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
    expect(torn.faults).toMatchObject([{ path: 'width' }])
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
    const found = await walk.byIds('leads', [...range(1000, 600), 999_999])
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
    const found = await walk.byIds('leads', range(1000, 10))
    expect(found.missing).toEqual([])
    expect(found.items).toHaveLength(10)
  })

  test('a server that ignores the ids is a failure, not a list of the deleted', async () => {
    const { walk, server } = await start({ leads: leads(600) })
    server.trap('filters_ignored', { on: 'GET /api/v4/leads' })
    const error = await refusalOf(walk.byIds('leads', [1599, 5]))
    expect(error.faults).toMatchObject([{ code: 'filter_ignored' }])
  })

  test('takes notes, tasks and events too, and refuses an id that is none', async () => {
    const { walk } = await start({
      tasks: [{ id: 40, complete_till: T }],
      notes: [{ id: 50, entity_id: 1000 }],
      leads: [{ id: 1000 }],
      events: [{ id: 'e1', type: 'lead_added', entity_id: 1000, created_at: T }],
    })
    expect((await walk.byIds('tasks', [40, 41])).missing).toEqual([41])
    expect((await walk.byIds('notes:leads', [50, 51])).missing).toEqual([51])
    expect((await walk.byIds('events', ['e1', 'e2'])).missing).toEqual(['e2'])
    expect((await refusalOf(walk.byIds('leads', [0]))).kind).toBe('invalid')
  })
})

describe('what a list never tells', () => {
  test('the events tell who is deleted, restored, linked and reassigned', async () => {
    const { walk, server, amo } = await start({
      leads: [{ id: 1, _embedded: { contacts: [{ id: 5 }] } }, { id: 2 }],
      contacts: [{ id: 5 }],
      tasks: [{ id: 40, entity_id: 1, complete_till: T }],
    })
    const world = server.world
    emit(world, 'lead_deleted', { type: 'leads', id: 2 }, T - 30)
    emit(world, 'lead_deleted', { type: 'leads', id: 1 }, T - 20)
    emit(world, 'lead_restored', { type: 'leads', id: 1 }, T - 10)
    emit(world, 'entity_unlinked', { type: 'contacts', id: 5 }, T - 5, {
      before: [{ link: { entity: { type: 'lead', id: 1 } } }],
    })
    emit(world, 'entity_responsible_changed', { type: 'tasks', id: 40 }, T - 4)
    emit(world, 'task_deleted', { type: 'tasks', id: 41 }, T - 3)
    emit(world, 'common_note_deleted', { type: 'leads', id: 1 }, T - 2, { before: [{ note: { id: 50 } }] })
    emit(world, 'entity_merged', { type: 'contacts', id: 5 }, T - 1)
    const events = []
    for await (const step of walk.run([walk.load('events')])) events.push(...step.items)
    const noticed = followUps(events)
    expect(noticed.deleted.leads).toEqual([{ id: 2, at: T - 30 }])
    expect(noticed.restored.leads).toEqual([1])
    expect(noticed.linked).toEqual({ leads: [1], contacts: [5], companies: [], customers: [] })
    expect(noticed.tasks).toEqual([40])
    expect(noticed.deleted.tasks).toEqual([{ id: 41, at: T - 3 }])
    expect(noticed.deleted.notes).toEqual([{ entity: 'leads', card: 1, id: 50, at: T - 2 }])
    expect(noticed.merged.contacts).toEqual([5])
    expect((await amo.leads.linksOf(noticed.linked.leads)).get(1)).toMatchObject([{ to_entity_id: 5 }])
  })
})

/* A COPY THAT FOLLOWS THE ACCOUNT, as a project would keep one, while the account is changed under it. */
interface Copy {
  cards: Record<'leads' | 'contacts', Map<number, { updated_at: number; name: string | null }>>
  tasks: Map<number, { updated_at: number; responsible_user_id: number; text: string | null }>
  notes: Map<number, { updated_at: number; text: unknown }>
  links: Map<number, number[]>
  events: Parameters<typeof followUps>[0][number][]
}

const emptyCopy = (): Copy => ({
  cards: { leads: new Map(), contacts: new Map() },
  tasks: new Map(),
  notes: new Map(),
  links: new Map(),
  events: [],
})

function write(copy: Copy, step: Steps<'leads' | 'contacts' | 'tasks' | 'notes:leads' | 'events'>): void {
  if (step.feed === 'events') {
    copy.events.push(...step.items)
  } else if (step.feed === 'tasks') {
    for (const { id, updated_at, responsible_user_id, text } of step.items)
      copy.tasks.set(id, { updated_at, responsible_user_id, text })
  } else if (step.feed === 'notes:leads') {
    for (const { id, updated_at, params } of step.items) copy.notes.set(id, { updated_at, text: params?.text })
  } else {
    for (const item of step.items) {
      copy.cards[step.feed].set(item.id, { updated_at: item.updated_at, name: item.name })
      const contacts = (Reflect.get(item._embedded, 'contacts') ?? []) as { id: number }[]
      if (step.feed === 'leads') copy.links.set(item.id, sorted(contacts.map((one) => one.id)))
    }
  }
}

/** What the events of the pass have told, applied as `docs/walk.md` says. */
async function settle(copy: Copy, { walk, amo }: Bench): Promise<void> {
  const noticed = followUps(copy.events.splice(0))
  const drop = <V extends { updated_at: number }>(map: Map<number, V>, gone: { id: number; at: number }[]) => {
    for (const { id, at } of gone) if ((map.get(id)?.updated_at ?? 0) <= at) map.delete(id)
  }
  drop(copy.cards.leads, noticed.deleted.leads)
  drop(copy.cards.contacts, noticed.deleted.contacts)
  drop(copy.tasks, noticed.deleted.tasks)
  drop(copy.notes, noticed.deleted.notes)
  for (const id of noticed.restored.leads) {
    for await (const { items } of amo.tasks.pages({ entity_type: 'leads', entity_id: [id] }))
      for (const { id: task, updated_at, responsible_user_id, text } of items)
        copy.tasks.set(task, { updated_at, responsible_user_id, text })
  }
  if (noticed.tasks.length > 0) {
    const { items, missing } = await walk.byIds('tasks', noticed.tasks)
    for (const { id, updated_at, responsible_user_id, text } of items)
      copy.tasks.set(id, { updated_at, responsible_user_id, text })
    for (const id of missing) copy.tasks.delete(Number(id))
  }
  if (noticed.linked.leads.length > 0) {
    for (const [id, links] of await amo.leads.linksOf(noticed.linked.leads)) {
      const contacts = links.filter((one) => one.to_entity_type === 'contacts')
      copy.links.set(id, sorted(contacts.map((one) => one.to_entity_id)))
    }
  }
}

/** What the copy ought to hold: the living cards, what hangs on them, and their ties. */
function truth({ leads: allLeads, contacts, tasks, notes, links }: World): Omit<Copy, 'events'> {
  const living = <T extends { id: number; is_deleted: boolean; updated_at: number; name: string }>(
    map: Map<number, T>,
  ) =>
    new Map(
      [...map.values()]
        .filter((card) => !card.is_deleted)
        .map((card) => [card.id, { updated_at: card.updated_at, name: card.name }]),
    )
  const alive = living(allLeads)
  const aliveContacts = living(contacts)
  return {
    cards: { leads: alive, contacts: aliveContacts },
    tasks: new Map(
      [...tasks.values()].map(({ id, updated_at, responsible_user_id, text }) => [
        id,
        { updated_at, responsible_user_id, text },
      ]),
    ),
    notes: new Map([...notes.values()].map(({ id, updated_at, params }) => [id, { updated_at, text: params.text }])),
    links: new Map(
      [...alive.keys()].map((id) => {
        const tied = links.filter((one) => one.entity_type === 'leads' && one.entity_id === id)
        const kept = tied.filter((one) => one.to_entity_type === 'contacts' && aliveContacts.has(one.to_entity_id))
        return [id, sorted(kept.map((one) => one.to_entity_id))]
      }),
    ),
  }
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
      note_type: 'common',
      params: { text: `Note ${next}` },
      account_id: 1,
    })
    emit(world, 'common_note_added', { type: 'leads', id: owner.id }, clock.now, { after: [{ note: { id: next } }] })
  }
  const link = (type: 'entity_linked' | 'entity_unlinked', leadId: number, contact: number) => {
    emit(world, type, { type: 'leads', id: leadId }, clock.now, {
      after: [{ link: { entity: { type: 'contact', id: contact } } }],
    })
    emit(world, type, { type: 'contacts', id: contact }, clock.now, {
      after: [{ link: { entity: { type: 'lead', id: leadId } } }],
    })
  }
  const changes: (() => void)[] = [
    () => lead(),
    () => lead(),
    () => lead(true),
    () => task(),
    () => task(),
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
      const kept = {
        tasks: [...world.tasks.values()].filter((one) => one.entity_id === card.id),
        notes: [...world.notes.values()].filter((one) => one.entity_id === card.id),
      }
      bin.set(card.id, kept)
      emit(world, 'lead_deleted', { type: 'leads', id: card.id }, clock.now)
      for (const one of kept.tasks) {
        world.tasks.delete(one.id)
        emit(world, 'task_deleted', { type: 'tasks', id: one.id }, clock.now)
      }
      for (const one of kept.notes) {
        world.notes.delete(one.id)
        emit(world, 'common_note_deleted', { type: 'leads', id: card.id }, clock.now, {
          before: [{ note: { id: one.id } }],
        })
      }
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
    () => {
      const one = pick([...world.tasks.values()])
      if (one) Object.assign(one, { updated_at: clock.now, is_completed: true, text: `${one.text}.` })
      if (one) emit(world, 'task_completed', { type: 'tasks', id: one.id }, clock.now)
    },
    () => {
      const one = pick([...world.tasks.values()])
      if (!one) return
      world.tasks.delete(one.id)
      emit(world, 'task_deleted', { type: 'tasks', id: one.id }, clock.now)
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
      const one = pick([...world.notes.values()])
      if (!one) return
      world.notes.delete(one.id)
      emit(world, 'common_note_deleted', { type: 'leads', id: one.entity_id }, clock.now, {
        before: [{ note: { id: one.id } }],
      })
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

describe('a copy that loads and follows while the account changes', () => {
  /* The first ten, and those that have caught a fault of the walk. */
  test.each([...range(1, 10), 323, 534, 1263])('equals the account after the last pass (seed %d)', async (seed) => {
    const random = seeded(seed)
    const bench = await start(
      {
        users: [
          { id: 1, name: 'A', rights: { is_admin: true } },
          { id: 2, name: 'B' },
        ],
        leads: leads(50, (index) => ({ updated_at: T - 7200 + index * 100, name: `Deal ${index}` })),
        contacts: range(1, 12).map((id) => ({ id, updated_at: T - 8000 + id, name: `C ${id}` })),
      },
      { pageSize: 7, windowItems: 21, with: { leads: ['contacts'] } },
    )
    const { walk, clock } = bench
    const change = busy(bench, random)
    const cursors = new Map<string, Cursor<(typeof FEEDS)[number]>>()
    for (const feed of FEEDS) {
      cursors.set(`load ${feed}`, walk.load(feed))
      cursors.set(`changes ${feed}`, walk.changes(feed, { overlap: 30 }))
    }
    const copy = emptyCopy()
    async function pass(names: string[], isBusy: boolean) {
      for await (const step of walk.run(names.map((name) => cursors.get(name)!))) {
        write(copy, step)
        cursors.set(`${step.cursor.mode} ${step.feed}`, step.cursor)
        if (!isBusy) continue
        for (let times = Math.floor(random() * 4); times > 0; times -= 1) change()
      }
      await settle(copy, bench)
    }
    await pass([...cursors.keys()], true)
    for (let round = 0; round < 3; round += 1) {
      await pass(
        FEEDS.map((feed) => `changes ${feed}`),
        true,
      )
    }
    clock.now += 5
    await pass(
      FEEDS.map((feed) => `changes ${feed}`),
      false,
    )

    const { cards, tasks, notes, links } = truth(bench.server.world)
    expect(copy.cards.leads).toEqual(cards.leads)
    expect(copy.cards.contacts).toEqual(cards.contacts)
    expect(copy.tasks).toEqual(tasks)
    expect(copy.notes).toEqual(notes)
    for (const id of cards.leads.keys()) expect(copy.links.get(id) ?? []).toEqual(links.get(id)!)
  })
})
