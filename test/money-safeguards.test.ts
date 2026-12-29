import { afterEach, expect, test } from 'bun:test'

import { encodeFields } from '../src/fields.ts'
import type { AmoOptions } from '../src/index.ts'
import { isSamePhone, toDial } from '../src/phones.ts'
import type { Field } from '../src/shapes/setup.ts'
import { type AmoServer, type Seed, startAmo } from '../src/test/index.ts'
import { clientOf, json, refusalOf } from './support.ts'

/* WHAT COSTS MONEY OR A CLIENT when it is doubled, lost or cut: names compared by amo as sent, one phone in two spellings,
   a field changed a minute ago, a request amo calls a duplicate, masked values, writes of one card at once, buyers while
   they are off, and the small refusals of purchases and values. */

const servers: AmoServer[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

async function start(seed: Seed = {}, options: Partial<AmoOptions> = {}) {
  const server = await startAmo(seed)
  servers.push(server)
  return { server, amo: clientOf({ fetch: server.fetch, ...options }) }
}

const written = (server: AmoServer) => server.requests.filter(({ method }) => method !== 'GET')
const lastBody = (server: AmoServer) => written(server).at(-1)?.body

/** Every answer of `server` as `answer` changes it: `undefined` leaves the request to the server. */
const through =
  (server: AmoServer, answer: (url: URL, init: RequestInit) => Response | undefined | Promise<Response | undefined>) =>
  async (url: string, init: RequestInit): Promise<Response> =>
    (await answer(new URL(url), init)) ?? server.fetch(url, init)

const AT = 1_800_000_000
const form = (source_uid: string, more: { created_at?: number; form_id?: string; contact?: string } = {}) => ({
  source_name: 'Site',
  source_uid,
  created_at: more.created_at ?? AT,
  contact: { name: more.contact ?? 'Ann' },
  metadata: { form_id: more.form_id ?? '1', form_name: 'Form', form_page: 'https://example.com', form_sent_at: AT },
})
const callOf = (source_uid: string, phone: string) => ({
  source_name: 'Telephony',
  source_uid,
  metadata: {
    from: 'site',
    phone,
    called_at: AT,
    duration: 1,
    link: 'https://example.com/a.mp3',
    service_code: 'example',
    uniq: source_uid,
  },
})

/* NAMES AND TEXTS */

test('a name leaves as amo keeps it: without the spaces around, and without emoji before they are counted', async () => {
  const { server, amo } = await start({ catalogs: [{ id: 30 }] })
  const sent = () => (lastBody(server) as { name?: string }[])[0]?.name
  await amo.leads.create({ name: ' Roof 😀 ' })
  expect(sent()).toBe('Roof')
  await amo.contacts.create({ name: '\tAnn 😀\n' })
  expect(sent()).toBe('Ann')
  await amo.companies.create({ name: ' Firm ' })
  expect(sent()).toBe('Firm')
  await amo.catalogs.elements(30).create({ name: ' Nail ' })
  expect(sent()).toBe('Nail')
  /* A no-break space is amo's to keep. */
  await amo.leads.create({ name: '\u00a0Roof\u00a0' })
  expect(sent()).toBe('\u00a0Roof\u00a0')
})

test('half of an emoji, left by a site that cut a text, is left out: amo would refuse the whole request', async () => {
  const { server, amo } = await start()
  await amo.leads.create({ name: 'hello \ud83d', tags: ['tag \udc00'] })
  expect(lastBody(server)).toMatchObject([{ name: 'hello', _embedded: { tags: [{ name: 'tag ' }] } }])
})

/* ONE PHONE */

test.each([
  ['+44 7700 900123', '07700 900123', true],
  ['+44 7700 900123', '00 44 7700 900123', true],
  ['+375 29 000-00-01', '8029 000-00-01', true],
  ['+44 (0)20 7946 0018', '+44 20 7946 0018', true],
  ['+375 29 000-00-01 (101)', '+375 29 000-00-01', true],
  /* Seven digits may lack an area code: what stands before them is a country code only where one is written. */
  ['555-0123', '312 555-0123', false],
  ['(212) 555-0123', '555-0123', false],
  /* `80` stands before nine digits alone, `8` before ten. */
  ['(805) 123-4567', '+372 5123 4567', false],
  ['812 000-00-01', '+7 912 000-00-01', false],
  /* Fewer than seven digits after a trunk are no number. */
  ['+4 555012', '0555012', false],
])('«%s» asked as «%s»: the same phone is %p', (stored, asked, same) => {
  expect(isSamePhone(stored, asked)).toBe(same)
})

test('a number is sent without `00` and without its extension, and two numbers are not one', () => {
  expect(toDial('00375 29 000-00-01')).toEqual({ number: '+375290000001', isSeveral: false })
  expect(toDial('+375 29 000-00-01 ext. 5')).toEqual({ number: '+375290000001', isSeveral: false })
  expect(toDial('+375 29 000-00-01, +375 29 000-00-01').isSeveral).toBe(false)
  expect(toDial('+375 29 000-00-01, +375 29 000-00-02').isSeveral).toBe(true)
})

/* A FIELD CHANGED A MINUTE AGO */

const COLOUR: Seed = {
  leads: [{ id: 1 }],
  fields: { leads: [{ id: 501, type: 'multiselect', name: 'Colour', enums: [{ id: 1, value: 'Red' }] }] },
}

const values = { 501: 'Red' }
test.each<[string, (amo: ReturnType<typeof clientOf>) => Promise<unknown>]>([
  ['update', (amo) => amo.leads.update(1, { fields: values })],
  ['updateMany', (amo) => amo.leads.updateMany([{ id: 1, fields: values }])],
  ['create', (amo) => amo.leads.create({ fields: values })],
  ['createMany', (amo) => amo.leads.createMany([{ fields: values }])],
  ['addValues', (amo) => amo.leads.addValues(1, values)],
  ['createComplex', (amo) => amo.leads.createComplex({ lead: { fields: values } })],
  ['addForm', (amo) => amo.unsorted.addForm({ ...form('a'), lead: { fields: values } })],
  ['addCall', (amo) => amo.unsorted.addCall({ ...callOf('a', '375290000001'), lead: { fields: values } })],
])('%s with an option made anew since the field was read is built again and written once', async (_, write) => {
  const { server, amo } = await start(COLOUR)
  await amo.directory.fields('leads')
  const field = server.world.fields.leads.find(({ id }) => id === 501)!
  field.enums = [{ id: 2, value: 'Red', sort: 1 }]
  await write(amo)
  const kept = [...server.world.leads.values()].flatMap((lead) => lead.custom_fields_values ?? [])
  expect(kept.flatMap((one) => one.values)).toEqual([expect.objectContaining({ enum_id: 2 })])
})

test('a refused option that the fields still hold is not sent twice', async () => {
  let writes = 0
  const fields = {
    _embedded: { custom_fields: [{ id: 501, type: 'select', name: 'Colour', enums: [{ id: 1, value: 'Red' }] }] },
  }
  const refused = {
    title: 'Bad Request',
    detail: 'Request validation failed',
    'validation-errors': [
      {
        request_id: '0',
        errors: [{ code: 'NotSupportedChoice', path: 'custom_fields_values.0.values.0.enum_id' }],
      },
    ],
  }
  const amo = clientOf({
    fetch: async (_, { method }) => {
      if (method === 'GET') return json(fields)
      writes += 1
      return json(refused, 400)
    },
  })
  expect((await refusalOf(amo.leads.update(1, { fields: values }))).kind).toBe('invalid')
  expect(writes).toBe(1)
})

/* A REQUEST AMO CALLS A DUPLICATE */

test.each<[string, (amo: ReturnType<typeof clientOf>) => Promise<unknown>]>([
  ['form', (amo) => amo.unsorted.addForm(form('a'))],
  ['call', (amo) => amo.unsorted.addCall(callOf('a', '375290000001'))],
])('a %s amo holds already keeps the word `duplicate` when the list cannot be read', async (_, send) => {
  const { server, amo } = await start()
  await send(amo)
  server.trap('unavailable', { on: 'GET /api/v4/leads/unsorted' })
  const refusal = await refusalOf(send(amo.with({ attempts: 1 })))
  expect([refusal.kind, refusal.faults[0]]).toEqual(['unknown_outcome', { path: 'source_uid', code: 'duplicate' }])
})

test.each([
  ['another visitor of the same form and second', { contact: 'Bob' }],
  ['the same name on another form', { form_id: '2' }],
  ['the same name a second later', { created_at: AT + 1 }],
])('a form accepted meanwhile is not sent again for the sake of %s', async (_, other) => {
  const { server, amo } = await start()
  const mine = await amo.unsorted.addForm(form('mine'))
  await amo.unsorted.addForm(form('other', other))
  const deals = server.world.leads.size
  /* amo says «Duplicated» while mine lies there, and a manager takes it before the list is read. */
  let isTaken = false
  const late = clientOf({
    fetch: through(server, async (url, { method }) => {
      if (method === 'GET' && url.pathname.endsWith('/leads/unsorted') && !isTaken) {
        isTaken = true
        await amo.unsorted.accept(mine.uid)
      }
      return undefined
    }),
  })
  expect((await refusalOf(late.unsorted.addForm(form('mine')))).kind).toBe('unknown_outcome')
  expect(server.world.leads.size).toBe(deals)
})

test('a call that lies there with another phone is not taken for ours', async () => {
  const { server, amo } = await start()
  await amo.unsorted.addCall(callOf('other', '375290000002'))
  const told = clientOf({
    fetch: through(server, (url, { method }) =>
      method === 'POST' && url.pathname.endsWith('/sip') ? json({ detail: 'Duplicated data' }, 400) : undefined,
    ),
  })
  const refusal = await refusalOf(told.unsorted.addCall(callOf('mine', '375290000001')))
  expect([refusal.kind, refusal.faults[0]?.code]).toEqual(['unknown_outcome', 'duplicate'])
})

test('a form without its moment, or with milliseconds, or too long a mark is not sent', async () => {
  const { server, amo } = await start()
  const { created_at: _, ...untimed } = form('a')
  const sentAt = { ...form('a'), metadata: { ...form('a').metadata, form_sent_at: AT * 1000 } }
  const called = callOf('a', '375290000001')
  const wrong = [
    () => amo.unsorted.addForm(untimed as ReturnType<typeof form>),
    () => amo.unsorted.addForm(sentAt),
    () => amo.unsorted.addCall({ ...called, metadata: { ...called.metadata, called_at: AT * 1000 } }),
    () => amo.unsorted.addForm({ ...form('a'), source_name: 'x'.repeat(256) }),
    () => amo.unsorted.addForm(form('a', { form_id: 'x'.repeat(51) })),
  ]
  for (const ask of wrong) {
    expect((await refusalOf(ask())).kind).toBe('invalid')
  }
  expect(written(server)).toEqual([])
})

/* VALUES AMO HIDES */

const HIDDEN = {
  field_id: 91,
  field_code: 'PHONE',
  field_name: 'Phone',
  field_type: 'multitext',
  is_masked: true,
  values: [{ value: '+375 ** ***-**-01', enum_code: 'WORK' }],
}

test('a masked phone is neither written over nor taken for nobody', async () => {
  const { server } = await start({ contacts: [{ id: 5 }] })
  const card = () => ({ ...server.world.contacts.get(5)!, custom_fields_values: [HIDDEN] })
  const amo = clientOf({
    fetch: through(server, (url, { method }) => {
      if (method !== 'GET') return undefined
      if (url.pathname.endsWith('/contacts/5')) return json({ ...card(), _embedded: { tags: [], companies: [] } })
      return url.pathname.endsWith('/contacts') && url.searchParams.has('query')
        ? json({ _embedded: { contacts: [{ ...card(), _embedded: { tags: [], companies: [] } }] } })
        : undefined
    }),
  })
  for (const ask of [
    () => amo.contacts.addValues(5, { PHONE: '375290000002' }),
    () => amo.contacts.byPhone('375290000001'),
  ]) {
    const refusal = await refusalOf(ask())
    expect([refusal.kind, refusal.faults[0]?.code]).toEqual(['forbidden', 'masked'])
  }
  expect(written(server)).toEqual([])
})

/* ONE CARD, SEVERAL WRITES */

test('`update` waits for `addValues` of the same card, and is not written over by it', async () => {
  const { server, amo } = await start({ contacts: [{ id: 5 }] })
  await Promise.all([
    amo.contacts.addValues(5, { PHONE: '375290000001' }),
    amo.contacts.update(5, { fields: { PHONE: '375290000002' } }),
  ])
  const phones = server.world.contacts.get(5)!.custom_fields_values![0]!.values.map(({ value }) => value)
  expect(phones).toEqual(['375290000002'])
})

test('a deadline ends the wait for the turn of a card, and nothing of the waiting one is sent', async () => {
  const { server } = await start({ leads: [{ id: 1 }] })
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  let writes = 0
  const amo = clientOf({
    fetch: through(server, async (_, { method }) => {
      if (method === 'PATCH' && (writes += 1) === 1) await held
      return undefined
    }),
  })
  const first = amo.leads.update(1, { price: 1 })
  const second = amo.with({ signal: AbortSignal.timeout(50) }).leads.update(1, { price: 2 })
  await expect(second).rejects.toMatchObject({ name: 'TimeoutError' })
  release()
  await first
  expect(writes).toBe(1)
})

/* SEVERAL AT ONCE: WHO IS WHO */

test('several deals with contacts that amo names in part: what it did name is told', async () => {
  const amo = clientOf({
    fetch: async () => json([{ id: 5, contact_id: null, company_id: null, request_id: ['0'], merged: false }]),
  })
  const refusal = await refusalOf(amo.leads.createComplexMany([{ lead: { name: 'a' } }, { lead: { name: 'b' } }]))
  expect([refusal.kind, refusal.faults]).toEqual(['unknown_outcome', [{ path: 'id', code: '5' }]])
})

test('a refused batch of calls says which call', async () => {
  const refused = {
    detail: 'Request validation failed',
    'validation-errors': [{ request_id: '1', errors: [{ code: 'TooLong', path: 'link' }] }],
  }
  const amo = clientOf({ fetch: async () => json(refused, 400) })
  const call = { direction: 'inbound', duration: 1, source: 'PBX', phone: '375290000001' } as const
  expect((await refusalOf(amo.calls.addMany([call, call]))).faults).toMatchObject([{ path: '1.link' }])
})

test('a fault of the ties of several buyers names the buyer by his place in the input', async () => {
  const { amo } = await start({ account: { customers_mode: 'segments' }, contacts: [{ id: 5 }] })
  const many = amo.customers.createMany([
    { name: 'a', contacts: [5] },
    { name: 'b', contacts: [999] },
  ])
  expect((await refusalOf(many)).faults.map(({ path }) => path)).toContain('1.contacts.0')
  const one = amo.customers.create({ name: 'c', contacts: [999] })
  expect((await refusalOf(one)).faults.map(({ path }) => path)).toContain('contacts.0')
})

test('a buyer and a deal without a main contact make one of the first tied, even told it is not', async () => {
  const { amo } = await start({
    account: { customers_mode: 'segments' },
    leads: [{ id: 1 }],
    customers: [{ id: 10 }],
    contacts: [{ id: 5 }, { id: 6 }],
  })
  const contacts = [{ id: 5, is_main: false }, 6]
  await amo.leads.link(1, { contacts })
  await amo.customers.link(10, { contacts })
  for (const card of [
    await amo.leads.get(1, { with: ['contacts'] }),
    await amo.customers.get(10, { with: ['contacts'] }),
  ]) {
    expect(card?._embedded.contacts).toMatchObject([
      { id: 5, is_main: true },
      { id: 6, is_main: false },
    ])
  }
})

/* BUYERS WHILE THEY ARE OFF */

test('a buyer amo takes while they are off is not told as made, and the next write is refused unsent', async () => {
  const { server, amo } = await start({ account: { customers_mode: 'segments' } })
  await amo.customers.create({ name: 'a' })
  server.world.account.customers_mode = 'disabled'
  const refusal = await refusalOf(amo.customers.create({ name: 'b' }))
  const [, hidden] = [...server.world.customers.keys()]
  expect([refusal.kind, refusal.faults]).toEqual([
    'unknown_outcome',
    [
      { path: 'id', code: String(hidden) },
      { path: 'customers', code: 'switched_off' },
    ],
  ])
  const sent = written(server).length
  expect((await refusalOf(amo.customers.create({ name: 'c' }))).kind).toBe('switched_off')
  expect(written(server)).toHaveLength(sent)
})

test('a removal amo has done is told as done, whatever the account says afterwards', async () => {
  const { server } = await start({
    account: { customers_mode: 'segments' },
    customers: [{ id: 10 }],
    transactions: [{ id: 7, customer_id: 10, price: 1 }],
  })
  let isDone = false
  const amo = clientOf({
    fetch: through(server, async (url, init) => {
      if (isDone && url.pathname.endsWith('/account')) return json({ detail: 'Payment Required' }, 402)
      if (init.method !== 'DELETE') return undefined
      const answer = await server.fetch(url.href, init)
      isDone = true
      return answer
    }),
  })
  expect(await amo.customers.transactions.of(10).remove(7)).toBe(true)
})

/* PURCHASES AND POINTS */

test('more points than the buyer has is a refusal with its own fault', async () => {
  const { amo } = await start({ account: { customers_mode: 'segments' }, customers: [{ id: 10 }] })
  const refusal = await refusalOf(amo.customers.bonusPoints(10, { redeem: 5 }))
  expect([refusal.kind, refusal.faults]).toEqual(['invalid', [{ path: 'redeem', code: 'not_enough' }]])
})

test('a purchase keeps its mark: a comment amo would leave empty is told, halves of sums and milliseconds too', async () => {
  const { server, amo } = await start({ account: { customers_mode: 'segments' }, customers: [{ id: 10 }] })
  const purchases = amo.customers.transactions.of(10)
  await purchases.add({ price: 100, comment: 'order 7 😀' })
  expect(lastBody(server)).toMatchObject([{ comment: 'order 7 ' }])
  const sent = written(server).length
  for (const wrong of [
    { price: 100, comment: '😀' },
    { price: 100, next_price: 1.5 },
    { price: 100, next_date: AT * 1000 },
  ]) {
    expect((await refusalOf(purchases.add(wrong))).kind).toBe('invalid')
  }
  expect((await refusalOf(amo.customers.create({ name: 'a', next_date: AT * 1000 }))).kind).toBe('invalid')
  expect(written(server)).toHaveLength(sent)
})

test('an answer to points without the points is not taken for an answer', async () => {
  const { server } = await start({ account: { customers_mode: 'segments' }, customers: [{ id: 10 }] })
  const amo = clientOf({
    fetch: through(server, (url) => (url.pathname.endsWith('/bonus_points') ? json({}) : undefined)),
  })
  expect((await refusalOf(amo.customers.bonusPoints(10, { earn: 1 }))).kind).toBe('unknown_outcome')
})

/* CARDS AND TIES */

test('a new card whose answer names no id is not told as made', async () => {
  const amo = clientOf({ fetch: async () => json({ _embedded: { leads: [{}] } }) })
  expect((await refusalOf(amo.leads.create({ name: 'a' }))).kind).toBe('unknown_outcome')
})

test('a quantity of nought is not sent, and one tie amo refuses is `invalid`: none of it is written', async () => {
  const { server, amo } = await start({ leads: [{ id: 1 }], contacts: [{ id: 5 }] })
  const nought = amo.leads.link(1, { catalog_elements: [{ id: 2, catalog_id: 3, quantity: 0 }] })
  expect((await refusalOf(nought)).kind).toBe('invalid')
  expect(written(server)).toEqual([])
  const told = clientOf({
    fetch: through(server, (url) =>
      url.pathname.endsWith('/link') ? json({ detail: 'Invalid request' }, 400) : undefined,
    ),
  })
  expect((await refusalOf(told.leads.link(1, { contacts: [5] }))).kind).toBe('invalid')
})

/* VALUES AND CALLS */

test('long texts, moments, discounts and names of elements keep amo’s borders', async () => {
  const field = (id: number, type: string) => ({ id, type, name: type }) as Field
  const fields = [field(1, 'textarea'), field(2, 'date_time'), field(3, 'items')]
  const codes = (inputs: Parameters<typeof encodeFields>[1]) =>
    encodeFields(fields, inputs).problems.map(({ code }) => code)
  expect(codes({ 1: 'x'.repeat(26_000) })).toEqual([])
  expect(codes({ 1: 'x'.repeat(26_001) })).toEqual(['too_long'])
  expect(encodeFields(fields, { 2: new Date(AT * 1000 + 500) }).encoded[0]?.values).toEqual([{ value: AT }])
  const line = { description: 'a', quantity: 1, unit_price: 1 }
  expect(codes({ 3: { ...line, discount: { type: 'amount', value: 1 } } })).toEqual([])
  expect(codes({ 3: { ...line, discount: { type: 'amount', value: 1, percent: 1 } as never } })).toEqual(['wrong_kind'])
  const { server, amo } = await start({ catalogs: [{ id: 30 }] })
  const long = amo.catalogs.elements(30).create({ name: 'x'.repeat(256) })
  expect((await refusalOf(long)).faults).toMatchObject([{ path: 'name', code: 'too_long' }])
  expect(written(server)).toEqual([])
})

test('a call written with an earlier `updated_at` than its arrival, or minutes ahead of amo, is found', async () => {
  const { amo } = await start({
    contacts: [{ id: 5, custom_fields_values: [{ field_id: 91, values: [{ value: '375290000001' }] }] }],
  })
  const now = Math.floor(Date.now() / 1000)
  const call = { direction: 'inbound', duration: 1, source: 'PBX', phone: '375 29 000-00-01' } as const
  const early = { ...call, uniq: 'early', created_at: now - 900, updated_at: now - 5000 }
  const ahead = { ...call, uniq: 'ahead', created_at: now + 500 }
  await amo.calls.add(early)
  await amo.calls.add({ ...ahead, created_at: now })
  expect(await amo.calls.find(early)).toHaveLength(1)
  expect(await amo.calls.find(ahead)).toHaveLength(1)
})

test('where a request of the list cannot be read it may be ours: nothing is sent again', async () => {
  const { server, amo } = await start()
  await amo.unsorted.addForm(form('other'))
  const [namesake] = [...server.world.unsorted.values()]
  let forms = 0
  const told = clientOf({
    fetch: through(server, (url, { method }) => {
      if (url.pathname.endsWith('/forms')) {
        forms += 1
        return json({ detail: 'Duplicated data' }, 400)
      }
      return method === 'GET' && url.pathname.endsWith('/unsorted')
        ? json({ _embedded: { unsorted: [{ uid: 7 }, { ...namesake, account_id: 1 }] } })
        : undefined
    }),
  })
  expect((await refusalOf(told.unsorted.addForm(form('mine')))).kind).toBe('unknown_outcome')
  expect(forms).toBe(1)
})
