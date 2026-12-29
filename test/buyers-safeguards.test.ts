import { afterEach, expect, test } from 'bun:test'

import { type Amo, type AmoFetch, type AmoOptions, fieldValue, fieldValues } from '../src/index.ts'
import { createPrivate } from '../src/private/index.ts'
import { type AmoServer, type Seed, startAmo } from '../src/test/index.ts'
import { clientOf, json, refusalOf } from './support.ts'

/* WHAT GUARDS MONEY AND DATA IN BUYERS, PURCHASES, LISTS AND AGENTS: each case fails when its safeguard is taken out. */

const servers: AmoServer[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

async function start(seed: Seed = {}, options: Partial<AmoOptions> = {}) {
  const server = await startAmo(seed)
  servers.push(server)
  return { server, amo: clientOf({ fetch: server.fetch, ...options }) }
}

const writes = (server: AmoServer) => server.requests.filter((request) => request.method !== 'GET')

async function itemsOf<T>(pages: AsyncGenerator<{ items: T[] }>): Promise<T[]> {
  const found: T[] = []
  for await (const { items } of pages) found.push(...items)
  return found
}
const idsOf = async (pages: AsyncGenerator<{ items: { id: number }[] }>) => (await itemsOf(pages)).map(({ id }) => id)

/* A client whose requests or answers are bent on the way. */
function bent(server: AmoServer, bend: (url: URL, init: RequestInit) => Response | undefined): Amo {
  const fetch: AmoFetch = async (address, init) => {
    const url = new URL(address)
    return bend(url, init) ?? server.fetch(url.href, init)
  }
  return clientOf({ fetch })
}

const BUYERS: Seed = {
  account: { customers_mode: 'segments' },
  users: [{ id: 1, rights: { is_admin: true } }, { id: 2 }],
  contacts: [{ id: 5 }, { id: 6 }],
  customers: [
    { id: 10, name: 'Ann', responsible_user_id: 1, next_price: 5, next_date: 1_800_000_000, created_at: 1_700_000_000 },
    {
      id: 11,
      name: 'Bob',
      responsible_user_id: 2,
      next_price: 50,
      next_date: 1_900_000_000,
      created_at: 1_750_000_000,
    },
  ],
  catalogs: [
    { id: 30, type: 'invoices' },
    { id: 31, type: 'products' },
  ],
  catalogElements: [
    { id: 41, catalog_id: 31, name: 'Chair' },
    { id: 42, catalog_id: 31, name: 'Table' },
  ],
}

/* MONEY. */

test('points and purchases that amo would bend or count wrong are refused before anything is sent', async () => {
  const { server, amo } = await start(BUYERS)
  const { customers } = amo
  const purchases = customers.transactions.of(10)
  const bad = [
    customers.bonusPoints(10, { earn: 1, redeem: 1 }),
    customers.bonusPoints(10, { earn: 0 }),
    customers.bonusPoints(10, { redeem: -1 }),
    customers.bonusPoints(10, { earn: 0.5 }),
    purchases.add({ price: 1.5 }),
    purchases.add({ price: -1 }),
    purchases.add({ price: 1, completed_at: 1_700_000_000_000 }),
    purchases.add({ price: 1, next_price: 1.5 }),
    purchases.add({ price: 1, catalog_elements: [{ id: 41, catalog_id: 31 } as never] }),
    purchases.add({ price: 1, catalog_elements: [{ id: 41, quantity: 1 } as never] }),
    purchases.add({ price: 1, catalog_elements: [{ id: 41, catalog_id: 31, quantity: 0 }] }),
  ]
  expect((await Promise.all(bad.map(refusalOf))).map(({ kind }) => kind)).toEqual(bad.map(() => 'invalid'))
  expect(writes(server)).toEqual([])
})

test('every bad purchase of several is named, and none is sent', async () => {
  const { server, amo } = await start(BUYERS)
  const refused = await refusalOf(amo.customers.transactions.of(10).addMany([{ price: -1 }, { price: 2.5 }]))
  expect(refused.faults.map(({ path }) => path)).toEqual(['0.price', '1.price'])
  expect(writes(server)).toEqual([])
})

test('a purchase carries the list and quantity of its elements, and asks for points only when told to', async () => {
  const { server, amo } = await start(BUYERS)
  const purchases = amo.customers.transactions.of(10)
  await purchases.add({ price: 7, catalog_elements: [{ id: 41, catalog_id: 31, quantity: 2 }] }, { accrueBonus: false })
  expect(writes(server).at(-1)?.body).toEqual([
    { price: 7, _embedded: { catalog_elements: [{ id: 41, metadata: { catalog_id: 31, quantity: 2 } }] } },
  ])
  expect(writes(server).at(-1)?.query).toEqual([])
  await purchases.add({ price: 7 }, { accrueBonus: true })
  expect(writes(server).at(-1)?.query).toEqual([['accrue_bonus', 'true']])
})

test('a line of an invoice needs its price, quantity and a discount amo knows, and no key of its own', async () => {
  const { server, amo } = await start(BUYERS)
  const invoices = amo.catalogs.elements(30)
  const line = (of: object) => invoices.create({ name: 'N', fields: { BILL_STATUS: 'Created', ITEMS: [of as never] } })
  const bad = [
    line({ quantity: 1 }),
    line({ unit_price: 1 }),
    line({ unit_price: '1,5', quantity: 1 }),
    line({ unit_price: 1, quantity: 1, discount: { type: 'other', value: 1 } }),
    line({ unit_price: 1, quantity: 1, vat: 20 }),
    line({ unit_price: 1, quantity: 1, vat_rate_value: -1 }),
  ]
  const refused = await Promise.all(bad.map(refusalOf))
  expect(refused.map(({ kind }) => kind)).toEqual(bad.map(() => 'invalid'))
  expect(refused[0]?.faults.map(({ path }) => path)).toEqual(['fields.ITEMS.0.unit_price'])
  expect(writes(server)).toEqual([])
})

test('a line read from an invoice is written back whole: VAT and points are not lost, the sum stays the caller’s', async () => {
  const { amo } = await start(BUYERS)
  const invoices = amo.catalogs.elements(30)
  const { id } = await invoices.create({
    name: 'N',
    fields: {
      BILL_STATUS: 'Created',
      BILL_VAT_TYPE: 'VAT on top',
      BILL_PRICE: 100,
      ITEMS: [{ unit_price: 100, quantity: 2, vat_rate_value: 20, bonus_points_per_purchase: 3 }],
    },
  })
  const read = await invoices.get(id)
  const [line] = fieldValues(read!, 'ITEMS')
  expect(line).toMatchObject({ vat_rate_value: 20, bonus_points_per_purchase: 3, total_sum: 240 })
  const again = await invoices.update(id, { fields: { ITEMS: fieldValues(read!, 'ITEMS') as never } })
  expect(fieldValues(again!, 'ITEMS')).toEqual([line])
  expect(fieldValue(again!, 'BILL_PRICE')).toBe('100')
})

/* A WRITE THAT IS HALF DONE. */

test('buyers that are made and not finished are an unknown outcome that names them, whatever stopped the rest', async () => {
  const { server, amo } = await start({ account: { customers_mode: 'periodicity' }, contacts: [{ id: 5 }] })
  const [, stage] = (await amo.customers.statuses.all()).filter(({ type }) => type === 0)
  const next_date = 4_000_000_000
  server.trap('unavailable', { on: 'PATCH /api/v4/customers' })
  const moved = await refusalOf(amo.customers.create({ name: 'Ann', next_date, status_id: stage!.id }))
  server.trap('lost_answer', { on: 'POST /api/v4/customers/link' })
  const tied = await refusalOf(amo.customers.create({ name: 'Bob', next_date, contacts: [5] }))
  const [ann, bob] = [...server.world.customers.keys()]
  expect([moved.kind, tied.kind]).toEqual(['unknown_outcome', 'unknown_outcome'])
  expect(moved.faults).toContainEqual({ path: 'id', code: String(ann) })
  expect(tied.faults).toContainEqual({ path: 'id', code: String(bob) })
})

test('a status amo refuses for a new buyer is not told as done', async () => {
  const { server } = await start({ account: { customers_mode: 'periodicity' } })
  const amo = bent(server, (url, init) => {
    if (init.method !== 'PATCH' || url.pathname !== '/api/v4/customers') return undefined
    const [{ id }] = JSON.parse(init.body as string) as [{ id: number }]
    const errors = { [id]: 'Not enough rights' }
    return json({ errors, title: 'Bad Request', status: 400, detail: 'Invalid request body' }, 400)
  })
  const [, stage] = (await amo.customers.statuses.all()).filter(({ type }) => type === 0)
  const refused = await refusalOf(amo.customers.create({ next_date: 4_000_000_000, status_id: stage!.id }))
  expect(refused.kind).toBe('unknown_outcome')
  expect(refused.faults.map(({ path }) => path)).toContain('id')
})

test('one named twice stays the main contact, ties go 250 a request, and a buyer with more is refused unmade', async () => {
  const contacts = Array.from({ length: 300 }, (_, index) => ({ id: 1000 + index }))
  const many = contacts.map(({ id }) => id)
  const { server, amo } = await start({ ...BUYERS, contacts })
  const { id } = await amo.customers.create({ contacts: [1000, 1001, 1000] })
  expect((await amo.customers.get(id, { with: ['contacts'] }))?._embedded.contacts).toEqual([
    { id: 1000, is_main: true },
    { id: 1001, is_main: false },
  ])
  await amo.customers.createMany([{ contacts: many.slice(0, 150) }, { contacts: many.slice(150) }])
  expect(writes(server).filter((request) => request.path.endsWith('/link'))).toHaveLength(3)
  const before = writes(server).length
  expect((await refusalOf(amo.customers.create({ contacts: many.slice(0, 251) }))).kind).toBe('invalid')
  expect(writes(server)).toHaveLength(before)
})

/* BUYERS OFF. */

const EVERYTHING = ({ customers, notes, tags }: Amo): [string, () => Promise<unknown>][] => [
  ['get', () => customers.get(1)],
  ['byIds', () => customers.byIds([1])],
  ['pages', () => itemsOf(customers.pages())],
  ['create', () => customers.create({ name: 'x' })],
  ['update', () => customers.update(1, { name: 'x' })],
  ['updateMany', () => customers.updateMany([{ id: 1, name: 'x' }])],
  ['link', () => customers.link(1, { contacts: [5] })],
  ['unlink', () => customers.unlink(1, { contacts: [5] })],
  ['links', () => customers.links(1)],
  ['linksOf', () => customers.linksOf([1])],
  ['linkMany', () => customers.linkMany([{ id: 1, contacts: [5] }])],
  ['unlinkMany', () => customers.unlinkMany([{ id: 1, contacts: [5] }])],
  ['notes.get', () => customers.notes(1).get(1)],
  ['notes.pages', () => itemsOf(customers.notes(1).pages())],
  ['notes.add', () => customers.notes(1).add({ note_type: 'common', params: { text: 'x' } })],
  ['notes of all', () => itemsOf(notes('customers').pages())],
  ['tags.pages', () => itemsOf(customers.tags.pages())],
  ['tags.create', () => customers.tags.create('x')],
  ['tags of all', () => itemsOf(tags('customers').pages())],
  ['subscribers', () => customers.subscribers(1)],
  ['bonusPoints', () => customers.bonusPoints(1, { earn: 1 })],
  ['purchases.add', () => customers.transactions.of(1).add({ price: 1 })],
  ['purchases.get', () => customers.transactions.of(1).get(1)],
  ['purchases.pages', () => itemsOf(customers.transactions.of(1).pages())],
  ['purchases.remove', () => customers.transactions.of(1).remove(1)],
  ['transactions.pages', () => itemsOf(customers.transactions.pages())],
  ['transactions.get', () => customers.transactions.get(1)],
  ['transactions.remove', () => customers.transactions.remove(1)],
  ['statuses.all', () => customers.statuses.all()],
  ['statuses.get', () => customers.statuses.get(1)],
  ['statuses.create', () => customers.statuses.create({ name: 'x', color: '#fffeb2' })],
  ['statuses.update', () => customers.statuses.update(1, { name: 'x' })],
  ['statuses.remove', () => customers.statuses.remove(1)],
  ['segments.all', () => customers.segments.all()],
  ['segments.get', () => customers.segments.get(1)],
  ['segments.create', () => customers.segments.create({ name: 'x' })],
  ['segments.update', () => customers.segments.update(1, { name: 'x' })],
  ['segments.remove', () => customers.segments.remove(1)],
]

test.each(['disabled', 'unavailable'])('while buyers are «%s» nothing of theirs is answered or sent', async (mode) => {
  const { server, amo } = await start({ account: { customers_mode: mode }, contacts: [{ id: 5 }] })
  const told: [string, string][] = []
  for (const [what, ask] of EVERYTHING(amo)) told.push([what, (await refusalOf(ask())).kind])
  expect(told.filter(([, kind]) => kind !== 'switched_off')).toEqual([])
  expect(writes(server)).toEqual([])
})

test('buyers switched over since the account was read are noticed, both ways', async () => {
  const { server, amo } = await start({ account: { customers_mode: 'periodicity' }, customers: [{ id: 10 }] })
  expect(await amo.customers.mode()).toBe('periodicity')
  server.world.account.customers_mode = 'disabled'
  /* amo answers with nothing: the account is asked anew. */
  expect((await refusalOf(itemsOf(amo.customers.tags.pages()))).kind).toBe('switched_off')
  server.world.account.customers_mode = 'periodicity'
  expect(await amo.customers.statuses.all()).not.toEqual([])
})

test('a status is not sent on what the account was, nor in the mode of segments', async () => {
  const { server, amo } = await start({ account: { customers_mode: 'periodicity' } })
  await amo.customers.mode()
  const create = () => refusalOf(amo.customers.statuses.create({ name: 'x', color: '#fffeb2' }))
  server.world.account.customers_mode = 'segments'
  expect((await create()).faults).toMatchObject([{ path: 'customers_mode' }])
  server.world.account.customers_mode = 'disabled'
  expect((await create()).faults).toMatchObject([{ path: 'customers' }])
  expect(writes(server)).toEqual([])
})

test('a purchase that amo answers with «no such card» says that buyers are off', async () => {
  const { server, amo } = await start({ account: { customers_mode: 'periodicity' }, customers: [{ id: 10 }] })
  await amo.customers.mode()
  server.world.account.customers_mode = 'disabled'
  expect((await refusalOf(amo.customers.transactions.of(10).add({ price: 1 }))).kind).toBe('switched_off')
})

test('an empty answer asks the account anew once in ten minutes, not on every page', async () => {
  const { server, amo } = await start({ account: { customers_mode: 'periodicity' } })
  const accounts = () => server.requests.filter((request) => request.path === '/api/v4/account').length
  await itemsOf(amo.customers.tags.pages())
  const asked = accounts()
  await itemsOf(amo.customers.tags.pages())
  await itemsOf(amo.customers.tags.pages())
  expect(accounts()).toBe(asked)
})

test('switching buyers is remembered at once, and amo not doing it is told', async () => {
  const { server, amo } = await start()
  expect(await amo.customers.mode()).toBe('disabled')
  await amo.customers.setMode('segments')
  expect(await amo.customers.mode()).toBe('segments')
  const deaf = bent(server, (url) =>
    url.pathname === '/api/v4/customers/mode' ? json({ mode: 'segments', is_enabled: true }) : undefined,
  )
  expect((await refusalOf(deaf.customers.setMode('periodicity'))).kind).toBe('unknown_outcome')
})

test('a function the plan lacks is not taken for an unpaid account', async () => {
  const { server, amo } = await start()
  server.trap('not_paid', { on: 'GET /api/v4/amma/agents' })
  expect((await refusalOf(amo.agents.all())).faults).toMatchObject([{ path: 'amma', code: 'switched_off' }])
  server.trap('not_paid', { on: 'PATCH /api/v4/customers/mode' })
  expect((await refusalOf(amo.customers.setMode('segments'))).faults).toMatchObject([{ path: 'customers' }])
  server.trap('not_paid')
  expect((await refusalOf(amo.agents.all())).kind).toBe('not_paid')
})

/* FILTERS. */

test('what amo is asked to filter by is checked in what it gives back', async () => {
  const { server, amo } = await start({
    ...BUYERS,
    customers: [
      { ...BUYERS.customers![0]!, status_id: 900, created_by: 1, custom_fields_values: [] },
      {
        ...BUYERS.customers![1]!,
        status_id: 901,
        created_by: 2,
        custom_fields_values: [{ field_id: 700, values: [{ value: 'red' }] }],
      },
    ] as never,
    customerStatuses: [{ id: 900 }, { id: 901 }],
    otherFields: { customers: [{ id: 700, name: 'Colour', type: 'text' }] },
  })
  server.trap('filters_ignored')
  const ids = async (options: Parameters<typeof amo.customers.pages>[0]) => idsOf(amo.customers.pages(options))
  expect(await ids({ id: [11] })).toEqual([11])
  expect(await ids({ name: 'bob' })).toEqual([11])
  expect(await ids({ status_id: 901 })).toEqual([11])
  expect(await ids({ created_by: 2 })).toEqual([11])
  expect(await ids({ created: { from: 1_740_000_000 } })).toEqual([11])
  expect(await ids({ next_date: { from: 1_850_000_000 } })).toEqual([11])
  expect(await ids({ next_price: 50 })).toEqual([11])
  expect(await ids({ next_price: { from: 10 } })).toEqual([11])
  expect(await ids({ fields: { 700: 'red' } })).toEqual([11])
})

test('what amo ignores for buyers is sorted out, and a nought of an author is no filter of amo’s', async () => {
  const { server, amo } = await start({
    ...BUYERS,
    customers: [
      { ...BUYERS.customers![0]!, updated_by: 1, updated_at: 1_700_000_000, created_by: 1 },
      { ...BUYERS.customers![1]!, updated_by: 2, updated_at: 1_750_000_000, created_by: 0 },
    ],
    tasks: [{ entity_type: 'customers', entity_id: 11, complete_till: 1_780_000_000 }],
  })
  const ids = async (options: Parameters<typeof amo.customers.pages>[0]) => idsOf(amo.customers.pages(options))
  expect(await ids({ responsible_user_id: 2 })).toEqual([11])
  expect(await ids({ updated_by: 2 })).toEqual([11])
  expect(await ids({ updated: { from: 1_740_000_000 } })).toEqual([11])
  expect(await ids({ closestTask: { to: 1_790_000_000 } })).toEqual([11])
  expect(await ids({ created_by: 0 })).toEqual([11])
  expect(server.requests.at(-1)?.query.map(([key]) => key)).not.toContain('filter[created_by][]')
  /* Borders of nothing ask nothing: nobody is left out for having no date. */
  expect(await ids({ closestTask: {}, next_date: { from: undefined } })).toEqual([11, 10])
})

test('buyers and elements refuse what cards refuse: two characters of a search, milliseconds, an empty name', async () => {
  const { server, amo } = await start(BUYERS)
  const refused = await Promise.all(
    [
      itemsOf(amo.customers.pages({ query: 'ab' })),
      itemsOf(amo.customers.pages({ updated: { from: 1_700_000_000_000 } })),
      itemsOf(amo.customers.pages({ closestTask: { to: 1_700_000_000_000 } })),
      itemsOf(amo.customers.pages({ name: '😀' })),
      (async () => itemsOf(amo.catalogs.elements(31).pages({ query: 'ab' })))(),
      (async () => itemsOf(amo.catalogs.elements(31).pages({ name: '😀' })))(),
    ].map(refusalOf),
  )
  expect(refused.map(({ faults }) => faults[0]?.code)).toEqual([
    'too_short',
    'not_seconds',
    'not_seconds',
    'empty',
    'too_short',
    'empty',
  ])
  expect(server.requests.filter((request) => /customers$|elements$/u.test(request.path))).toEqual([])
})

test('purchases and elements asked by id or name are checked too', async () => {
  const { server, amo } = await start({
    ...BUYERS,
    transactions: [
      { id: 60, customer_id: 10 },
      { id: 61, customer_id: 10 },
    ],
  })
  server.trap('filters_ignored')
  expect(await idsOf(amo.customers.transactions.pages({ id: [61] }))).toEqual([61])
  expect(await idsOf(amo.catalogs.elements(31).pages({ id: [42] }))).toEqual([42])
  expect(await idsOf(amo.catalogs.elements(31).pages({ name: 'chair' }))).toEqual([41])
})

/* WHAT CANNOT BE READ, AND WHAT WAS ASKED FOR AND IS NOT THERE. */

test('a buyer or an element that cannot be read fails byIds instead of passing for gone', async () => {
  const { server, amo } = await start(BUYERS)
  server.trap('bad_element')
  expect((await refusalOf(amo.customers.byIds([10, 11]))).kind).toBe('unavailable')
  expect((await refusalOf(amo.catalogs.elements(31).byIds([41, 42]))).kind).toBe('unavailable')
})

test('what amo was asked to add has to be there', async () => {
  const { server } = await start({
    ...BUYERS,
    catalogs: [
      { id: 30, type: 'invoices' },
      { id: 32, type: 'suppliers' },
    ],
    catalogElements: [
      { id: 50, catalog_id: 32 },
      {
        id: 51,
        catalog_id: 30,
        custom_fields_values: [{ field_code: 'SUPPLIER', values: [{ value: { entity_id: 50 } }] }],
      },
    ],
  })
  /* amo ignores a `with` it does not know: here every one is lost on the way. */
  const amo = bent(server, (url) => {
    /* The account is left as it is: without its own `with` nothing at all would be read. */
    if (url.pathname !== '/api/v4/account') url.searchParams.delete('with')
    return undefined
  })
  const invoices = amo.catalogs.elements(30)
  const asked = await Promise.all(
    [
      amo.customers.get(10, { with: ['contacts'] }),
      amo.customers.byIds([10], { with: ['companies'] }),
      invoices.get(51, { with: ['invoice_link'] }),
      invoices.get(51, { with: ['supplier_field_values'] }),
    ].map(refusalOf),
  )
  expect(asked.map(({ kind }) => kind)).toEqual(asked.map(() => 'unavailable'))
})

test('ties on a page of their own are not dropped in silence', async () => {
  const { server } = await start({ leads: [{ id: 1 }] })
  const next = { next: { href: 'https://example.amocrm.ru/api/v4/leads/1/links?page=2' } }
  const amo = bent(server, (url) =>
    url.pathname.endsWith('/links') ? json({ _links: next, _embedded: { links: [] } }) : undefined,
  )
  expect((await refusalOf(amo.leads.links(1))).faults).toMatchObject([{ code: 'more_pages' }])
})

/* WHAT IS REFUSED BEFORE ANYTHING IS SENT. */

test('an id that is none reaches no address', async () => {
  const { server, amo } = await start(BUYERS)
  const { customers, catalogs, agents } = amo
  const asked = [
    async () => customers.get(0),
    async () => customers.byIds([0]),
    async () => customers.update(0, { name: 'x' }),
    async () => customers.bonusPoints(0, { earn: 1 }),
    async () => customers.transactions.of(0),
    async () => customers.transactions.get(0),
    async () => customers.transactions.remove(0),
    async () => customers.transactions.of(10).get(0),
    async () => customers.statuses.get(0),
    async () => customers.statuses.update(0, { name: 'x' }),
    async () => customers.statuses.remove(0),
    async () => customers.segments.get(0),
    async () => customers.segments.update(0, { name: 'x' }),
    async () => customers.segments.remove(0),
    async () => catalogs.get(0),
    async () => catalogs.update(0, { name: 'x' }),
    async () => catalogs.elements(0),
    async () => catalogs.elements(31).get(0),
    async () => catalogs.elements(31).byIds([0]),
    async () => catalogs.elements(31).update(0, { name: 'x' }),
    async () => agents.get(''),
    async () => agents.update('', { name: 'x' }),
    async () => agents.remove(''),
  ]
  const refused = await Promise.all(asked.map((ask) => refusalOf(ask())))
  expect(refused.map(({ kind }) => kind)).toEqual(asked.map(() => 'invalid'))
  expect(server.requests.filter((request) => request.path !== '/api/v4/account')).toEqual([])
})

test('a key amo would swallow in silence is refused in every write', async () => {
  const { server, amo } = await start({
    ...BUYERS,
    otherFields: { 'catalog:31': [{ id: 950, name: 'Link', type: 'linked_entity', code: 'LINK' }] },
  })
  const { customers, catalogs, agents } = amo
  const lists = catalogs.elements(31)
  const agent = { name: 'a', description: 'b', system_prompt: 'c', mcp: { url: 'https://example.com/mcp' } }
  const odd = { odd: 1 } as object
  const field = (of: object) => lists.create({ name: 'x', fields: { LINK: of as never } })
  const bill = (code: string, value: object) =>
    catalogs.elements(30).create({ name: 'x', fields: { BILL_STATUS: 'Created', [code]: value as never } })
  const asked = [
    customers.create({ name: 'x', ...odd }),
    customers.update(10, odd),
    customers.update(10, { name: '🔥', next_price: 5 }),
    customers.transactions.of(10).add({ price: 1, ...odd }),
    customers.statuses.create({ name: 'x', color: '#fffeb2', ...odd }),
    customers.statuses.update(900, odd),
    customers.segments.create({ name: 'x', ...odd }),
    customers.segments.update(900, odd),
    catalogs.create({ name: 'x', ...odd }),
    catalogs.update(31, odd),
    lists.create({ name: 'x', ...odd }),
    lists.update(41, odd),
    agents.create({ ...agent, ...odd }),
    agents.update('a', odd),
    agents.create({ ...agent, mcp: { ...agent.mcp, ...odd } }),
    bill('SUPPLIER', { entity_id: 1, ...odd }),
    bill('PAYER', { name: 'x', ...odd }),
    bill('ITEMS', { unit_price: 1, quantity: 1, ...odd }),
    field({ entity_id: 5, entity_type: 'contacts', ...odd }),
  ]
  const reading = [
    (async () => itemsOf(customers.pages(odd)))(),
    (async () => itemsOf(lists.pages(odd)))(),
    itemsOf(customers.transactions.pages(odd)),
    itemsOf(customers.transactions.of(10).pages(odd)),
  ]
  const refused = await Promise.all([...asked, ...reading].map(refusalOf))
  expect(refused.flatMap((one, place) => (one.kind === 'invalid' ? [] : [`${place} ${one.kind}`]))).toEqual([])
  const kommo = clientOf({ origin: 'https://example.kommo.com', fetch: server.fetch })
  const source = { name: 'x', lang: 'en', text: 'ten letters', available_functions: ['agent'] } as const
  expect((await refusalOf(kommo.ai.addText({ ...source, available_functions: ['agent'], ...odd }))).kind).toBe(
    'invalid',
  )
  expect(writes(server)).toEqual([])
})

test('nothing named is nothing sent, tags are added and taken off, the last segment cannot be taken off', async () => {
  const { server, amo } = await start(BUYERS)
  const { customers, catalogs } = amo
  expect([
    await customers.update(10, {}),
    await catalogs.update(31, {}),
    await catalogs.elements(31).update(41, {}),
    await amo.agents.update('a', {}),
  ]).toEqual([null, null, null, null])
  expect((await refusalOf(customers.update(10, { segments: [] }))).kind).toBe('invalid')
  expect((await refusalOf(customers.update(10, { tags: { add: ['x'.repeat(256)] } }))).kind).toBe('invalid')
  expect(writes(server)).toEqual([])
  await customers.update(10, { tags: { add: ['new'], remove: ['old'] } })
  expect(writes(server).at(-1)?.body).toEqual({ tags_to_add: [{ name: 'new' }], tags_to_delete: [{ name: 'old' }] })
})

test('a status named by emoji alone is refused when it is made, as when it is changed', async () => {
  const { server, amo } = await start({ account: { customers_mode: 'periodicity' } })
  expect((await refusalOf(amo.customers.statuses.create({ name: '😀', color: '#fffeb2' }))).kind).toBe('invalid')
  expect(writes(server)).toEqual([])
})

test('a fault of amo’s about one of a list is named by its place, though it is the only one', async () => {
  const { server, amo } = await start(BUYERS)
  const buyer = await refusalOf(amo.customers.updateMany([{ id: 10, status_id: 999 }]))
  expect(buyer.faults.map(({ path }) => path)).toEqual(['0.status_id'])
  /* A fault of amo's own for the one element that was sent. */
  const errors = [{ code: 'NotSupportedChoice', path: 'name', detail: 'No.' }]
  const refusing = bent(server, (url, init) =>
    init.method === 'PATCH' && url.pathname.endsWith('/elements')
      ? json({ 'validation-errors': [{ request_id: '0', errors }], status: 400 }, 400)
      : undefined,
  )
  const element = await refusalOf(refusing.catalogs.elements(31).updateMany([{ id: 41, name: 'x' }]))
  expect(element.faults.map(({ path }) => path)).toEqual(['0.name'])
  const agent = await refusalOf(amo.agents.createMany([{ name: 'a' }, {}] as never))
  expect(agent.faults.map(({ path }) => path.split('.')[0])).toContain('1')
})

test('Kommo’s AI is asked for a Kommo account alone, at its own host', async () => {
  const { server, amo } = await start()
  const source = { name: 'x', lang: 'en', text: 'ten letters', available_functions: ['agent'] } as const
  const given = { ...source, available_functions: ['agent'] as [string] }
  expect((await refusalOf(amo.ai.addText(given as never))).faults).toMatchObject([{ path: 'ai' }])
  expect((await refusalOf(amo.ai.importProducts())).kind).toBe('switched_off')
  expect(server.requests).toEqual([])
  const hosts: string[] = []
  const fetch: AmoFetch = async (address, init) => {
    hosts.push(new URL(address).hostname)
    return server.fetch(address, init)
  }
  await clientOf({ origin: 'https://example.kommo.com', fetch }).ai.importProducts()
  expect(hosts).toEqual(['airewriter.kommo.com'])
})

test('a chain of lists on a card is read, and written back as it was read', async () => {
  const { amo } = await start({
    leads: [{ id: 1 }],
    catalogs: [{ id: 30 }],
    catalogElements: [{ id: 31, catalog_id: 30 }],
    fields: { leads: [{ id: 800, name: 'Chain', type: 'chained_list' }] },
  })
  const chain = [{ catalog_id: 30, catalog_element_id: 31 }]
  await amo.leads.update(1, { fields: { 800: chain } })
  const lead = await amo.leads.get(1)
  expect(fieldValues(lead!, 800)).toEqual(chain)
  await amo.leads.update(1, { fields: { 800: fieldValues(lead!, 800) as never } })
  expect(fieldValues((await amo.leads.get(1))!, 800)).toEqual(chain)
})

test('a buyer with no date is read with none, not as a moment before the year one', async () => {
  const { amo } = await start({
    account: { customers_mode: 'segments' },
    customers: [{ id: 10, next_date: -62_169_990_616 }],
  })
  expect((await amo.customers.get(10))?.next_date).toBeNull()
})

test('a removal amo answers with a failure and does all the same is told by what is left, of buyers too', async () => {
  const { server, amo } = await start(BUYERS)
  server.trap('lost_answer', { on: 'POST /ajax/contacts/multiple/delete/' })
  expect(await createPrivate(amo).remove('contacts', [5])).toEqual([])
  expect(await amo.contacts.get(5)).toBeNull()
})

test('a payer, a linked entity, a legal entity and a file are written back as they were read', async () => {
  const uuid = '00000000-0000-4000-8000-000000000001'
  const { server, amo } = await start({
    catalogs: [{ id: 30, type: 'invoices' }, { id: 31 }],
    otherFields: {
      'catalog:31': [
        { id: 950, name: 'Link', type: 'linked_entity', code: 'LINK' },
        { id: 951, name: 'Company', type: 'legal_entity', code: 'LEGAL' },
        { id: 952, name: 'Offer', type: 'file', code: 'OFFER' },
      ],
    },
    contacts: [{ id: 5 }],
    drive: { files: [{ uuid, name: 'offer.pdf', content: 'bytes' }] },
  })
  const bills = amo.catalogs.elements(30)
  const goods = amo.catalogs.elements(31)
  const bill = await bills.create({
    name: 'Bill',
    fields: { BILL_STATUS: 'Created', PAYER: { entity_id: 5, entity_type: 'contacts' } },
  })
  const good = await goods.create({
    name: 'Good',
    fields: {
      LINK: { entity_id: 5, entity_type: 'contacts' },
      LEGAL: { name: 'Example Ltd', vat_id: '100000001' },
      OFFER: { file_uuid: uuid },
    },
  })
  const readOf = async (list: typeof bills, id: number, codes: string[]) => {
    const element = await list.get(id)
    return Object.fromEntries(codes.map((code) => [code, { ...(fieldValue(element!, code) as object) }]))
  }
  /* amo gives a `null` where there is nothing to say: a contact without a name, a link that is to no list. */
  const payer = await readOf(bills, bill.id, ['PAYER'])
  Object.assign(payer.PAYER!, { name: '' })
  const card = await readOf(goods, good.id, ['LINK', 'LEGAL', 'OFFER'])
  Object.assign(card.LINK!, { catalog_id: null })
  Object.assign(card.LEGAL!, { kpp: null })
  await bills.update(bill.id, { fields: payer as never })
  await goods.update(good.id, { fields: card as never })
  const sent = server.requests.at(-1)?.body as { custom_fields_values: { values: { value: object }[] }[] }
  const keys = sent.custom_fields_values.flatMap(({ values }) => values.flatMap(({ value }) => Object.keys(value)))
  expect(keys).toContain('file_uuid')
  expect(['is_deleted', 'kpp', 'catalog_id'].filter((key) => keys.includes(key))).toEqual([])
})
