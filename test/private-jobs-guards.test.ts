import { afterEach, expect, test } from 'bun:test'

import type { AmoFetch } from '../src/index.ts'
import { createPrivate } from '../src/private/index.ts'
import { type AmoServer, startAmo, type StartOptions } from '../src/test/index.ts'
import { clientOf, refusalOf } from './support.ts'

/* MANY AT ONCE, AGAINST AN AMO THAT PASSES OVER WHAT IT IS ASKED or answers otherwise: nothing is done that was not
   asked, and nothing is told that did not happen. */

const servers: AmoServer[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

type Bend = (fetch: AmoFetch) => AmoFetch

/** amo passing over one condition: whatever begins with `key` is taken out of the request before amo reads it. */
const deaf =
  (part: string, key: string): Bend =>
  (fetch) =>
  (url, init) => {
    if (!url.includes(part)) return fetch(url, init)
    const address = new URL(url)
    const form = typeof init.body === 'string' ? new URLSearchParams(init.body) : init.body
    for (const params of [address.searchParams, form]) {
      if (!(params instanceof URLSearchParams)) continue
      for (const name of Array.from(params.keys())) if (name.startsWith(key)) params.delete(name)
    }
    /* In the kind it came in: the kind says what the body is. */
    const body = typeof init.body === 'string' && form instanceof URLSearchParams ? form.toString() : init.body
    return fetch(address.href, { ...init, ...(body !== undefined && { body }) })
  }

const answering =
  (part: string, body: unknown, status = 200): Bend =>
  (fetch) =>
  async (url, init) =>
    url.includes(part) ? Response.json(body, { status }) : fetch(url, init)

const NOON = Date.parse('2027-01-01T09:00:00Z') / 1000
const DEALS = { statuses: [{ pipeline_id: 100, status_id: 102 }] }

const SEED: StartOptions = {
  users: [
    { id: 1, name: 'Admin', rights: { is_admin: true } },
    { id: 2, name: 'Second' },
  ],
  account: { datetime_settings: { timezone: 'Europe/Minsk' } },
  pipelines: [
    {
      id: 100,
      is_main: true,
      _embedded: {
        statuses: [
          { id: 101, type: 1, name: 'Incoming' },
          { id: 102, name: 'First' },
          { id: 103, name: 'Second' },
        ],
      },
    },
  ],
  fields: { leads: [{ id: 500, name: 'Text', type: 'text' }] },
  contacts: [{ id: 10, name: 'Bears the number of a deal' }],
  leads: [
    { id: 10, pipeline_id: 100, status_id: 102 },
    { id: 11, pipeline_id: 100, status_id: 102, responsible_user_id: 2 },
    { id: 12, pipeline_id: 100, status_id: 103, _embedded: { tags: [{ id: 7, name: 'Old' }] } },
    { id: 13, pipeline_id: 100, status_id: 103 },
    { id: 14, pipeline_id: 100, status_id: 143, responsible_user_id: 2 },
    { id: 20, pipeline_id: 100, status_id: 101 },
  ],
  unsorted: [{ uid: 'u20', _embedded: { leads: [{ id: 20 }] } }],
  tasks: [
    { id: 40, entity_id: 10, entity_type: 'leads', text: 'Call', complete_till: NOON, task_type_id: 1 },
    { id: 41, entity_id: 13, entity_type: 'leads', text: 'Meet', complete_till: NOON + 1, task_type_id: 2 },
    { id: 43, entity_id: 10, entity_type: 'leads', text: 'Done', complete_till: NOON + 3, is_completed: true },
    { id: 44, entity_id: 10, entity_type: 'leads', text: 'Next day', complete_till: NOON + 86_400 },
    /* A task of the contact whose number a deal bears. */
    { id: 42, entity_id: 10, entity_type: 'contacts', text: 'Contact', complete_till: NOON + 86_401 },
  ],
}

async function start(seed: StartOptions = SEED, bend?: Bend) {
  const server = await startAmo(seed)
  servers.push(server)
  const amo = clientOf({ fetch: bend ? bend(server.fetch) : server.fetch }).with({ attempts: 1 })
  const asked = (part: string) => server.requests.filter((request) => request.path.includes(part))
  return { server, amo, own: createPrivate(amo), asked }
}

test('a job by a filter that takes nobody is not started, and a count that drops a condition starts none', async () => {
  const quiet = await start()
  const nobody = { statuses: [{ pipeline_id: 100, status_id: 103 }], tags: [999] }
  expect(await quiet.own.jobs.tags('leads', { filter: nobody }, { add: ['X'] })).toBeNull()
  expect(quiet.asked('multiactions')).toEqual([])

  const counting = (count: number) => answering('only_count=Y', { count })
  const tagged = { statuses: [{ pipeline_id: 100, status_id: 103 }], tags: [7] }
  for (const [filter, count] of [
    /* The tag passed over: both deals of the stage instead of one. */
    [tagged, 2],
    /* Without a stage the closed deal of the person is not one of those a job takes. */
    [{ responsible_user_id: 2 }, 2],
    /* And nobody, where the list has deals. */
    [DEALS, 0],
  ] as const) {
    const { own, asked } = await start(SEED, counting(count))
    expect(await refusalOf(own.jobs.remove('leads', { filter }))).toMatchObject({ faults: [{ code: 'not_obeyed' }] })
    expect(asked('multiactions')).toEqual([])
    /* The official list is asked for the person's deals alone: everybody's would not fit a page of a large account. */
    if ('responsible_user_id' in filter) {
      expect(asked('/api/v4/leads')[0]!.query).toContainEqual(['filter[responsible_user_id][]', '2'])
    }
  }
  /* The official list passes over the person too: its deals are told apart here. */
  const both: Bend = (fetch) => counting(2)(deaf('/api/v4/leads', 'filter[responsible_user_id]')(fetch))
  const { own } = await start(SEED, both)
  const theirs = { ...DEALS, responsible_user_id: 2 }
  expect(await refusalOf(own.jobs.remove('leads', { filter: theirs }))).toMatchObject({
    faults: [{ code: 'not_obeyed' }],
  })
})

test('a filter is of deals and of something; a card is named once; another job’s state is not this one’s', async () => {
  const stranger: Bend = (fetch) => async (url, init) => {
    const response = await fetch(url, init)
    if (!url.includes('multiactions/status')) return response
    const body = (await response.json()) as { response: { multiactions: { status: { data: object[] } } } }
    body.response.multiactions.status.data.unshift({ job_id: 1, status: 4, total: 9, processed_count: 9 })
    return Response.json(body)
  }
  const { own, asked } = await start(SEED, stranger)
  const theirs = { filter: { responsible_user_id: 2 } }
  expect(await refusalOf(own.jobs.remove('contacts', theirs))).toMatchObject({ faults: [{ code: 'deals_only' }] })
  expect(await refusalOf(own.jobs.count({}))).toMatchObject({ faults: [{ code: 'empty' }] })
  expect(asked('multiactions')).toEqual([])
  const job = await own.jobs.tags('leads', [998, 998, 999], { add: ['X'] })
  expect(await job!.wait()).toMatchObject({ state: 'done', unchanged: [998, 999] })
})

test('a job whose cards cannot be read after it, or are answered by strangers, is not known to be done', async () => {
  let isStarted = false
  const after =
    (bend: Bend): Bend =>
    (fetch) =>
    (url, init) => {
      isStarted ||= url.includes('multiactions/set')
      return isStarted ? bend(fetch)(url, init) : fetch(url, init)
    }
  const down = await start(SEED, after(answering('/api/v4/leads', { title: 'x', status: 500 }, 500)))
  const moved = await down.own.jobs.stage([10], { pipeline_id: 100, status_id: 103 })
  expect(await refusalOf(moved!.wait())).toMatchObject({ kind: 'unknown_outcome' })
  isStarted = false
  const deafened = await start(SEED, after(deaf('/api/v4/leads', 'filter[id]')))
  const removed = await deafened.own.jobs.remove('leads', [10])
  expect(await refusalOf(removed!.wait())).toMatchObject({ kind: 'unknown_outcome' })
})

test('tasks of other kinds, states, cards and stages than asked are a failure of the calendar', async () => {
  const day = async (key: string, more: object, from = '2027-01-01') => {
    const { own } = await start(SEED, deaf('/ajax/todo/calendar', key))
    return refusalOf(own.tasks.calendar({ from, ...more }).next())
  }
  const ignored = { kind: 'unavailable', faults: [{ code: 'filter_ignored' }] }
  expect(await day('filter[task_type]', { task_type_id: 2 })).toMatchObject(ignored)
  expect(await day('filter[status]', {})).toMatchObject(ignored)
  /* Deals of another stage; then a contact's task among those of the deals. */
  expect(await day('filter[pipe]', DEALS)).toMatchObject(ignored)
  expect(await day('filter[pipe]', DEALS, '2027-01-02')).toMatchObject(ignored)
})

test('what is no card’s number is refused, and a refusal of a removal stays one', async () => {
  const forbidding = answering('/ajax/leads/multiple/delete', { title: 'x', status: 403 }, 403)
  const { own, asked, server } = await start(SEED, forbidding)
  for (const refused of [
    own.restore('leads', [0]),
    own.unsorted.accept([0]),
    own.unsorted.accept([20], { stage_id: 103 } as never),
    own.tasks.close([0]),
    own.chats.sendToLeads([0], 'hi'),
    own.chats.messages('abc').next(),
  ]) {
    expect((await refusalOf(refused)).kind).toBe('invalid')
  }
  expect(server.requests).toEqual([])
  expect((await refusalOf(own.remove('leads', [10]))).kind).toBe('forbidden')
  expect(asked('/api/v4/leads')).toHaveLength(1)
  expect(await own.remove('notes', [5, 5])).toEqual([])
  expect(asked('notes/edit2')).toHaveLength(1)
})

test('a removal that tells of an id neither way is not known; a stage made a moment ago is known', async () => {
  const silent = answering('/ajax/v1/catalog_elements/set', {
    response: { catalog_elements: { delete: { catalog_elements: [], errors: [] } } },
  })
  const { own } = await start(SEED, silent)
  expect((await refusalOf(own.remove('catalog_elements', [5]))).kind).toBe('unknown_outcome')
  const fresh = await start()
  await fresh.amo.directory.pipelines()
  fresh.server.world.pipelines.get(100)!._embedded.statuses.push({
    ...fresh.server.world.pipelines.get(100)!._embedded.statuses[1]!,
    id: 104,
  })
  expect(await fresh.own.unsorted.accept([20], { status_id: 104 })).toEqual([20])
})

test('a field or an option removed since it was read is refused, and a tag that is nothing to amo', async () => {
  const seed: StartOptions = {
    ...SEED,
    fields: {
      leads: [
        { id: 500, name: 'Text', type: 'text' },
        {
          id: 501,
          name: 'List',
          type: 'select',
          enums: [
            { id: 901, value: 'a' },
            { id: 902, value: 'b' },
          ],
        },
      ],
    },
  }
  const { server, amo, own, asked } = await start(seed)
  await amo.directory.fields('leads')
  server.world.fields.leads = server.world.fields.leads.filter((field) => field.id !== 500)
  server.world.fields.leads[0]!.enums = [{ id: 901, value: 'a', sort: 1 }]
  expect(await refusalOf(own.jobs.fields('leads', [10], { 500: 'x' }))).toMatchObject({
    faults: [{ code: 'unknown_field' }],
  })
  expect((await refusalOf(own.jobs.fields('leads', [10], { 501: 902 }))).kind).toBe('invalid')
  expect(await refusalOf(own.jobs.tags('leads', [10], { add: ['\u{1F600}'], remove: [' '] }))).toMatchObject({
    faults: [
      { path: 'add', code: 'empty' },
      { path: 'remove', code: 'empty' },
    ],
  })
  expect(asked('multiactions')).toEqual([])
})
