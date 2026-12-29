import { afterEach, expect, test } from 'bun:test'

import type { AmoOptions } from '../src/index.ts'
import { createPrivate } from '../src/private/index.ts'
import { type AmoServer, startAmo, type StartOptions } from '../src/test/index.ts'
import { clientOf, refusalOf } from './support.ts'

/* MANY AT ONCE: the page's background jobs, incoming requests in batches, the calendar and closing of tasks, against the
   server, which takes and passes over what amo does. */

const servers: AmoServer[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

async function start(seed: StartOptions = {}, options: Partial<AmoOptions> = {}) {
  const server = await startAmo(seed)
  servers.push(server)
  const amo = clientOf({ fetch: server.fetch, ...options })
  return { server, amo, own: createPrivate(amo) }
}

const PIPELINE = {
  id: 100,
  is_main: true,
  _embedded: {
    statuses: [
      { id: 101, type: 1, name: 'Incoming' },
      { id: 102, name: 'First' },
      { id: 103, name: 'Second' },
    ],
  },
}

const SEED: StartOptions = {
  users: [
    { id: 1, name: 'Admin', rights: { is_admin: true } },
    { id: 2, name: 'Second' },
  ],
  pipelines: [PIPELINE],
  fields: {
    leads: [
      { id: 500, name: 'Text', type: 'text' },
      {
        id: 501,
        name: 'List',
        type: 'multiselect',
        enums: [
          { id: 901, value: 'a' },
          { id: 902, value: 'b' },
        ],
      },
      { id: 502, name: 'Day', type: 'date' },
      { id: 503, name: 'Box', type: 'checkbox' },
      { id: 504, name: 'Link', type: 'url' },
    ],
    contacts: [{ id: 600, name: 'Phone', type: 'multitext', code: 'PHONE' }],
  },
  leads: [
    { id: 10, pipeline_id: 100, status_id: 102 },
    { id: 11, pipeline_id: 100, status_id: 102, responsible_user_id: 2 },
    { id: 12, pipeline_id: 100, status_id: 103, _embedded: { tags: [{ id: 7, name: 'Old' }] } },
  ],
  tasks: [
    { id: 40, entity_id: 10, entity_type: 'leads', text: 'Call', complete_till: 1_800_000_000 },
    {
      id: 41,
      entity_id: 10,
      entity_type: 'leads',
      text: 'Write',
      complete_till: 1_800_000_100,
      responsible_user_id: 2,
    },
  ],
}

test('a job moves deals and tells the ones that did not move; waiting reads them again', async () => {
  const { server, own } = await start(SEED)
  const job = await own.jobs.stage([10, 11, 999], { pipeline_id: 100, status_id: 103, close_tasks: true })
  const done = await job!.wait()
  expect(done).toMatchObject({ state: 'done', total: 3, errors: { not_found: 1 }, unchanged: [999] })
  expect(server.world.leads.get(10)?.status_id).toBe(103)
  expect([...server.world.tasks.values()].every((task) => task.is_completed)).toBeTrue()
})

test('what amo would swallow is refused before anything is sent', async () => {
  const { server, own } = await start(SEED)
  expect(await refusalOf(own.jobs.stage([10], { pipeline_id: 100, status_id: 999 }))).toMatchObject({
    kind: 'not_found',
  })
  expect(await refusalOf(own.jobs.responsible('leads', [10], 77))).toMatchObject({ kind: 'not_found' })
  expect(await refusalOf(own.jobs.fields('contacts', [20], { 600: '375290000001' }))).toMatchObject({
    kind: 'invalid',
    faults: [{ path: 'fields.600', code: 'not_in_job', name: 'Phone' }],
  })
  /* A filter without a word would take every deal of the account. */
  expect(await refusalOf(own.jobs.remove('leads', { filter: {} }))).toMatchObject({ kind: 'invalid' })
  expect(await refusalOf(own.jobs.remove('contacts', { filter: { tags: [7] } }))).toMatchObject({ kind: 'invalid' })
  const many = Array.from({ length: 1501 }, (_, index) => index + 1)
  expect(await refusalOf(own.jobs.remove('leads', many))).toMatchObject({ faults: [{ code: 'too_many' }] })
  expect(server.requests.filter((request) => request.path.includes('multiactions'))).toEqual([])
})

test('nobody named is nobody asked', async () => {
  const { server, own } = await start(SEED)
  expect(await own.jobs.remove('leads', [])).toBeNull()
  expect(await own.jobs.remove('leads', { filter: { tags: [] } })).toBeNull()
  expect(await own.jobs.tags('leads', [10], {})).toBeNull()
  expect(await own.jobs.count({ statuses: [] })).toBe(0)
  expect(server.requests).toEqual([])
})

test('a job writes each kind of field it can, and clears them', async () => {
  const { server, own } = await start(SEED)
  const set = await own.jobs.fields('leads', [10, 11], {
    500: 'hi',
    501: ['a', 'b'],
    502: '2026-12-31',
    503: true,
    504: 'example.com',
  })
  expect((await set!.wait()).unchanged).toEqual([])
  const read = () => server.world.leads.get(10)?.custom_fields_values ?? []
  expect(read().map((field) => field.values.map((value) => value.enum_id ?? value.value))).toContainEqual([901, 902])
  const clear = await own.jobs.fields('leads', [10, 11], { 500: null, 501: null, 502: null, 503: null, 504: null })
  expect((await clear!.wait()).unchanged).toEqual([])
  expect(read()).toEqual([])
})

test('tags are added and taken off by a job, and by a filter too', async () => {
  const { server, own } = await start(SEED)
  const change = await own.jobs.tags('leads', [10, 12], { add: ['New'], remove: ['Old'] })
  expect((await change!.wait()).unchanged).toEqual([])
  expect(await own.jobs.count({ tags: [7] })).toBe(0)
  const filter = { statuses: [{ pipeline_id: 100, status_id: 102 }] }
  expect(await own.jobs.count(filter)).toBe(2)
  const given = await own.jobs.responsible('leads', { filter }, 2)
  expect(await given!.wait()).toMatchObject({ state: 'done', total: 2, unchanged: [] })
  expect(server.world.leads.get(10)?.responsible_user_id).toBe(2)
  expect(server.world.leads.get(12)?.responsible_user_id).toBe(1)
})

test('a job that does nothing at all is a failure, and one that stays queued is not known to have happened', async () => {
  const { server, own } = await start(SEED)
  const gone = await own.jobs.tags('leads', [998, 999], { add: ['X'] })
  expect((await gone!.wait()).unchanged).toEqual([998, 999])
  const empty = await own.jobs.stage([998, 999], { pipeline_id: 100, status_id: 103 })
  expect(await refusalOf(empty!.wait())).toMatchObject({ kind: 'invalid', faults: [{ path: 'job', code: 'failed' }] })
  const slow = await own.jobs.tags('leads', [10], { add: ['Y'] })
  expect(await refusalOf(slow!.wait({ timeoutMs: 0 }))).toMatchObject({
    kind: 'unknown_outcome',
    faults: [{ code: 'still_running' }],
  })
  expect(await own.jobs.get(12_345)).toBeNull()
  expect(server.world.leads.get(10)?._embedded.tags).toEqual([])
})

test('a wait ends with the signal of the client', async () => {
  const controller = new AbortController()
  const { amo } = await start(SEED)
  const job = await createPrivate(amo.with({ signal: controller.signal })).jobs.tags('leads', [10], { add: ['Y'] })
  const waiting = job!.wait()
  controller.abort(new Error('stop'))
  /* The job has been started: that it ends is not known. */
  expect(await refusalOf(waiting)).toMatchObject({ kind: 'unknown_outcome' })
})

test('tasks are closed, handed over and deleted; the ones kept are told', async () => {
  const { server, own } = await start(SEED)
  expect(await own.tasks.close([40, 999])).toEqual([999])
  expect(server.world.tasks.get(40)?.is_completed).toBeTrue()
  /* Closed already: amo calls it a failure, the list says it is closed. */
  expect(await own.tasks.close([40])).toEqual([])
  expect(await own.tasks.reassign([40, 999], 2)).toEqual([999])
  expect(server.world.tasks.get(40)?.responsible_user_id).toBe(2)
  expect(await own.tasks.remove([41, 999])).toEqual([])
  expect(server.world.tasks.has(41)).toBeFalse()
})

test('requests are accepted and declined in batches by their deals; a stage amo would pass over is refused', async () => {
  const { server, own } = await start({
    ...SEED,
    leads: [
      { id: 20, pipeline_id: 100, status_id: 101 },
      { id: 21, pipeline_id: 100, status_id: 101 },
      { id: 22, pipeline_id: 100, status_id: 101 },
    ],
    unsorted: [20, 21, 22].map((id) => ({ uid: `u${id}`, _embedded: { leads: [{ id }] } })),
    tasks: [],
  })
  expect(await refusalOf(own.unsorted.accept([20], { status_id: 999 }))).toMatchObject({ kind: 'not_found' })
  expect(await refusalOf(own.unsorted.accept([20], { user_id: 77 }))).toMatchObject({ kind: 'not_found' })
  expect(await own.unsorted.accept([20, 21, 555], { status_id: 103, user_id: 2 })).toEqual([20, 21])
  expect(server.world.leads.get(20)).toMatchObject({ status_id: 103, responsible_user_id: 2 })
  expect(await own.unsorted.accept([20])).toEqual([])
  expect(await own.unsorted.decline([22])).toEqual([22])
  expect(server.world.leads.get(22)?.is_deleted).toBeTrue()
})

/* The first of January 2027, noon of the account. */
const NOON = Date.parse('2027-01-01T09:00:00Z') / 1000

test('the calendar gives the tasks of each day with their names, unescaped', async () => {
  const { own } = await start({
    ...SEED,
    account: { datetime_settings: { timezone: 'Europe/Minsk' } },
    contacts: [{ id: 30, name: 'A "quoted" <one> & co' }],
    tasks: [
      { id: 40, entity_id: 30, entity_type: 'contacts', text: 'Call "x"', complete_till: NOON, task_type_id: 2 },
      { id: 41, text: 'Alone', complete_till: NOON + 86_400, responsible_user_id: 2 },
      { id: 42, entity_id: 10, entity_type: 'leads', text: 'Done', complete_till: NOON, is_completed: true },
    ],
  })
  const days = []
  for await (const day of own.tasks.calendar({ from: '2027-01-01', to: '2027-01-02' })) days.push(day)
  expect(days.map((day) => [day.day, day.items.map((task) => task.id)])).toEqual([
    ['2027-01-01', [40]],
    ['2027-01-02', [41]],
  ])
  expect(days[0]!.items[0]).toMatchObject({
    complete_till: NOON,
    text: 'Call "x"',
    task_type_id: 2,
    responsible: { id: 1, name: 'Admin' },
    entity: { type: 'contacts', id: 30, name: 'A "quoted" <one> & co' },
  })
  expect(days[1]!.items[0]!.entity).toBeNull()
  const done = []
  const filter = { from: '2027-01-01', is_completed: true, statuses: [{ pipeline_id: 100, status_id: 102 }] }
  for await (const day of own.tasks.calendar(filter)) done.push(...day.items.map((task) => task.id))
  expect(done).toEqual([42])
})

test('a day of more than 1000 tasks is asked by people, and one that cannot be had whole is a failure', async () => {
  const tasks = Array.from({ length: 1400 }, (_, index) => ({
    id: 1000 + index,
    text: 'Many',
    complete_till: NOON,
    responsible_user_id: index % 2 === 0 ? 1 : 2,
  }))
  const { server, own } = await start({ ...SEED, tasks })
  const ids = []
  for await (const day of own.tasks.calendar({ from: '2027-01-01' })) ids.push(...day.items.map((task) => task.id))
  expect(new Set(ids).size).toBe(1400)
  /* All of one person and of one kind: no way to cut the day smaller. */
  server.reset({ ...SEED, tasks: tasks.map((task) => ({ ...task, responsible_user_id: 1, task_type_id: 1 })) })
  const cut = (async () => {
    for await (const day of own.tasks.calendar({ from: '2027-01-01' })) expect(day).toBeUndefined()
  })()
  expect(await refusalOf(cut)).toMatchObject({ kind: 'unavailable', faults: [{ code: 'cut' }] })
  /* Somebody switched off is in no list of people: no piece asks for his tasks. */
  server.reset({
    ...SEED,
    users: [
      { id: 1, name: 'Admin', rights: { is_admin: true } },
      { id: 2, name: 'Gone', rights: { is_active: false } },
    ],
    tasks,
  })
  const short = (async () => {
    for await (const day of own.tasks.calendar({ from: '2027-01-01' })) expect(day).toBeUndefined()
  })()
  expect(await refusalOf(short)).toMatchObject({ faults: [{ code: 'cut' }] })
})
