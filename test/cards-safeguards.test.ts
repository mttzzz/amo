import { afterEach, expect, test } from 'bun:test'

import type { AmoOptions, Cache, Cached, Lead, ListOptions, Page } from '../src/index.ts'
import { type AmoServer, type Seed, startAmo } from '../src/test/index.ts'
import { clientOf, json, refusalOf } from './support.ts'

/* WHAT THE CARDS KEEP A CALLER FROM: each test is a way to lose a value, to accept a request nobody meant to accept, to
   name a stranger, to make a second deal or to take a part of a list for the whole. */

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
const collect = async <T>(pages: AsyncIterable<Page<T>>): Promise<{ items: T[]; rejected: unknown[] }> => {
  const all: { items: T[]; rejected: unknown[] } = { items: [], rejected: [] }
  for await (const { items, rejected } of pages) {
    all.items.push(...items)
    all.rejected.push(...rejected)
  }
  return all
}
const told = async (asking: Promise<unknown>): Promise<string[]> =>
  (await refusalOf(asking)).faults.map(({ path, code }) => `${path} ${code}`)
/* What a caller without the types would send. */
const odd = (input: object): never => input as never

const value = (field_id: number, ...values: unknown[]) => ({ field_id, values: values.map((one) => ({ value: one })) })
const phones = (...values: string[]) => [{ field_code: 'PHONE', values: values.map((one) => ({ value: one })) }]
const valuesOf = (server: AmoServer, kind: 'leads' | 'contacts', id: number, place = 0) =>
  server.world[kind].get(id)!.custom_fields_values![place]!.values.map((one) => one.value)
/* Every answer a minute old: past the seconds it is believed about what it does not hold. */
const aged = (): Cache => {
  const held = new Map<string, Cached>()
  return {
    get: (key) => held.get(key),
    set: (key, entry) => {
      held.set(key, { ...entry, at: entry.at - 60_000 })
    },
  }
}
const written = (server: AmoServer) => server.requests.filter(({ method }) => method !== 'GET')
const form = (source_uid: string) => ({
  source_name: 'Site',
  source_uid,
  created_at: AT,
  metadata: { form_id: '1', form_name: 'Form', form_page: 'https://example.com', form_sent_at: AT },
})
const call = (from: string, phone: string, source_uid: string) => ({
  source_name: 'Telephony',
  source_uid,
  metadata: {
    from,
    phone,
    called_at: AT,
    duration: 1,
    link: 'https://example.com/a.mp3',
    service_code: 'example',
    uniq: source_uid,
  },
})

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
    {
      id: 507,
      type: 'multiselect',
      name: 'Marks',
      enums: [
        { id: 21, value: 'Red' },
        { id: 22, value: 'Green' },
        { id: 23, value: 'Blue' },
      ],
    },
    {
      id: 601,
      type: 'category',
      name: 'Kind',
      nested: [
        { id: 9, parent_id: null, value: 'Paint', sort: 1 },
        { id: 10, parent_id: null, value: 'Glue', sort: 2 },
        { id: 11, parent_id: 10, value: 'Paint', sort: 3 },
      ],
    },
    { id: 602, type: 'chained_list', name: 'Chain' },
  ],
}

/* CHANGES. */

test('a key given as undefined names nothing: no request that would accept an incoming one', async () => {
  const { server, amo } = await start({ leads: [{ id: 15, status_id: 101 }] })
  const price: number | undefined = undefined
  expect(await amo.leads.update(15, { price })).toBeNull()
  expect(await amo.leads.updateMany([{ id: 15, price }])).toMatchObject([{ outcome: 'nothing' }])
  expect(server.world.leads.get(15)?.status_id).toBe(101)
})

test('an answer of 202 to a change of several is not «missing»', async () => {
  const { server, amo } = await start({ leads: [{ id: 1 }] })
  server.trap('accepted_202', { on: 'PATCH /api/v4/leads', done: 'later' })
  expect((await refusalOf(amo.leads.updateMany([{ id: 1, price: 5 }]))).kind).toBe('unknown_outcome')
})

