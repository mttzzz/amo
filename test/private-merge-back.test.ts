import { afterEach, expect, test } from 'bun:test'

import { writeBack } from '../src/private/merge-back.ts'
import { type CardSnapshot, type Mergeable, snapshots } from '../src/private/merge-card.ts'
import { expectedCard } from '../src/private/merge-form.ts'
import { type AmoServer, startAmo, type StartOptions } from '../src/test/index.ts'
import { clientOf, refusalOf } from './support.ts'

/* WHAT IS WRITTEN AFTER A MERGE: only what the kept card lacks, whatever amo's own merge has done with it. */

const servers: AmoServer[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

const FILE = '00000000-0000-4000-8000-00000000f001'
const MANY = Array.from({ length: 260 }, (_, index) => 1000 + index)
const field = (field_id: number, field_type: string, ...values: Record<string, unknown>[]) => ({
  field_id,
  field_type,
  values,
})

const SEED: StartOptions = {
  users: [
    { id: 1, name: 'Admin', rights: { is_admin: true } },
    { id: 2, name: 'Other' },
    { id: 3, name: 'Third' },
  ],
  pipelines: [
    {
      id: 100,
      is_main: true,
      _embedded: {
        statuses: [
          { id: 102, name: 'First' },
          { id: 103, name: 'Second' },
        ],
      },
    },
  ],
  lossReasons: [{ id: 800, name: 'Dear' }],
  fields: {
    leads: [
      { id: 500, name: 'Note', type: 'text' },
      {
        id: 501,
        name: 'Tastes',
        type: 'multiselect',
        enums: [
          { id: 1, value: 'a' },
          { id: 2, value: 'b' },
        ],
      },
      { id: 502, name: 'When', type: 'date_time' },
    ],
  },
  contacts: [
    { id: 1, name: 'Ann', first_name: 'Ann', last_name: '' },
    { id: 2, name: 'Bob' },
  ],
  companies: [
    { id: 30, name: 'Firm' },
    { id: 31, name: 'Another' },
  ],
  catalogs: [{ id: 700, name: 'Goods', type: 'products' }],
  catalogElements: [710, 711, 712, ...MANY].map((id) => ({ id, catalog_id: 700, name: `Product ${id}` })),
  leads: [
    {
      id: 10,
      name: 'Was',
      pipeline_id: 100,
      status_id: 102,
      price: 100,
      custom_fields_values: [
        { field_id: 500, values: [{ value: 'was' }] },
        { field_id: 501, values: [{ enum_id: 1 }] },
        { field_id: 502, values: [{ value: 1_700_000_000 }] },
      ] as never,
      _embedded: { tags: [{ id: 71, name: 'old' }] },
    },
    {
      id: 11,
      name: 'Bears the other tag',
      pipeline_id: 100,
      status_id: 102,
      _embedded: { tags: [{ id: 72, name: 'new' }] },
    },
  ],
  links: [{ entity_type: 'leads', entity_id: 10, to_entity_type: 'contacts', to_entity_id: 1 }],
  elementLinks: [{ entity_type: 'leads', entity_id: 10, element_id: 710, catalog_id: 700, quantity: 1 }],
  drive: { files: [{ uuid: FILE, name: 'a.pdf' }] },
}

async function start() {
  const server = await startAmo(SEED)
  servers.push(server)
  const amo = clientOf({ fetch: server.fetch }).with({ attempts: 1 })
  const read = async (what: Mergeable, id: number): Promise<CardSnapshot> =>
    (await snapshots(amo.transport, what, [id]))[0]!
  const write = (what: Mergeable, wanted: CardSnapshot, was: CardSnapshot) =>
    writeBack(amo.transport, what, wanted, was)
  const tied = () =>
    server.world.links
      .filter((link) => link.entity_type === 'leads' && link.entity_id === 10)
      .map((link) => `${link.to_entity_type}:${link.to_entity_id}${link.metadata?.main_contact ? ':main' : ''}`)
      .toSorted()
  const products = () =>
    server.world.elementLinks
      .filter((link) => link.entity_type === 'leads' && link.entity_id === 10)
      .map((link) => [link.element_id, link.quantity])
  return { server, amo, read, write, tied, products }
}

const valuesOf = (card: CardSnapshot, id: number) =>
  card.fields.find((one) => one.field_id === id)?.values.map((value) => value.enum_id ?? value.value)

/* The deal as a merge should leave it: a value of each kind that it does not hold yet. */
const merged = (was: CardSnapshot): CardSnapshot => ({
  ...was,
  name: 'Won',
  price: 500,
  status_id: 103,
  responsible_user_id: 2,
  fields: [
    field(500, 'text', { value: 'won' }),
    field(501, 'multiselect', { enum_id: 1, value: 'a' }, { enum_id: 2, value: 'b' }),
    field(502, 'date_time', { value: 1_800_000_030 }),
  ],
  tags: [...was.tags, { id: 72, name: 'new' }],
  contacts: [1, 2],
  main_contact: 2,
  companies: [30],
  elements: [
    { id: 710, catalog_id: 700, quantity: 7 },
    { id: 711, catalog_id: 700, quantity: 3 },
    { id: 712, catalog_id: 700, quantity: 0 },
  ],
  files: [FILE],
})

test('what the kept card holds as before the merge, or not at all, is written', async () => {
  const { server, read, write, tied, products } = await start()
  const was = await read('leads', 10)
  await write('leads', merged(was), was)
  const now = await read('leads', 10)
  expect(now).toMatchObject({ name: 'Won', price: 500, status_id: 103, responsible_user_id: 2 })
  expect([500, 501, 502].map((id) => valuesOf(now, id))).toEqual([['won'], [1, 2], [1_800_000_030]])
  expect(now.tags.map((tag) => tag.name)).toEqual(['old', 'new'])
  expect(tied()).toEqual(['companies:30', 'contacts:1', 'contacts:2:main'])
  /* A product both have keeps the quantity of the kept card; one of quantity 0 is tied too. */
  expect(products()).toEqual([
    [710, 1],
    [711, 3],
    [712, 0],
  ])
  expect(server.world.drive.ties.map((tie) => [tie.entity_id, tie.file_uuid])).toEqual([[10, FILE]])
})

test('what somebody has set since stays; several options are added to', async () => {
  const { amo, read, write, tied } = await start()
  const was = await read('leads', 10)
  await amo.leads.update(10, {
    name: 'Later',
    price: 999,
    status_id: 143,
    responsible_user_id: 3,
    fields: { 500: 'later', 501: ['b'] },
  })
  await amo.leads.link(10, { companies: [31] })
  await write('leads', merged(was), was)
  const now = await read('leads', 10)
  expect(now).toMatchObject({ name: 'Later', price: 999, status_id: 143, responsible_user_id: 3 })
  expect([500, 501].map((id) => valuesOf(now, id))).toEqual([['later'], [1, 2]])
  expect(tied()).toEqual(['companies:31', 'contacts:1', 'contacts:2:main'])
})

test('a reason of loss and the seconds of a moment are written although the stage is there; nobody is no person', async () => {
  const { amo, read, write } = await start()
  const was = await read('leads', 10)
  /* As amo's own merge leaves a lost deal: without its reason, a moment cut to the minute. */
  await amo.leads.update(10, { status_id: 143, fields: { 502: new Date(1_800_000_000_000) } })
  const wanted = { ...was, status_id: 143, loss_reason_id: 800, responsible_user_id: 0 }
  wanted.fields = [field(502, 'date_time', { value: 1_800_000_030 })]
  await write('leads', wanted, was)
  const now = await read('leads', 10)
  expect(now).toMatchObject({ status_id: 143, loss_reason_id: 800, responsible_user_id: 1 })
  expect(valuesOf(now, 502)).toEqual([1_800_000_030])
})

test('the parts of a contact’s name go with a name made of them, and with no other', async () => {
  const { server, read, write } = await start()
  const was = await read('contacts', 1)
  await write('contacts', { ...was, name: 'Bob Ray', first_name: 'Bob', last_name: 'Ray' }, was)
  expect(server.world.contacts.get(1)).toMatchObject({ name: 'Bob Ray', first_name: 'Bob', last_name: 'Ray' })
  const then = await read('contacts', 1)
  await write('contacts', { ...then, name: 'Bobby', first_name: 'Bob', last_name: 'Ray', leads: [10, 11] }, then)
  expect(server.world.contacts.get(1)).toMatchObject({ name: 'Bobby' })
  expect((await read('contacts', 1)).leads.toSorted((a, b) => a - b)).toEqual([10, 11])
})

test('a product is tied with the price it had', async () => {
  const { server, read, write } = await start()
  const was = await read('leads', 10)
  const { price_id } = was.elements[0]!
  await write(
    'leads',
    { ...was, elements: [...was.elements, { id: 711, catalog_id: 700, quantity: 3, price_id }] },
    was,
  )
  expect(server.requests.findLast((one) => one.path.endsWith('/10/link'))!.body).toEqual([
    { to_entity_id: 711, to_entity_type: 'catalog_elements', metadata: { catalog_id: 700, quantity: 3, price_id } },
  ])
})

test('ties go by 250, each step by itself, and the first failure is told', async () => {
  const { server, read, write, products } = await start()
  const was = await read('leads', 10)
  const elements = MANY.map((id) => ({ id, catalog_id: 700, quantity: 1 }))
  /* amo refuses a request with a contact that is not there, although it makes the other ties of it. */
  const wanted = { ...was, name: 'Won', contacts: [1, 999_999], elements: [...was.elements, ...elements] }
  const failure = await refusalOf(write('leads', wanted, was))
  expect(failure.operation).toBe('POST /api/v4/leads/{id}/link')
  expect(failure.kind).not.toBe('unknown_outcome')
  expect(server.requests.filter((one) => one.path.endsWith('/10/link'))).toHaveLength(2)
  /* One request over 250 ties would have been refused whole. The patch came after the refusal. */
  expect(products()).toHaveLength(261)
  expect(server.world.leads.get(10)!.name).toBe('Won')
})

test('what a merge should leave: several options and phones united, a company has none, the main contact stays', () => {
  const card = (id: number, more: Partial<CardSnapshot>): CardSnapshot => ({
    id,
    name: `card ${id}`,
    responsible_user_id: 1,
    fields: [],
    tags: [],
    contacts: [],
    companies: [],
    leads: [],
    customers: [],
    elements: [],
    files: [],
    ...more,
  })
  const phones = (value: string) => field(9, 'multitext', { value, enum_id: 1 })
  const first = card(1, {
    fields: [field(501, 'multiselect', { enum_id: 1 }), phones('111'), field(500, 'text', { value: 'one' })],
    companies: [30],
    main_contact: 5,
  })
  const second = card(2, {
    fields: [field(501, 'multiselect', { enum_id: 2 }), phones('222'), field(500, 'text', { value: 'two' })],
    companies: [31],
    main_contact: 6,
  })
  const deal = expectedCard('leads', [first, second], {})
  expect([501, 9, 500].map((id) => valuesOf(deal, id))).toEqual([[1, 2], [1, 1], ['one']])
  expect(deal.fields.find((one) => one.field_id === 9)!.values.map((value) => value.value)).toEqual(['111', '222'])
  expect(deal).toMatchObject({ companies: [30], main_contact: 5 })
  expect(expectedCard('companies', [first, second], {}).companies).toEqual([])
})
