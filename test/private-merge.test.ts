import { afterEach, expect, test } from 'bun:test'

import { createPrivate } from '../src/private/index.ts'
import { type AmoServer, startAmo, type StartOptions } from '../src/test/index.ts'
import { clientOf, refusalOf } from './support.ts'

/* DUPLICATES: amo finds them, merges them and undoes a merge, and its merge loses what the server loses: products of the
   cards that go, the reason of loss, the seconds of a moment. What the client owes is that nothing of it is lost. */

const servers: AmoServer[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

async function start(seed: StartOptions) {
  const server = await startAmo(seed)
  servers.push(server)
  const amo = clientOf({ fetch: server.fetch })
  return { server, amo, own: createPrivate(amo) }
}

const FILE = '00000000-0000-4000-8000-00000000f001'

const SEED: StartOptions = {
  users: [
    { id: 1, name: 'Admin', rights: { is_admin: true } },
    { id: 2, name: 'Second' },
  ],
  pipelines: [
    {
      id: 100,
      is_main: true,
      _embedded: {
        statuses: [
          { id: 101, type: 1, name: 'Incoming' },
          { id: 102, name: 'First' },
        ],
      },
    },
  ],
  lossReasons: [{ id: 800, name: 'Dear' }],
  fields: {
    contacts: [
      {
        id: 600,
        name: 'Phone',
        type: 'multitext',
        code: 'PHONE',
        enums: [
          { id: 901, value: 'WORK' },
          { id: 902, value: 'MOB' },
        ],
      },
      { id: 601, name: 'Position', type: 'text' },
      { id: 602, name: 'Since', type: 'date_time' },
    ],
    leads: [{ id: 500, name: 'Note', type: 'text' }],
  },
  catalogs: [{ id: 700, name: 'Goods', type: 'products' }],
  catalogElements: [
    { id: 710, catalog_id: 700, name: 'Pen' },
    { id: 711, catalog_id: 700, name: 'Cup' },
  ],
  companies: [{ id: 30, name: 'Firm' }],
  contacts: [
    {
      id: 1,
      name: 'First "one"',
      custom_fields_values: [{ field_id: 600, values: [{ value: '+375290000001', enum_code: 'WORK' }] }] as never,
      _embedded: { tags: [{ id: 71, name: 'a' }] },
    },
    {
      id: 2,
      name: 'Second',
      responsible_user_id: 2,
      custom_fields_values: [
        { field_id: 600, values: [{ value: '+375290000002', enum_code: 'MOB' }] },
        { field_id: 601, values: [{ value: 'boss <&>' }] },
        { field_id: 602, values: [{ value: 1_800_000_017 }] },
      ] as never,
      _embedded: { tags: [{ id: 72, name: 'b' }] },
    },
    { id: 3, name: 'Other', custom_fields_values: null },
  ],
  leads: [
    { id: 10, name: 'Deal', pipeline_id: 100, status_id: 102, price: 0 },
    {
      id: 11,
      name: 'Lost deal',
      pipeline_id: 100,
      status_id: 143,
      price: 500,
      loss_reason_id: 800,
      custom_fields_values: [{ field_id: 500, values: [{ value: 'keep' }] }] as never,
    },
  ],
  links: [
    { entity_type: 'leads', entity_id: 10, to_entity_type: 'contacts', to_entity_id: 1 },
    { entity_type: 'contacts', entity_id: 2, to_entity_type: 'companies', to_entity_id: 30 },
  ],
  elementLinks: [
    { entity_type: 'leads', entity_id: 10, element_id: 710, catalog_id: 700, quantity: 2 },
    { entity_type: 'leads', entity_id: 11, element_id: 711, catalog_id: 700, quantity: 3 },
  ],
  tasks: [{ id: 40, entity_id: 2, entity_type: 'contacts', text: 'Call' }],
  notes: [{ id: 50, entity_id: 2, entity_type: 'contacts', params: { text: 'hello' } }],
  drive: { files: [{ uuid: FILE, name: 'a.pdf', cards: [{ entity: 'contacts', id: 2 }] }] },
}

const valuesOf = (server: AmoServer, type: 'contacts' | 'leads', id: number) =>
  Object.fromEntries(
    (server.world[type].get(id)?.custom_fields_values ?? []).map((field) => [
      field.field_id,
      field.values.map((value) => value.value),
    ]),
  )
const tiesOf = (server: AmoServer, type: string, id: number) =>
  server.world.links
    .filter((link) => link.entity_type === type && link.entity_id === id)
    .map((link) => `${link.to_entity_type}:${link.to_entity_id}`)
    .concat(
      server.world.links
        .filter((link) => link.to_entity_type === type && link.to_entity_id === id)
        .map((link) => `${link.entity_type}:${link.entity_id}`),
    )
    .toSorted()

test('contacts merge into the first and nothing is lost: values, tags, company, deals, tasks, notes, files', async () => {
  const { server, own } = await start(SEED)
  const receipt = await own.duplicates.merge('contacts', [1, 2])
  expect(receipt).toMatchObject({ what: 'contacts', id: 1, merged: [2] })
  expect(server.world.contacts.get(2)?.is_deleted).toBeTrue()
  const kept = server.world.contacts.get(1)!
  expect(kept.name).toBe('First "one"')
  expect(kept.responsible_user_id).toBe(1)
  expect(valuesOf(server, 'contacts', 1)).toEqual({
    600: ['+375290000001', '+375290000002'],
    601: ['boss <&>'],
    602: [1_800_000_017],
  })
  expect(kept._embedded.tags.map((tag) => tag.name)).toEqual(['a', 'b'])
  expect(tiesOf(server, 'contacts', 1)).toEqual(['companies:30', 'leads:10'])
  expect([...server.world.tasks.values()].map((task) => [task.entity_id, task.id === 40])).toEqual([[1, false]])
  /* amo copies the note to the card that stays, under a new id. */
  expect([...server.world.notes.values()].map((note) => [note.entity_id, note.id === 50])).toEqual([[1, false]])
  expect(server.world.drive.ties.filter((tie) => tie.entity_id === 1).map((tie) => tie.file_uuid)).toEqual([FILE])
  expect(await own.duplicates.history('contacts', 1)).toEqual([
    { hash: receipt.hash!, merged: [2], at: expect.any(Number) },
  ])
})

test('a completed task is copied with its old times, and only its result tells who completed it', async () => {
  const old = { entity_type: 'leads' as const, entity_id: 11, created_at: 1_700_000_000, updated_at: 1_700_000_500 }
  const { server, own } = await start({
    ...SEED,
    now: () => 1_800_000_900,
    tasks: [
      { ...old, id: 41, text: 'open' },
      { ...old, id: 42, text: 'told', is_completed: true, result: { text: 'done' }, updated_by: 2 },
      { ...old, id: 43, text: 'silent', is_completed: true },
    ],
  })
  await own.duplicates.merge('leads', [10, 11])
  const copies = [...server.world.tasks.values()]
  expect(copies.map((task) => [task.text, task.entity_id, task.created_at, task.updated_at])).toEqual([
    ['open', 10, old.created_at, 1_800_000_900],
    ['told', 10, old.created_at, old.updated_at],
    ['silent', 10, old.created_at, old.updated_at],
  ])
  const textOf = new Map(copies.map((task) => [task.id, task.text]))
  const told = server.world.events
    .filter(({ type }) => /^(?:task_|entity_merged)/u.test(type))
    .map((one) => `${one.type} ${textOf.get(one.entity_id) ?? one.entity_id} by ${one.created_by}`)
  expect(told.toSorted()).toEqual([
    'entity_merged 10 by 1',
    'task_added open by 0',
    'task_added silent by 0',
    'task_added told by 0',
    'task_deleted 41 by 1',
    'task_deleted 42 by 1',
    'task_deleted 43 by 1',
    'task_result_added told by 2',
  ])
})

test('deals keep their products, the reason of loss and the price the first one lacked', async () => {
  const { server, own } = await start(SEED)
  await own.duplicates.merge('leads', [10, 11], { prefer: { status: 11 } })
  const lead = server.world.leads.get(10)!
  expect(lead).toMatchObject({ name: 'Deal', price: 500, status_id: 143, loss_reason_id: 800 })
  expect(valuesOf(server, 'leads', 10)).toEqual({ 500: ['keep'] })
  const products = server.world.elementLinks.filter((tie) => tie.entity_id === 10)
  expect(products.map((tie) => [tie.element_id, tie.quantity]).toSorted(([a], [b]) => a! - b!)).toEqual([
    [710, 2],
    [711, 3],
  ])
})

test('what the merge has lost and cannot be written back is not taken for done', async () => {
  const { server, own } = await start(SEED)
  server.trap('accepted_202', { on: 'PATCH /api/v4/leads/{id}' })
  expect(await refusalOf(own.duplicates.merge('leads', [10, 11], { prefer: { status: 11 } }))).toMatchObject({
    kind: 'unknown_outcome',
  })
})

test('the caller says whose value stands', async () => {
  const { server, own } = await start(SEED)
  await own.duplicates.merge('contacts', [1, 2], {
    prefer: { name: 2, responsible_user_id: 2, tags: 2, fields: { 600: 2 } },
  })
  const kept = server.world.contacts.get(1)!
  expect(kept).toMatchObject({ name: 'Second', responsible_user_id: 2 })
  expect(kept._embedded.tags.map((tag) => tag.name)).toEqual(['b'])
  expect(valuesOf(server, 'contacts', 1)[600]).toEqual(['+375290000002'])
})

test('a merge amo would do by halves is refused: a stranger among the ids or in prefer, one card', async () => {
  const { server, own } = await start(SEED)
  expect(await refusalOf(own.duplicates.merge('contacts', [1]))).toMatchObject({ kind: 'invalid' })
  expect(await refusalOf(own.duplicates.merge('contacts', [1, 1]))).toMatchObject({ kind: 'invalid' })
  expect(await refusalOf(own.duplicates.merge('contacts', [1, 2], { prefer: { name: 3 } }))).toMatchObject({
    faults: [{ code: 'not_among_ids' }],
  })
  expect(await refusalOf(own.duplicates.merge('contacts', [1, 999]))).toMatchObject({ kind: 'not_found' })
  expect(server.requests.filter((request) => request.path.endsWith('/save'))).toEqual([])
})

test('cards that amo’s own account of the merge leaves out are not merged', async () => {
  const server = await startAmo(SEED)
  servers.push(server)
  const own = createPrivate(
    clientOf({
      async fetch(url, init) {
        const response = await server.fetch(url, init)
        if (!url.endsWith('/info/')) return response
        const body = (await response.json()) as { response: { elements: number[] } }
        body.response.elements.pop()
        return Response.json(body)
      },
    }),
  )
  expect(await refusalOf(own.duplicates.merge('contacts', [1, 2]))).toMatchObject({ kind: 'not_found' })
  expect(server.requests.filter((request) => request.path.endsWith('/save'))).toEqual([])
})

test('the receipt brings the cards back as they were; the hash alone leaves what amo leaves', async () => {
  const { server, own } = await start(SEED)
  const receipt = await own.duplicates.merge('contacts', [1, 2], { prefer: { name: 2 } })
  await own.duplicates.undo(receipt)
  expect(server.world.contacts.get(2)?.is_deleted).toBeFalse()
  /* amo's own undoing: the kept card keeps the name it was given, files fall off both. */
  expect(server.world.contacts.get(1)?.name).toBe('Second')
  expect(valuesOf(server, 'contacts', 1)).toEqual({ 600: ['+375290000001'] })
  expect(server.world.contacts.get(1)?._embedded.tags.map((tag) => tag.name)).toEqual(['a'])
  expect(tiesOf(server, 'contacts', 1)).toEqual(['leads:10'])
  expect(tiesOf(server, 'contacts', 2)).toEqual(['companies:30'])
  expect(server.world.drive.ties).toEqual([])
  expect(server.world.tasks.get(40)?.entity_id).toBe(2)
  /* What it was stands in the receipt. */
  expect(receipt.before.map((card) => [card.name, card.files])).toEqual([
    ['First "one"', []],
    ['Second', [FILE]],
  ])
})

test('amo finds doubles by phone, and the other deals of a deal', async () => {
  const { own, server } = await start({
    ...SEED,
    contacts: [
      { id: 1, custom_fields_values: [{ field_id: 600, values: [{ value: '+375 29 000-00-01' }] }] as never },
      { id: 2, custom_fields_values: [{ field_id: 600, values: [{ value: '+375290000001' }] }] as never },
      { id: 3 },
    ],
    links: [
      { entity_type: 'leads', entity_id: 10, to_entity_type: 'contacts', to_entity_id: 1 },
      { entity_type: 'leads', entity_id: 11, to_entity_type: 'contacts', to_entity_id: 2 },
    ],
    tasks: [],
    notes: [],
    drive: {},
  })
  expect(await own.duplicates.find()).toEqual({ total: 1, contacts: [1, 2] })
  expect(await own.duplicates.ofLead(10)).toEqual([11])
  expect(await own.duplicates.ofLead(999)).toBeNull()
  server.world.links = []
  expect(await own.duplicates.ofLead(10)).toEqual([])
})