test('a refused batch names the element by its place in what was given', async () => {
  const { server, amo } = await start({ leads: [{ id: 1 }, { id: 2 }] })
  expect(await told(amo.leads.createMany([{}, { responsible_user_id: 77 }]))).toEqual([
    '1.responsible_user_id NotSupportedChoice',
  ])
  /* The one that names no change is not sent, so amo counts the others otherwise. */
  expect(await told(amo.leads.updateMany([{ id: 1 }, { id: 2, responsible_user_id: 77 }]))).toEqual([
    '1.responsible_user_id NotSupportedChoice',
  ])
  expect(await told(amo.leads.createComplexMany([{ lead: {} }, { lead: { responsible_user_id: 77 } }]))).toContainEqual(
    '1.responsible_user_id NotSupportedChoice',
  )
  expect((await refusalOf(amo.leads.createComplex({ lead: { responsible_user_id: 77 } }))).faults[0]?.path).toBe(
    'responsible_user_id',
  )
  expect(
    await told(
      amo.leads.updateMany([
        { id: 1, price: 1 },
        { id: 0, price: 1 },
      ]),
    ),
  ).toEqual(['1.id wrong_kind'])
  expect(server.world.leads.size).toBe(2)

  const refusal = { 'validation-errors': [{ request_id: '1', errors: [{ code: 'TooLong', path: 'name' }] }] }
  const tags = clientOf({ fetch: async () => json(refusal, 400) }).tags('leads')
  /* Two of one name are sent once: the place is that of the first to give it. */
  expect(await told(tags.createMany(['a', 'a', 'b']))).toEqual(['2.name TooLong'])
})

/* ADDING TO WHAT A CARD HOLDS. */

const MARKED: Seed = { fields: FIELDS, leads: [{ id: 1, custom_fields_values: [value(507, 'Red', 'Green')] }] }

test('options are added beside those held, one younger than the memory too', async () => {
  const { server, amo } = await start(MARKED, { cache: aged() })
  await amo.directory.fields('leads')
  server.world.fields.leads.find(({ id }) => id === 507)!.enums!.push({ id: 24, value: 'New', sort: 4 })
  await amo.leads.addValues(1, { 507: 'New' })
  expect(valuesOf(server, 'leads', 1)).toEqual(['Red', 'Green', 'New'])
  await amo.leads.addValues(1, { 507: [{ enum_id: 23 }, 'Red'] })
  expect(valuesOf(server, 'leads', 1)).toEqual(['Red', 'Green', 'Blue', 'New'])
  expect(await amo.leads.addValues(1, { 507: ['Green', 'Blue'] })).toBeNull()
})

test('a phone keeps its kind, a mail is one in any case, a value without digits is its text', async () => {
  const { server, amo } = await start({
    contacts: [
      {
        id: 5,
        custom_fields_values: [
          { field_code: 'PHONE', values: [{ value: '375290000001', enum_code: 'MOB' }] },
          { field_code: 'EMAIL', values: [{ value: 'Ann@example.com' }] },
        ],
      },
    ],
  })
  await amo.contacts.addValues(5, { PHONE: ['375290000002', 'skype ann'] })
  expect(await amo.contacts.addValues(5, { PHONE: 'telegram bob' })).not.toBeNull()
  const held = server.world.contacts.get(5)!.custom_fields_values![0]!.values
  expect(held.map((one) => [one.value, one.enum_code].join(' ')).toSorted()).toEqual([
    '375290000001 MOB',
    '375290000002 WORK',
    'skype ann WORK',
    'telegram bob WORK',
  ])
  const sent = written(server).length
  expect(await amo.contacts.addValues(5, { EMAIL: 'ann@EXAMPLE.com' })).toBeNull()
  expect(await amo.contacts.addValues(5, { PHONE: [] })).toBeNull()
  expect(await told(amo.contacts.addValues(5, { PHONE: null }))).toEqual(['fields.PHONE wrong_kind'])
  expect(await told(amo.contacts.addValues(5, { PHONE: 5 }))).toEqual(['fields.PHONE wrong_kind'])
  expect(await told(amo.contacts.addValues(5, { 999: 'x', POSITION: 'Boss' }))).toEqual([
    'fields.999 unknown_field',
    'fields.POSITION not_several',
  ])
  expect(written(server)).toHaveLength(sent)
})

test('additions to one card at once keep all, in any manner of one client', async () => {
  const { server, amo } = await start({ contacts: [{ id: 5, custom_fields_values: phones('375290000001') }] })
  await Promise.all([
    amo.contacts.addValues(5, { PHONE: '375290000002' }),
    /* One that fails does not hold the next back. */
    refusalOf(amo.contacts.addValues(5, { PHONE: null })),
    amo.with({ priority: 'low' }).contacts.addValues(5, { PHONE: '375290000003' }),
  ])
  expect(valuesOf(server, 'contacts', 5)).toEqual(['375290000001', '375290000002', '375290000003'])
})

