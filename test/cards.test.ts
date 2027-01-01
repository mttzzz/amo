import { afterEach, expect, test } from 'bun:test'

import type { AmoOptions, Lead, Page } from '../src/index.ts'
import { type AmoServer, type Seed, startAmo } from '../src/test/index.ts'
import { clientOf, refusalOf } from './support.ts'

/* MANY CARDS AT ONCE, THE FILTERS OF THEIR LISTS, THE NAMES OF PEOPLE, TAGS: what a sync or a form relies on. */

const servers: AmoServer[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

async function start(seed: Seed = {}, options: Partial<AmoOptions> = {}) {
  const server = await startAmo(seed)
  servers.push(server)
  return { server, amo: clientOf({ fetch: server.fetch, ...options }) }
}

const AT = 1_800_000_000
const idsOf = async (pages: AsyncIterable<Page<Pick<Lead, 'id'>>>): Promise<number[]> => {
  const ids: number[] = []
  for await (const { items } of pages) ids.push(...items.map(({ id }) => id))
  return ids
}

const FIELDS: Seed['fields'] = {
  leads: [
    { id: 501, type: 'text', name: 'Source' },
    { id: 502, type: 'numeric', name: 'Area' },
    { id: 503, type: 'date_time', name: 'Visit' },
    { id: 504, type: 'checkbox', name: 'Vip' },
    {
      id: 505,
      type: 'select',
      name: 'Color',
      enums: [
        { id: 1, value: 'Red' },
        { id: 2, value: 'Blue' },
      ],
    },
    { id: 506, type: 'birthday', name: 'Born' },
  ],
}
const value = (field_id: number, ...values: unknown[]) => ({ field_id, values: values.map((one) => ({ value: one })) })

/* One deal per thing the filters have to tell apart; 14 is closed, 15 lies among the incoming requests. */
const DEALS: Seed = {
  fields: FIELDS,
  leads: [
    {
      id: 11,
      price: 100,
      custom_fields_values: [value(501, 'alpha'), value(502, 10), value(503, AT), value(504, true), value(505, 'Red')],
    },
    { id: 12, price: 200, custom_fields_values: [value(501, 'alpha beta'), value(502, 20), value(503, AT + 1)] },
    { id: 13, price: 300, custom_fields_values: [value(501, 'beta'), value(503, AT - 1), value(505, 'Blue')] },
    { id: 14, status_id: 142, custom_fields_values: [value(501, 'alpha'), value(503, AT + 2)] },
    { id: 15, status_id: 101, custom_fields_values: [value(501, 'alpha')] },
  ],
}

test('new cards come back in the order given, and one bad among them creates none', async () => {
  const { server, amo } = await start()
  const made = await amo.leads.createMany([{ name: 'First' }, { name: 'Second' }])
  expect(made.map(({ id }) => server.world.leads.get(id)?.name)).toEqual(['First', 'Second'])

  const refused = await refusalOf(amo.contacts.createMany([{ name: 'Fine' }, { name: 'Bad', fields: { 999: 'x' } }]))
  expect(refused.faults).toEqual([{ path: '1.fields.999', code: 'unknown_field' }])
  expect(server.world.contacts.size).toBe(0)
  const tooMany = await refusalOf(amo.leads.createMany(Array.from({ length: 251 }, () => ({}))))
  expect(tooMany.faults).toEqual([{ path: '', code: 'too_many', max: 250 }])
})

test('several changes: what is not there is told, what names no change is not sent', async () => {
  const { server, amo } = await start(DEALS)
  const told = await amo.leads.updateMany([{ id: 999, price: 1 }, { id: 11, price: 111 }, { id: 15 }, { id: 888 }])
  expect(told.map(({ id, outcome }) => [id, outcome])).toEqual([
    [999, 'missing'],
    [11, 'written'],
    [15, 'nothing'],
    [888, 'nothing'],
  ])
  expect(server.world.leads.get(11)?.price).toBe(111)
  /* Any change of a deal among the incoming requests accepts it. */
  expect(server.world.leads.get(15)?.status_id).toBe(101)
})

test('one part of a person’s name alone is refused: amo would empty the other', async () => {
  const { server, amo } = await start({ contacts: [{ id: 5, first_name: 'Ann', last_name: 'Lee' }] })
  const refused = await refusalOf(amo.contacts.update(5, { last_name: 'Ray' }))
  expect(refused.faults).toEqual([{ path: 'first_name', code: 'both_names' }])
  const both = await refusalOf(amo.contacts.updateMany([{ id: 5, name: 'Bo', first_name: 'B', last_name: 'O' }]))
  expect(both.faults).toEqual([{ path: '0.name', code: 'name_or_parts' }])

  await amo.contacts.update(5, { first_name: null, last_name: 'Ray' })
  expect(server.world.contacts.get(5)).toMatchObject({ first_name: '', last_name: 'Ray', name: 'Ray' })
})

test('a phone is added beside those that are there, and one that is there is not sent again', async () => {
  const { server, amo } = await start({
    contacts: [{ id: 5, custom_fields_values: [{ field_code: 'PHONE', values: [{ value: '+375 29 000-00-01' }] }] }],
  })
  const phones = async () => (await amo.contacts.get(5))?.custom_fields_values?.[0]?.values.map((one) => one.value)

  expect(await amo.contacts.addValues(5, { PHONE: ['375290000001', '375290000002'] })).toMatchObject({ id: 5 })
  expect(await phones()).toEqual(['+375 29 000-00-01', '375290000002'])
  const sent = server.requests.length
  expect(await amo.contacts.addValues(5, { PHONE: '+375290000002' })).toBeNull()
  expect(server.requests.slice(sent).filter(({ method }) => method === 'PATCH')).toEqual([])

  expect((await refusalOf(amo.contacts.addValues(5, { POSITION: 'Boss' }))).faults[0]?.code).toBe('not_several')
  expect((await refusalOf(amo.contacts.addValues(6, { PHONE: '1' }))).kind).toBe('not_found')
})

test('several deals with their contacts: each is told whose it is, though amo tells it wrongly', async () => {
  const { server, amo } = await start({ contacts: [{ id: 5 }, { id: 6 }], companies: [{ id: 7 }] })
  const made = await amo.leads.createComplexMany([
    { lead: { name: 'A' } },
    { lead: { name: 'B' }, contact: { name: 'New' } },
    { lead: { name: 'C' }, contact: { id: 5 }, company: { id: 7 } },
    { lead: { name: 'D' }, contact: { id: 6 }, company: { name: 'Firm' } },
  ])
  const linked = await amo.leads.linksOf(
    made.map(({ id }) => id),
    { to_entity_type: 'contacts' },
  )
  expect(made.map(({ id, contact_id }) => [server.world.leads.get(id)?.name, contact_id])).toEqual([
    ['A', null],
    ['B', linked.get(made[1]!.id)?.[0]?.to_entity_id ?? -1],
    ['C', 5],
    ['D', 6],
  ])
  expect(made.map(({ company_id }) => company_id !== null)).toEqual([false, false, true, true])

  const one = { lead: {} }
  const tooMany = await refusalOf(amo.leads.createComplexMany(Array.from({ length: 51 }, () => one)))
  expect(tooMany.faults).toEqual([{ path: '', code: 'too_many', max: 50 }])
})

test('the metadata of a form puts the deal among the incoming requests', async () => {
  const { server, amo } = await start()
  const metadata = {
    category: 'forms',
    form_id: '1',
    form_name: 'Form',
    form_page: 'https://example.com',
    form_sent_at: AT,
  } as const
  const made = await amo.leads.createComplex({ lead: { status_id: 102 }, contact: { name: 'Who' }, metadata })
  expect(server.world.leads.get(made.id)?.status_id).toBe(101)
  expect([...server.world.unsorted.values()].map(({ category }) => category)).toEqual(['forms'])

  const fields = Object.fromEntries(Array.from({ length: 41 }, (_, index) => [index, 'x']))
  const tooMany = await refusalOf(amo.leads.createComplex({ lead: { fields } }))
  expect(tooMany.faults).toContainEqual({ path: 'lead.fields', code: 'too_many' })
})

test('deals are filtered by their pipeline and by when they were closed; a lost one names its reason when asked', async () => {
  const { amo } = await start({
    lossReasons: [{ id: 800, name: 'Price' }],
    leads: [
      { id: 11, status_id: 143, closed_at: AT, loss_reason_id: 800 },
      { id: 12, status_id: 142, closed_at: AT + 100 },
      { id: 13 },
    ],
  })
  expect(await idsOf(amo.leads.pages({ closed: { from: AT, to: AT } }))).toEqual([11])
  expect(await idsOf(amo.leads.pages({ pipeline_id: 100 }))).toEqual([11, 12, 13])
  expect(await idsOf(amo.leads.pages({ pipeline_id: 999 }))).toEqual([])
  const lost = await amo.leads.get(11, { with: ['loss_reason'] })
  expect(lost?._embedded.loss_reason).toMatchObject([{ id: 800 }])
})

test('contacts and companies bring their buyers and list elements when asked, empty ones too', async () => {
  const { amo } = await start({ contacts: [{ id: 20 }], companies: [{ id: 30 }] })
  const contact = await amo.contacts.get(20, { with: ['customers', 'catalog_elements'] })
  expect(contact?._embedded).toMatchObject({ customers: [], catalog_elements: [] })
  const company = await amo.companies.get(30, { with: ['customers', 'contacts'] })
  expect(company?._embedded).toMatchObject({ customers: [], contacts: [] })
})

test('filters amo takes from anybody: whole names, ranges of sums, pairs of stages', async () => {
  const { amo } = await start({
    leads: [
      { id: 11, name: 'Alpha', price: 100 },
      { id: 12, name: 'Alpha two', price: 200 },
      { id: 13, name: 'ALPHA', price: 300, status_id: 101 },
    ],
  })
  expect(await idsOf(amo.leads.pages({ name: 'alpha' }))).toEqual([11])
  expect(await idsOf(amo.leads.pages({ price: { from: 100, to: 200 } }))).toEqual([11, 12])
  /* A stage of the incoming requests is the only way to them in a list. */
  expect(await idsOf(amo.leads.pages({ statuses: [{ pipeline_id: 100, status_id: 101 }] }))).toEqual([13])
  /* Nobody named is nobody found, not everybody. */
  expect(await idsOf(amo.leads.pages({ statuses: [] }))).toEqual([])
  expect(await idsOf(amo.leads.pages({ id: [] }))).toEqual([])
  expect(await idsOf(amo.leads.pages({ price: 200, direction: 'desc' }))).toEqual([12])
})

test('a misspelt filter is an error, and so is a field amo cannot filter by: before anything is asked', async () => {
  const { server, amo } = await start(DEALS)
  const asked = () => server.requests.filter(({ path }) => path === '/api/v4/leads' || path.startsWith('/ajax'))
  const misspelt = idsOf(amo.leads.pages({ responsibleUserId: 1 } as object))
  expect((await refusalOf(misspelt)).kind).toBe('invalid')
  const faults = await refusalOf(idsOf(amo.leads.pages({ fields: { 506: 'x', 999: 'y', 505: 'Pink' } })))
  expect(faults.faults.map(({ path, code }) => `${path} ${code}`)).toEqual([
    'fields.505 no_such_option',
    'fields.506 not_filterable',
    'fields.999 unknown_field',
  ])
  expect(asked()).toEqual([])
})

/* Every question asked of an account with the paid filter and of one without it: the answers must not differ. */
for (const isPaid of [true, false]) {
  const way = isPaid ? 'with the paid filter' : 'without the paid filter'
  const startDeals = () => start({ ...DEALS, account: { is_api_filter_enabled: isPaid } })

  test(`custom fields ${way}: texts, numbers, options, checkboxes, all of them at once`, async () => {
    const { server, amo } = await startDeals()
    /* The whole text whatever its case; several are any of them. The closed deal counts, the incoming one does not. */
    expect(await idsOf(amo.leads.pages({ fields: { 501: 'ALPHA' } }))).toEqual([11, 14])
    expect(await idsOf(amo.leads.pages({ fields: { 501: ['alpha', 'beta'] } }))).toEqual([11, 13, 14])
    expect(await idsOf(amo.leads.pages({ fields: { 502: 20 } }))).toEqual([12])
    expect(await idsOf(amo.leads.pages({ fields: { 502: [10, 20] } }))).toEqual([11, 12])
    expect(await idsOf(amo.leads.pages({ fields: { 502: { to: 15 } } }))).toEqual([11])
    expect(await idsOf(amo.leads.pages({ fields: { 505: ['Red', { enum_id: 2 }] } }))).toEqual([11, 13])
    expect(await idsOf(amo.leads.pages({ fields: { 504: true } }))).toEqual([11])
    expect(await idsOf(amo.leads.pages({ fields: { 501: 'alpha', 502: { from: 5 } } }))).toEqual([11])
    expect(await idsOf(amo.leads.pages({ fields: { 501: 'alpha' }, price: 100, direction: 'desc' }))).toEqual([11])
    expect(await idsOf(amo.leads.pages({ fields: { 501: [] } }))).toEqual([])
    /* Among the incoming requests only by their stage. */
    const incoming = { fields: { 501: 'alpha' }, statuses: [{ pipeline_id: 100, status_id: 101 }] }
    expect(await idsOf(amo.leads.pages(incoming))).toEqual([15])
    expect(server.requests.some(({ path }) => path.startsWith('/ajax'))).toBe(!isPaid)
    /* A checkbox that is off the paid filter has not been seen to find: the page is asked in both accounts. */
    expect(await idsOf(amo.leads.pages({ fields: { 504: false } }))).toEqual([12, 13, 14])
  })

  test(`custom fields ${way}: both ends of a range of moments are included`, async () => {
    const { amo } = await startDeals()
    expect(await idsOf(amo.leads.pages({ fields: { 503: { from: AT, to: AT + 1 } } }))).toEqual([11, 12])
    expect(await idsOf(amo.leads.pages({ fields: { 503: { to: AT - 1 } } }))).toEqual([13])
    expect(await idsOf(amo.leads.pages({ fields: { 503: { from: AT + 2 } } }))).toEqual([14])
  })
}

test('a package that has run out since the account was asked is met by the page, and remembered', async () => {
  const { server, amo } = await start({ ...DEALS, account: { is_api_filter_enabled: true } })
  expect(await idsOf(amo.leads.pages({ fields: { 501: 'beta' } }))).toEqual([13])
  server.world.account.is_api_filter_enabled = false
  expect(await idsOf(amo.leads.pages({ fields: { 501: 'beta' } }))).toEqual([13])
  expect((await amo.directory.account()).is_api_filter_enabled).toBe(false)
})

test('the page names more cards than one request reads: all come, in the order asked', async () => {
  const leads = Array.from({ length: 620 }, (_, index) => ({
    id: index + 1,
    created_at: AT - (index % 3),
    custom_fields_values: [value(501, index % 5 === 0 ? 'other' : 'bulk')],
  }))
  const { amo } = await start({ fields: FIELDS, leads })
  const found = await idsOf(amo.leads.pages({ fields: { 501: 'bulk' } }))
  expect(found).toEqual(leads.filter((_, index) => index % 5 !== 0).map(({ id }) => id))
  const newestLast = await idsOf(amo.leads.pages({ fields: { 501: 'bulk' }, order: 'created_at' }))
  expect(newestLast.slice(0, 3)).toEqual([3, 9, 12])
  expect(newestLast).toHaveLength(found.length)
})

test('contacts are filtered by their fields too, and a phone by the whole of it', async () => {
  const contact = (id: number, phone: string) => ({
    id,
    custom_fields_values: [{ field_code: 'PHONE', values: [{ value: phone }] }],
  })
  const { amo } = await start({
    contacts: [contact(5, '375290000001'), contact(6, '375290000002')],
    companies: [contact(7, '375290000001')],
  })
  expect(await idsOf(amo.contacts.pages({ fields: { PHONE: '375290000001' } }))).toEqual([5])
  expect(await idsOf(amo.companies.pages({ fields: { PHONE: '375290000001' } }))).toEqual([7])
  expect(await idsOf(amo.contacts.pages({ fields: { PHONE: '00001' } }))).toEqual([])
})

test('a phone finds who has it, in any spelling, and nobody whom the search merely brings along', async () => {
  const contact = (id: number, name: string, phone: string) => ({
    id,
    name,
    custom_fields_values: [{ field_code: 'PHONE', values: [{ value: phone }] }],
  })
  const { amo } = await start({
    contacts: [contact(5, 'Order 290000001', '+375 29 000-00-99'), contact(6, 'Ann', '80290000001')],
    companies: [{ ...contact(7, 'Ann and Co', '80290000001'), _embedded: { contacts: [{ id: 6 }] } }],
    leads: [{ id: 11, _embedded: { contacts: [{ id: 6 }] } }],
  })
  expect((await amo.contacts.byPhone('+375 29 000-00-01')).map(({ id }) => id)).toEqual([6])
  expect((await refusalOf(amo.contacts.byPhone('000001'))).faults).toEqual([{ path: 'phone', code: 'too_short' }])
  /* What `with` names comes with them, and is typed as there. */
  const [person] = await amo.contacts.byPhone('80290000001', { with: ['leads'] })
  expect(person?._embedded.leads.map(({ id }) => id)).toEqual([11])
  const [firm] = await amo.companies.byPhone('80290000001', { with: ['leads', 'contacts'] })
  expect(firm?._embedded.contacts.map(({ id }) => id)).toEqual([6])
})

test('the bin tells what was deleted, and nothing else of it', async () => {
  const { server, amo } = await start({ leads: [{ id: 11 }, { id: 12 }], contacts: [{ id: 5 }] })
  Object.assign(server.world.leads.get(11)!, { is_deleted: true, updated_at: AT })
  Object.assign(server.world.contacts.get(5)!, { is_deleted: true })
  const deleted = []
  for await (const { items } of amo.leads.deleted()) deleted.push(...items)
  expect(deleted).toEqual([{ id: 11, updated_at: AT, updated_by: 1 }])
  for await (const { items } of amo.contacts.deleted({ id: [5] })) {
    expect(items).toEqual([{ id: 5, updated_at: null, updated_by: null }])
  }
  expect(await idsOf(amo.leads.deleted({ updated: { from: AT + 10 } }))).toEqual([])
})

test('contacts and companies that lie whole in the bin are told from living ones by the ordinary list', async () => {
  const seed = [{ id: 5 }, { id: 6 }, { id: 7 }]
  const { server, amo } = await start({ contacts: seed, companies: seed.map(({ id }) => ({ id: id + 10 })) })
  const isGone = { is_deleted: true, updated_at: AT }
  for (const id of [5, 6]) Object.assign(server.world.contacts.get(id)!, isGone)
  Object.assign(server.world.companies.get(15)!, isGone)
  server.trap('whole_bin')
  const gone = { updated_at: AT, updated_by: server.world.contacts.get(5)!.updated_by }
  for await (const { items } of amo.contacts.deleted()) {
    expect(items).toEqual([
      { id: 5, ...gone },
      { id: 6, ...gone },
    ])
  }
  for await (const { items } of amo.companies.deleted({ id: [15] })) expect(items).toEqual([{ id: 15, ...gone }])
  expect(server.requests.map(({ query }) => query.some((pair) => pair[1] === 'only_deleted'))).toEqual([
    true,
    false,
    true,
    false,
  ])
})

test('tags: one name is one tag, colours belong to deals, contacts and companies share a list', async () => {
  const { server, amo } = await start()
  const deals = amo.tags('leads')
  const [first, again, emoji] = await deals.createMany([{ name: 'Vip', color: 'DDEBB5' }, 'Vip', 'a😀b'])
  expect(first).toMatchObject({ name: 'Vip', color: 'DDEBB5' })
  expect(again?.id).toBe(first!.id)
  expect(emoji?.name).toBe('ab')
  /* What is there is answered as it is. */
  expect(await deals.create({ name: 'Vip', color: 'FF8F92' })).toMatchObject({ id: first!.id, color: 'DDEBB5' })

  const contact = await amo.tags('contacts').create('Old')
  expect((await amo.tags('companies').create('Old')).id).toBe(contact.id)
  expect(await idsOf(deals.pages({ name: 'vip' }))).toEqual([first!.id])
  expect(await idsOf(deals.pages({ query: 'i' }))).toEqual([first!.id])
  for (const path of ['query', 'name']) {
    expect((await refusalOf((async () => idsOf(deals.pages({ [path]: '0' })))())).faults).toEqual([
      { path, code: 'too_short' },
    ])
  }
  expect(await idsOf(deals.pages({ id: [first!.id] }))).toEqual([first!.id])

  const refused = await refusalOf(amo.tags('contacts').createMany([{ name: 'x', color: 'DDEBB5' }, ' ']))
  expect(refused.faults.map(({ path, code }) => `${path} ${code}`)).toEqual(['0.color not_for_these', '1.name empty'])
  expect(server.world.tags.contacts).toHaveLength(1)
})