/* WHO HAS A PHONE. */

test('a phone is one number with a country code or a trunk before it, and nobody else’s', async () => {
  const kept = [
    '+375 29 000-00-01 ext. 5',
    '375290000002, 375290000003',
    '2000 0004',
    '+1 212 555-0105',
    '+55 11 90000-0006',
    '8 (812) 000-00-07',
    '+7 912 000-00-08',
    '80 29 000-00-09',
  ]
  const { amo } = await start({
    contacts: kept.map((phone, index) => ({ id: index + 1, custom_fields_values: phones(phone) })),
  })
  const found = async (phone: string) => (await amo.contacts.byPhone(phone)).map(({ id }) => id)
  expect(await found('+375290000001')).toEqual([1])
  expect(await found('375290000003')).toEqual([2])
  expect(await found('+371 2000 0004')).toEqual([3])
  expect(await found('+7 812 000-00-07')).toEqual([6])
  expect(await found('8 912 000-00-08')).toEqual([7])
  expect(await found('+375 29 000-00-09')).toEqual([8])
  /* Nobody rather than a stranger: another area, another city, a number without its area code. */
  for (const phone of ['+1 312 555-0105', '+55 21 90000-0006', '+7 912 000-00-07', '812 000-00-08', '555-0105'])
    expect(await found(phone), phone).toEqual([])
  expect(await told(amo.contacts.byPhone('000001'))).toEqual(['phone too_short'])
})

test('a search for a phone that cannot be read is a failure, not nobody', async () => {
  const { server, amo } = await start({
    contacts: [1, 2].map((id) => ({ id, custom_fields_values: phones('375290000001') })),
  })
  /* One of the two cannot be read: the other alone is not the answer. */
  server.trap('bad_element', { on: 'GET /api/v4/contacts' })
  expect((await refusalOf(amo.contacts.byPhone('375290000001'))).kind).toBe('unavailable')
})

/* THE BIN AND WHAT IS READ WITH A CARD. */

test('the bin takes nothing amo answers beside what was asked', async () => {
  const gone = { id: 2, is_deleted: true, updated_at: AT - 100, updated_by: 0 }
  const living = { id: 1, is_deleted: false, created_at: AT, updated_at: AT }
  /* The living one is there when the ordinary list is asked for it. */
  const { leads } = clientOf({
    fetch: async (url) => json({ _embedded: { leads: url.includes('only_deleted') ? [gone, living] : [living] } }),
  })
  const read = await collect(leads.deleted())
  expect([read.items.map(({ id }) => id), read.rejected.length]).toEqual([[2], 0])
  const deaf = clientOf({ fetch: async () => json({ _embedded: { leads: [living] } }) }).leads
  expect((await refusalOf(idsOf(deaf.deleted()))).faults).toEqual([{ path: '_embedded.leads', code: 'filter_ignored' }])
  const only = clientOf({ fetch: async () => json({ _embedded: { leads: [gone] } }) }).leads
  expect((await refusalOf(idsOf(only.deleted({ id: [1] })))).kind).toBe('unavailable')
  expect((await refusalOf(idsOf(only.deleted({ updated: { from: AT } })))).kind).toBe('unavailable')
})

test('a deal without a source has none when asked, and its own keys stand on the card', async () => {
  const { amo } = await start({ leads: [{ id: 1 }] })
  const lead = await amo.leads.get(1, { with: ['source', 'source_id', 'is_price_modified_by_robot'] })
  expect(lead).toMatchObject({ id: 1, source_id: null, is_price_modified_by_robot: false })
  expect(lead?._embedded.source).toBeUndefined()
})

test('ids: each is asked for once, nought is refused', async () => {
  const { server, amo } = await start({ leads: [{ id: 1 }] })
  await amo.leads.byIds(Array.from({ length: 500 }, () => 1))
  expect(server.requests).toHaveLength(1)
  expect(() => amo.leads.notes(0)).toThrow()
})

/* NEW CARDS. */

const made = (id: number, place: number, more: object = {}) => ({
  id,
  contact_id: null,
  company_id: null,
  merged: false,
  request_id: [String(place)],
  ...more,
})
const answering = (body: unknown) => clientOf({ fetch: async () => json(body) }).leads

test('each deal of a complex creation is found by the place amo names, and none is made up', async () => {
  const two = [{ lead: {} }, { lead: {} }]
  expect((await answering([made(2, 1), made(1, 0)]).createComplexMany(two)).map(({ id }) => id)).toEqual([1, 2])
  expect((await refusalOf(answering([made(1, 0)]).createComplexMany(two))).kind).toBe('unknown_outcome')
  /* What amo's control of duplicates has done only amo knows. */
  const merged = await answering([made(1, 0, { merged: true, contact_id: 77 })]).createComplex({ lead: {} })
  expect(merged).toEqual({ id: 1, merged: true, contact_id: 77, company_id: null })
})

test('one contact named twice is the main one', async () => {
  const { amo } = await start({ contacts: [{ id: 5 }] })
  const { id } = await amo.leads.create({ contacts: [5, 5] })
  expect((await amo.leads.links(id)).map(({ metadata }) => metadata?.main_contact)).toEqual([true])
})

test('a key no shape knows is refused, in every write and in every option of a read', async () => {
  const { server, amo } = await start({ leads: [{ id: 1 }], contacts: [{ id: 5 }], companies: [{ id: 7 }] })
  const asked = [
    amo.leads.create(odd({ contact: 5 })),
    amo.contacts.create(odd({ phone: '1' })),
    amo.companies.create(odd({ contacts: [5] })),
    amo.contacts.update(5, odd({ firstName: 'x' })),
    amo.companies.update(7, odd({ price: 1 })),
    amo.leads.update(1, { tags: odd({ delete: ['x'] }) }),
    amo.leads.createComplex(odd({ lead: {}, contacts: { id: 5 } })),
    amo.leads.createComplex({ lead: odd({ contacts: [5] }) }),
    amo.leads.createComplex({ lead: {}, contact: odd({ id: 5, name: 'x' }) }),
    amo.leads.createComplex({ lead: {}, source: odd({ external_id: 'x', extra: 1 }) }),
    idsOf(amo.leads.deleted(odd({ ids: [1] }))),
    collect(amo.unsorted.pages(odd({ categories: ['sip'] }))),
    amo.unsorted.accept('uid', odd({ status: 103 })),
    amo.unsorted.decline('uid', odd({ user: 1 })),
    amo.unsorted.addForm({ ...form('a'), lead: odd({ status_id: 103 }) }),
    amo.unsorted.addCall({ ...call('site', '375290000001', 'b'), lead: odd({ pipeline_id: 100 }) }),
    amo.leads.link(1, odd({ contact: 5 })),
    amo.leads.unlink(1, odd({ contact: 5 })),
    amo.leads.links(1, odd({ type: 'contacts' })),
  ]
  for (const [place, refusal] of (await Promise.all(asked.map((one) => refusalOf(one)))).entries())
    expect(
      refusal.faults.map(({ code }) => code),
      String(place),
    ).toContain('unrecognized_keys')
  expect(server.requests).toEqual([])
})

test('a sum is whole and not below nought, a moment is in seconds', async () => {
  const { server, amo } = await start()
  for (const [input, path] of [
    [{ price: 1.5 }, 'price'],
    [{ price: -1 }, 'price'],
    [{ created_at: AT * 1000 }, 'created_at'],
    [{ closed_at: AT * 1000 }, 'closed_at'],
  ] as const)
    expect((await refusalOf(amo.leads.create(input))).faults.map((fault) => fault.path)).toEqual([path])
  expect(server.requests).toEqual([])
})

test('two options of one text are told apart by id alone, and a card holds five chains', async () => {
  const { amo } = await start({ fields: FIELDS })
  expect(await told(amo.leads.create({ fields: { 601: 'Paint' } }))).toEqual(['fields.601 ambiguous'])
  const chain = { catalog_id: 1, catalog_element_id: 1 }
  const six = Array.from({ length: 6 }, () => chain)
  expect(await told(amo.leads.create({ fields: { 602: odd(six) } }))).toEqual(['fields.602 too_many'])
})

/* FILTERS. */

const TWO: Seed = {
  fields: FIELDS,
  users: [{ id: 1 }, { id: 2 }],
  leads: [
    { id: 11, name: 'Alpha', price: 100, custom_fields_values: [value(501, 'alpha'), value(502, 10)] },
    {
      id: 12,
      name: 'Beta',
      price: 500,
      status_id: 103,
      responsible_user_id: 2,
      custom_fields_values: [value(501, 'alpha'), value(502, 30)],
    },
  ],
}

test('what amo ignores of the filters is sorted out all the same', async () => {
  const { server, amo } = await start(TWO)
  server.trap('filters_ignored', { on: 'GET /api/v4/leads' })
  for (const [options, expected] of [
    [{ id: [11] }, 11],
    [{ responsible_user_id: 2 }, 12],
    [{ name: 'alpha' }, 11],
    [{ statuses: [{ pipeline_id: 100, status_id: 103 }] }, 12],
    [{ price: 100 }, 11],
    [{ price: { to: 200 } }, 11],
  ] as const)
    expect(await idsOf(amo.leads.pages(options)), JSON.stringify(options)).toEqual([expected])
})

test('what cannot be asked is refused before anything is asked', async () => {
  const { server, amo } = await start(TWO)
  for (const [fields, code] of [
    [{ 503: { from: AT * 1000 } }, 'not_seconds'],
    [{ 504: 'yes' }, 'wrong_kind'],
    [{ 501: true }, 'wrong_kind'],
    [{ 501: { from: 1 } }, 'wrong_kind'],
    [{ 502: 'ten' }, 'wrong_kind'],
    [{ 502: ' ' }, 'wrong_kind'],
    [{ 502: '0x10' }, 'wrong_kind'],
    [{ 502: {} }, 'empty'],
    [{ 501: ' ' }, 'empty'],
  ] as const) {
    const [field] = Object.keys(fields)
    expect(await told(idsOf(amo.leads.pages({ fields }))), JSON.stringify(fields)).toEqual([`fields.${field} ${code}`])
  }
  expect(await told(idsOf(amo.leads.pages({ name: ' ' })))).toEqual(['name empty'])
  expect(await told(idsOf(amo.contacts.pages({ query: ' ab ' })))).toEqual(['query too_short'])
  expect((await refusalOf(idsOf(amo.contacts.pages(odd({ order: 'created_at' }))))).kind).toBe('invalid')
  expect(server.requests.filter(({ path }) => !path.endsWith('custom_fields'))).toEqual([])
})

test('an empty range of moments asks nothing', async () => {
  const { amo } = await start(TWO)
  expect(await idsOf(amo.leads.pages({ closed: {}, created: {} }))).toEqual([11, 12])
})

for (const isPaid of [true, false]) {
  const way = isPaid ? 'with the paid filter' : 'without the paid filter'
  const startWith = (seed: Seed, options: Partial<AmoOptions> = {}) =>
    start({ ...seed, account: { is_api_filter_enabled: isPaid } }, options)

  test(`${way}: what was written is found by the same words`, async () => {
    const { amo } = await startWith({ fields: FIELDS })
    const [first, second] = await amo.leads.createMany([
      { name: ' Order pad ', fields: { 501: 'order 7 ' } },
      { fields: { 501: 'a😀b' } },
    ])
    expect(await idsOf(amo.leads.pages({ fields: { 501: 'order 7 ' } }))).toEqual([first!.id])
    expect(await idsOf(amo.leads.pages({ fields: { 501: 'a😀b' } }))).toEqual([second!.id])
    expect(await idsOf(amo.leads.pages({ name: ' order PAD ' }))).toEqual([first!.id])
  })

  test(`${way}: an option younger than the memory, and a category`, async () => {
    const { server, amo } = await startWith(
      { fields: FIELDS, leads: [{ id: 1, custom_fields_values: [{ field_id: 601, values: [{ enum_id: 9 }] }] }] },
      { cache: aged() },
    )
    await amo.directory.fields('leads')
    server.world.fields.leads.find(({ id }) => id === 505)!.enums!.push({ id: 4, value: 'New', sort: 3 })
    await amo.leads.create({ fields: { 505: 'New' } })
    expect(await idsOf(amo.leads.pages({ fields: { 505: 'New' } }))).toHaveLength(1)
    expect(await idsOf(amo.leads.pages({ fields: { 601: { enum_id: 9 } } }))).toEqual([1])
  })

  test(`${way}: no option and no number asked for is nobody`, async () => {
    const { server, amo } = await startWith(TWO)
    expect(await idsOf(amo.leads.pages({ fields: { 505: [] } }))).toEqual([])
    expect(await idsOf(amo.leads.pages({ fields: { 502: [] } }))).toEqual([])
    expect(server.requests.filter(({ path }) => path === '/api/v4/leads' || path.startsWith('/ajax'))).toEqual([])
  })

  test(`${way}: what amo ignores beside the filter by fields is sorted out all the same`, async () => {
    const { server, amo } = await startWith(TWO)
    server.trap('filters_ignored', { on: 'GET /api/v4/leads' })
    expect(await idsOf(amo.leads.pages({ fields: { 501: 'alpha' }, price: 100 }))).toEqual([11])
    expect(await idsOf(amo.leads.pages({ fields: { 502: 10 } }))).toEqual([11])
  })

  test(`${way}: a deal that cannot be read is handed over, not left out`, async () => {
    const { server, amo } = await startWith(TWO)
    server.trap('bad_element', { on: 'GET /api/v4/leads' })
    for (const order of ['id', 'updated_at'] as const) {
      const read = await collect(amo.leads.pages({ fields: { 501: 'alpha' }, order }))
      expect([read.items.length, read.rejected.length], order).toEqual([1, 1])
    }
  })

  test(`${way}: from the top by the moment of change`, async () => {
    const { server, amo } = await startWith(TWO)
    server.world.leads.get(11)!.updated_at = AT + 10
    server.world.leads.get(12)!.updated_at = AT
    const newest = amo.leads.pages({ fields: { 501: 'alpha' }, order: 'updated_at', direction: 'desc' })
    expect(await idsOf(newest)).toEqual([11, 12])
  })
}

test('clients found by words come in the order asked, though amo cuts its pages by age', async () => {
  const contacts = [30, 10, 40, 20].map((late, index) => ({
    id: index + 1,
    name: `Ann ${index}`,
    updated_at: AT + late,
  }))
  const { server, amo } = await start({ contacts, companies: contacts, leads: contacts })
  const asked = async (path: string) => {
    const answer = await server.fetch(`https://example.com/api/v4/${path}`, {
      headers: { authorization: 'Bearer key' },
    })
    const { _embedded: held }: { _embedded: Record<string, { id: number }[]> } = JSON.parse(await answer.text())
    return Object.values(held)[0]?.map(({ id }) => id)
  }
  /* What amo does: with no order by the change; a search of clients in pages by age, a list or a search of deals not. */
  expect(await asked('contacts')).toEqual([2, 4, 1, 3])
  expect(await asked('contacts?query=Ann&limit=2')).toEqual([2, 1])
  expect(await asked('contacts?query=Ann&limit=2&order[id]=desc')).toEqual([2, 1])
  expect(await asked('contacts?limit=2')).toEqual([2, 4])
  expect(await asked('leads?query=Ann&limit=2')).toEqual([2, 4])

  const lists: ((options: ListOptions) => AsyncIterable<Page<Pick<Lead, 'id'>>>)[] = [
    (options) => amo.contacts.pages(options),
    (options) => amo.companies.pages(options),
    (options) => amo.leads.pages(options),
  ]
  for (const list of lists) {
    const pages: number[][] = []
    const query = 'Ann'
    for await (const { items } of list({ query, order: 'updated_at', limit: 2 })) pages.push(items.map(({ id }) => id))
    expect(pages).toEqual([
      [2, 4],
      [1, 3],
    ])
    expect(await idsOf(list({ query, direction: 'desc', limit: 3 }))).toEqual([4, 3, 2, 1])
    expect(await idsOf(list({ query, limit: 3 }))).toEqual([1, 2, 3, 4])
  }
})

test('the paid filter takes a second to spare, and only a missing package sends to the page', async () => {
  const { server, amo } = await start({ ...TWO, account: { is_api_filter_enabled: true } })
  await idsOf(amo.leads.pages({ fields: { 503: { from: AT, to: AT + 5 } } }))
  const query = new Map(server.requests.at(-1)!.query)
  expect([
    query.get('filter[custom_fields_values][503][from]'),
    query.get('filter[custom_fields_values][503][to]'),
  ]).toEqual([String(AT - 1), String(AT + 6)])
  server.trap('not_paid', { on: 'GET /api/v4/leads' })
  expect((await refusalOf(idsOf(amo.leads.pages({ fields: { 501: 'alpha' } })))).kind).toBe('not_paid')
  expect(server.requests.filter(({ path }) => path.startsWith('/ajax'))).toEqual([])
})

test('a package that runs out in the middle of a walk gives no card twice', async () => {
  const leads = Array.from({ length: 6 }, (_, index) => ({ id: index + 1, custom_fields_values: [value(501, 'a')] }))
  const { server, amo } = await start({ fields: FIELDS, account: { is_api_filter_enabled: true }, leads })
  const got: number[] = []
  const walk = async () => {
    for await (const { items } of amo.leads.pages({ fields: { 501: 'a' }, limit: 2 })) {
      got.push(...items.map(({ id }) => id))
      server.world.account.is_api_filter_enabled = false
    }
  }
  expect((await refusalOf(walk())).kind).toBe('switched_off')
  expect(got).toEqual([1, 2])
})

test('without the paid filter: a deal named by its id needs no page, an incoming one too', async () => {
  const { server, amo } = await start({
    fields: FIELDS,
    leads: [{ id: 15, status_id: 101, custom_fields_values: [value(501, 'alpha')] }],
  })
  expect(await idsOf(amo.leads.pages({ id: [15], fields: { 501: 'alpha' } }))).toEqual([15])
  expect(server.requests.filter(({ path }) => path.startsWith('/ajax'))).toEqual([])
})

test('without the paid filter: a stage and a pipeline younger than the memory hold their deals', async () => {
  const { server, amo } = await start(TWO, { cache: aged() })
  await amo.directory.pipelines()
  const main = server.world.pipelines.get(100)!
  const stage = { ...main._embedded.statuses[1]!, id: 555, name: 'New' }
  main._embedded.statuses.push(stage)
  const second = { ...stage, id: 556, pipeline_id: 200 }
  server.world.pipelines.set(200, { ...main, id: 200, is_main: false, _embedded: { statuses: [second] } })
  Object.assign(server.world.leads.get(11)!, { status_id: 555 })
  Object.assign(server.world.leads.get(12)!, { pipeline_id: 200, status_id: 556 })
  expect(await idsOf(amo.leads.pages({ fields: { 501: 'alpha' } }))).toEqual([11, 12])
})

test('without the paid filter: the page is asked for no more than it has to name', async () => {
  const { server, amo } = await start({
    fields: FIELDS,
    pipelines: [{ id: 100, is_main: true }, { id: 200 }],
    leads: [{ id: 1, custom_fields_values: [value(502, 0)] }, { id: 2 }],
  })
  const pages = () => server.requests.filter(({ path }) => path.startsWith('/ajax'))
  expect(await idsOf(amo.leads.pages({ pipeline_id: 999, fields: { 502: 1 } }))).toEqual([])
  expect(pages()).toEqual([])
  /* A lone 0 is no border to the page: with its other one it is, and only who has a number is read. */
  expect(await idsOf(amo.leads.pages({ pipeline_id: 100, fields: { 502: { from: 0 } } }))).toEqual([1])
  const { filter } = pages()[0]!.body as { filter: { pipe: object } }
  expect(Object.keys(filter.pipe)).toEqual(['100'])
  const reads = server.requests.filter(({ path }) => path === '/api/v4/leads')
  expect(reads.at(-1)!.query.filter(([key]) => key === 'filter[id][]')).toEqual([['filter[id][]', '1']])
})

test('without the paid filter: several numbers are not the range between them', async () => {
  const { amo } = await start({
    ...TWO,
    leads: [...TWO.leads!, { id: 13, custom_fields_values: [value(502, 20)] }],
  })
  expect(await idsOf(amo.leads.pages({ fields: { 502: [10, 30] } }))).toEqual([11, 12])
})

/* The page takes days of the account: whatever its zone, the moments asked for are within the days sent. */
for (const [timezone, hour] of [
  ['Pacific/Honolulu', 0],
  ['Pacific/Auckland', 23],
] as const) {
  test(`without the paid filter: a range of moments in an account of ${timezone}`, async () => {
    const moment = Date.UTC(2027, 0, 15, hour, 30) / 1000
    const { amo } = await start({
      fields: FIELDS,
      account: { datetime_settings: { timezone } },
      leads: [{ id: 1, custom_fields_values: [value(503, moment)] }],
    })
    expect(await idsOf(amo.leads.pages({ fields: { 503: { from: moment, to: moment } } }))).toEqual([1])
  })
}

test('without the paid filter: a page that gives the same cards for ever is a failure', async () => {
  const leads = Array.from({ length: 620 }, (_, index) => ({
    id: index + 1,
    custom_fields_values: [value(501, 'a')],
  }))
  const server = await startAmo({ fields: FIELDS, leads })
  servers.push(server)
  const amo = clientOf({
    fetch: (url, init) =>
      server.fetch(
        url,
        url.includes('/ajax/')
          ? {
              ...init,
              body: new URLSearchParams((init.body as URLSearchParams).toString().replace(/PAGEN_1=\d+/, 'PAGEN_1=1')),
            }
          : init,
      ),
  })
  expect((await refusalOf(idsOf(amo.leads.pages({ fields: { 501: 'a' } })))).kind).toBe('unavailable')
})

/* TAGS. */

test('tags: one name has one colour, 250 at once, 255 characters on a card as in the list', async () => {
  const { server, amo } = await start({ leads: [{ id: 1 }] })
  const tags = amo.tags('leads')
  const two = tags.createMany([
    { name: 'a', color: 'DDEBB5' },
    { name: 'a', color: 'FF8F92' },
  ])
  expect(await told(two)).toEqual(['1.color twice'])
  expect(await told(tags.createMany(Array.from({ length: 251 }, (_, index) => `t${index}`)))).toEqual([' too_many'])
  const long = 'x'.repeat(256)
  expect(await told(tags.create(long))).toEqual(['0.name too_long'])
  expect(await told(amo.leads.update(1, { tags: { add: [long] } }))).toEqual(['tags.add too_long'])
  expect(await told(amo.leads.create({ tags: [long] }))).toEqual(['tags too_long'])
  expect(written(server)).toEqual([])
})

test('tags amo answers beside what was asked are sorted out', async () => {
  const { server, amo } = await start({ leads: [{ id: 1, _embedded: { tags: [{ name: 'one' }, { name: 'two' }] } }] })
  const tags = amo.tags('leads')
  const [first] = (await collect(tags.pages())).items
  server.trap('filters_ignored', { on: 'GET /api/v4/{card}/tags' })
  expect(await idsOf(tags.pages({ name: 'one' }))).toEqual([first!.id])
  expect(await idsOf(tags.pages({ id: [first!.id] }))).toEqual([first!.id])
})

/* INCOMING REQUESTS. */

test('a call amo holds is found by its phone and second, not by the second alone', async () => {
  const { amo } = await start()
  const first = await amo.unsorted.addCall(call('site', '375290000001', 'a'))
  const second = await amo.unsorted.addCall(call('shop', '375290000002', 'b'))
  const again = [
    await amo.unsorted.addCall(call('site', '375290000001', 'c')),
    await amo.unsorted.addCall(call('shop', '375290000002', 'd')),
  ]
  expect(again.map(({ isNew, lead_id }) => [isNew, lead_id])).toEqual([
    [false, first.lead_id],
    [false, second.lead_id],
  ])
})

test('a request amo holds is found behind one that cannot be read, and an unreadable one is not known to have arrived', async () => {
  const requests =
    (isOurs: boolean) =>
    async (url: string, { method = '' }: RequestInit) => {
      if (method === 'POST') return json({ title: 'Bad Request', status: 400, detail: 'Duplicated data' }, 400)
      const one = { category: 'forms', pipeline_id: 1, _embedded: {} }
      const strangers = [{ ...one, uid: 'other', created_at: AT + 1 }, { uid: 0 }]
      const metadata = { form_id: '1' }
      const ours = { ...one, uid: 'ours', source_uid: isOurs ? 'request-1' : 'x', created_at: AT, metadata }
      const isFirst = new URL(url).searchParams.get('page') === '1'
      return json({ _embedded: { unsorted: isFirst ? strangers : [ours] }, ...(isFirst && { _links: { next: {} } }) })
    }
  const found = await clientOf({ fetch: requests(true) }).unsorted.addForm(form('request-1'))
  expect(found).toMatchObject({ uid: 'ours', isNew: false })
  const lost = clientOf({ fetch: requests(false) }).unsorted.addForm(form('request-1'))
  expect((await refusalOf(lost)).kind).toBe('unknown_outcome')
})

test('a request is known by a mark of 200 characters at most, a list keeps to its category', async () => {
  const { server, amo } = await start()
  expect(await told(amo.unsorted.addForm(form('x'.repeat(201))))).toEqual(['source_uid too_big'])
  await amo.unsorted.addForm(form('a'))
  server.trap('filters_ignored', { on: 'GET /api/v4/leads/unsorted' })
  expect((await refusalOf(collect(amo.unsorted.pages({ category: ['sip'] })))).kind).toBe('unavailable')
})
