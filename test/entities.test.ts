import { afterEach, expect, test } from 'bun:test'

import { z } from 'zod'

import { type Clients, createAmo, createBudget, type Lead, type Page, phonesOf } from '../src/index.ts'
import { type Changed, changeMany, removeMany, removeOne, writeMany } from '../src/requests.ts'
import { type AmoServer, startAmo } from '../src/test/index.ts'
import { clientOf, json, ORIGIN, refusalOf } from './support.ts'

/* DEALS, CONTACTS, NOTES, TASKS AND INCOMING REQUESTS, as a form of a site uses them. */

const servers: AmoServer[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

async function start(seed: Parameters<typeof startAmo>[0] = {}) {
  const server = await startAmo(seed)
  servers.push(server)
  const amo = createAmo({
    origin: 'https://example.amocrm.ru',
    tokens: { get: () => 'key' },
    budget: createBudget({ perSecond: 1000 }),
    fetch: server.fetch,
    writes: 'on',
  })
  return { server, amo }
}
const many = (count: number, from = 1) =>
  Array.from({ length: count }, (_, index) => ({ id: from + index, name: `Deal ${from + index}` }))

const AT = 1_800_000_000
const form = (source_uid: string, more: object = {}) => ({
  source_name: 'Site',
  source_uid,
  created_at: AT,
  lead: { name: 'Request' },
  contact: { fields: { PHONE: '375290000001' } },
  metadata: { form_id: '1', form_name: 'Form', form_page: 'https://example.com', form_sent_at: AT },
  ...more,
})
const callOf = (source_uid: string) => ({
  source_name: 'Telephony',
  source_uid,
  metadata: {
    from: 'site',
    phone: '375290000001',
    called_at: AT,
    duration: 10,
    link: 'https://example.com/a.mp3',
    service_code: 'example',
    uniq: 'call-1',
  },
})

async function idsOf(pages: AsyncIterable<Page<Pick<Lead, 'id'>>>): Promise<number[]> {
  const ids: number[] = []
  for await (const { items } of pages) ids.push(...items.map(({ id }) => id))
  return ids
}

test('a key that amo adds to an answer comes through, also inside what is linked', async () => {
  const card = {
    id: 1,
    name: 'Deal',
    responsible_user_id: 1,
    created_at: AT,
    updated_at: AT,
    pipeline_id: 1,
    status_id: 142,
    custom_fields_values: null,
    added_later: 'kept',
    _embedded: { tags: [{ id: 2, name: 'tag', added_later: 'kept' }] },
  }
  const lead = await clientOf({ fetch: async () => json(card) }).leads.get(1)
  expect(lead as unknown).toMatchObject(card)
})

test('nothing found is null, an empty list and an empty map', async () => {
  const { amo } = await start()
  expect(await amo.leads.get(1)).toBeNull()
  expect(await idsOf(amo.leads.pages())).toEqual([])
  expect(await amo.leads.byIds([1, 2])).toEqual(new Map())
})

test('an id of nought is refused: amo would answer with the list of all deals', async () => {
  const { amo, server } = await start({ leads: many(1) })
  await expect(amo.leads.get(0)).rejects.toMatchObject({ kind: 'invalid' })
  await expect(amo.leads.update(0, { price: 1 })).rejects.toMatchObject({ kind: 'invalid' })
  await expect(amo.leads.byIds([1, 0])).rejects.toMatchObject({ kind: 'invalid' })
  await expect(amo.leads.link(0, { contacts: [5] })).rejects.toMatchObject({ kind: 'invalid' })
  /* Nor is a number that JavaScript has rounded anybody's id. */
  await expect(amo.leads.get(2 ** 53)).rejects.toMatchObject({ kind: 'invalid' })
  expect(() => amo.leads.notes(0)).toThrow('invalid')
  expect(server.requests).toEqual([])
})

test('a list is walked to its end, also over a short page without «next»', async () => {
  const { amo, server } = await start({ leads: many(600) })
  expect(await idsOf(amo.leads.pages())).toHaveLength(600)
  server.trap('short_page', { on: 'GET /api/v4/leads' })
  const found = await idsOf(amo.leads.pages())
  expect(found).toContain(600)
  server.trap('foreign_next', { on: 'GET /api/v4/leads' })
  expect(await idsOf(amo.leads.pages())).toContain(600)
  /* amo gives 250 whatever is asked: such a page must not pass for a half-empty one. */
  expect(await idsOf(amo.leads.pages({ limit: 500 }))).toContain(600)
})

test('one broken element does not spoil the page, and is handed over', async () => {
  const { amo, server } = await start({ leads: many(3) })
  server.trap('bad_element', { on: 'GET /api/v4/leads' })
  const { value } = await amo.leads.pages().next()
  expect(value?.items).toHaveLength(2)
  expect(value?.rejected).toHaveLength(1)
  /* Asked for by its id it would otherwise pass for a deleted one. */
  await expect(amo.leads.byIds([1, 2, 3])).rejects.toMatchObject({ kind: 'unavailable' })
})

test('a server that gives the same page for ever, or ignores the filter, is a failure', async () => {
  const { amo, server } = await start({ leads: many(300) })
  const remove = server.trap('same_page', { on: 'GET /api/v4/leads' })
  await expect(idsOf(amo.with({ attempts: 1 }).leads.pages())).rejects.toMatchObject({ kind: 'unavailable' })
  remove()
  server.trap('filters_ignored', { on: 'GET /api/v4/leads' })
  await expect(amo.leads.byIds([9999])).rejects.toMatchObject({
    kind: 'unavailable',
    faults: [{ code: 'filter_ignored' }],
  })
})

test('more than a page of ids is asked for in parts', async () => {
  const { amo } = await start({ leads: many(400) })
  const found = await amo.leads.byIds([...many(400).map(({ id }) => id), 5000, 5001])
  expect(found.size).toBe(400)
  expect(found.get(399)?.name).toBe('Deal 399')
})

test('a range of time holds both of its ends and nothing beyond them', async () => {
  const at = 1_800_000_000
  const { amo } = await start({
    leads: [0, 1, 2, 3, 4].map((second) => ({ id: second + 1, updated_at: at + second })),
  })
  expect(await idsOf(amo.leads.pages({ updated: { from: at + 1, to: at + 3 } }))).toEqual([2, 3, 4])
  expect(await idsOf(amo.leads.pages({ updated: { from: at + 4 } }))).toEqual([5])
  expect(await idsOf(amo.leads.pages({ updated: { to: at - 1 } }))).toEqual([])
  /* Only what the second to spare has brought: nothing of it is handed over, and it is no filter ignored. */
  expect(await idsOf(amo.leads.pages({ updated: { from: at + 5 } }))).toEqual([])
  /* Milliseconds would find nothing, in silence. */
  const inMilliseconds = async () => idsOf(amo.leads.pages({ updated: { from: at * 1000 } }))
  await expect(inMilliseconds()).rejects.toMatchObject({ kind: 'invalid', faults: [{ code: 'not_seconds' }] })
  const task = amo.tasks.create({ text: 'Call', complete_till: at * 1000 })
  await expect(task).rejects.toMatchObject({ kind: 'invalid', faults: [{ path: 'complete_till' }] })
})

test('a form of a known client: found by phone, a deal with him, a note, a task', async () => {
  const phone = { custom_fields_values: [{ field_code: 'PHONE', values: [{ value: '+375 29 000-00-01' }] }] }
  const { amo, server } = await start({ contacts: [{ id: 5, name: 'Known', ...phone }] })
  const { value } = await amo.contacts.pages({ query: '375290000001', with: ['leads'] }).next()
  const [contact] = value?.items ?? []
  if (!contact) throw new Error('not found')
  expect(phonesOf(contact)).toEqual(['+375 29 000-00-01'])
  expect(contact._embedded.leads).toEqual([])

  const { id } = await amo.leads.create({
    name: 'From the site',
    price: 100,
    contacts: [contact.id] as const,
    tags: ['site', 'a, b'] as const,
  })
  const lead = await amo.leads.get(id, { with: ['contacts'] })
  expect(lead).toMatchObject({ name: 'From the site', price: 100 })
  expect(lead?._embedded.contacts).toMatchObject([{ id: 5, is_main: true }])
  expect(lead?._embedded.tags?.map(({ name }) => name).toSorted()).toEqual(['a, b', 'site'])

  await amo.leads.notes(id).add({ note_type: 'common', params: { text: 'called again' } })
  const notes = await amo.leads
    .notes(id)
    .pages({ note_type: ['common'] })
    .next()
  expect(notes.value?.items).toMatchObject([{ params: { text: 'called again' } }])
  const task = await amo.tasks.create({
    entity_type: 'leads',
    entity_id: id,
    text: 'Call',
    complete_till: 1_900_000_000,
  })
  const tasks = await amo.tasks.pages({ entity_type: 'leads', entity_id: [id], is_completed: false }).next()
  expect(tasks.value?.items).toMatchObject([{ id: task.id, text: 'Call' }])
  expect(server.requests.flatMap(({ ignored }) => ignored)).toEqual([])
})

test('a new client: deal, contact and company in one request', async () => {
  const { amo } = await start()
  const made = await amo.leads.createComplex({
    lead: { name: 'New', tags: ['site'] },
    contact: { name: 'Visitor', fields: { PHONE: '375290000009' } },
    company: { name: 'Example Ltd' },
  })
  expect(made.merged).toBeFalse()
  const contact = await amo.contacts.get(made.contact_id ?? 0, { with: ['leads'] })
  expect(contact && phonesOf(contact)).toEqual(['375290000009'])
  expect(contact?._embedded.leads).toMatchObject([{ id: made.id }])
  const again = await amo.leads.createComplex({ lead: { name: 'Second' }, contact: { id: made.contact_id ?? 0 } })
  expect(again).toMatchObject({ contact_id: made.contact_id, company_id: null })
})

test('faults of all three parts are told at once, each with its place', async () => {
  const { amo, server } = await start()
  const wrong = amo.leads.createComplex({
    lead: { name: 'New', fields: { 999: 'x' } },
    contact: { name: 'Visitor', fields: { NOPE: 'y' } },
    company: { name: 'c'.repeat(300) },
  })
  await expect(wrong).rejects.toMatchObject({
    kind: 'invalid',
    faults: expect.arrayContaining([
      expect.objectContaining({ path: 'lead.fields.999' }),
      expect.objectContaining({ path: 'contact.fields.NOPE' }),
      expect.objectContaining({ path: 'company.name', code: 'too_long' }),
    ]),
  })
  await wrong.catch(() => undefined)
  expect(server.requests.filter(({ method }) => method !== 'GET')).toEqual([])
})

test('a misspelt key is an error, not a value lost in silence', async () => {
  const { amo } = await start({ leads: many(1) })
  /* From a settings row, where types do not help. */
  const change = JSON.parse('{ "pricee": 5 }')
  await expect(amo.leads.update(1, change)).rejects.toMatchObject({
    kind: 'invalid',
    faults: [{ path: 'pricee', code: 'unrecognized_keys' }],
  })
})

test('an update with nothing in it sends nothing and gives null', async () => {
  const { amo, server } = await start({ leads: many(1) })
  /* What `check` leaves of bad values, and words of which amo keeps nothing. Any PATCH accepts an incoming request. */
  for (const change of [{}, { fields: {} }, { tags: {} }]) {
    expect(await amo.leads.update(1, change)).toBeNull()
  }
  /* A word of which amo keeps nothing is told, never left out in silence. */
  for (const change of [{ name: '  ' }, { name: '😀', price: 5 }, { tags: { add: ['😀'] } }]) {
    await expect(amo.leads.update(1, change)).rejects.toMatchObject({ kind: 'invalid', faults: [{ code: 'empty' }] })
  }
  await amo.leads.link(1, {})
  const task = amo.tasks.create({ text: '😀', complete_till: AT })
  await expect(task).rejects.toMatchObject({ kind: 'invalid', faults: [{ path: 'text', code: 'empty' }] })
  expect(server.requests).toEqual([])
})

test('an answer that is not what was asked for is a failure, never «nothing found» and never «done»', async () => {
  const { amo, server } = await start({ leads: many(1) })
  const once = amo.with({ attempts: 1 })
  const unavailable = { kind: 'unavailable' }
  for (const trap of ['no_list', 'null_200', 'bad_element'] as const) {
    const remove = server.trap(trap)
    /* A page tells of a bad element by itself (`rejected`). */
    if (trap === 'bad_element') expect((await once.leads.pages().next()).value?.rejected).toHaveLength(1)
    else await expect(idsOf(once.leads.pages())).rejects.toMatchObject(unavailable)
    await expect(once.leads.byIds([1])).rejects.toMatchObject(unavailable)
    remove()
  }
  /* amo leaves out a word of `with` it does not know. */
  const card = { id: 1, name: null, responsible_user_id: 1, created_at: 1, updated_at: 1, custom_fields_values: null }
  const lead = { ...card, pipeline_id: 1, status_id: 1, _embedded: {} }
  const bare = clientOf({ fetch: async () => json(lead) })
  await expect(bare.leads.get(1, { with: ['contacts'] })).rejects.toMatchObject(unavailable)
  const odd = clientOf({ fetch: async () => json({}) })
  await expect(odd.leads.update(1, { price: 1 })).rejects.toMatchObject({ kind: 'unknown_outcome' })
})

const EDIT = 'PATCH /api/v4/leads'
/** A client of an amo that answers each request with the next of these, and what was sent to it. */
function answering(...answers: Response[]) {
  const sent: unknown[] = []
  const amo = clientOf({
    fetch: async (_url, { body }) => {
      sent.push(typeof body === 'string' ? JSON.parse(body) : undefined)
      return answers.shift() ?? json({}, 500)
    },
  })
  return { transport: amo.transport, sent }
}
const price = (id: number) => ({ id, price: 1 })
const written = (...ids: number[]) => json({ _embedded: { leads: ids.map((id) => ({ id, updated_at: 7 })) } })
const outcomes = async (changes: Promise<Changed[]>) => (await changes).map(({ outcome }) => outcome)

test('several are taken away once each; a refusal that names a stranger is no word about ours', async () => {
  const { transport, sent } = answering(json({ errors: { 999: 'Source not found' } }, 400))
  const removal = removeMany(transport, 'DELETE /api/v4/sources', [5, 5])
  await expect(removal).rejects.toMatchObject({ kind: 'not_found' })
  expect(sent).toEqual([[{ id: 5 }]])
})

test('a 404 where amo says 204 of what is not there is a fault of amo, not «there is none»', async () => {
  const amo = clientOf({ fetch: async () => json({ detail: 'Entity not found' }, 404) })
  await expect(amo.tasks.get(1)).rejects.toMatchObject({ kind: 'unavailable', status: 404 })
})

test('several changes are told one by one, in the order they were given', async () => {
  const { transport, sent } = answering(written(2))
  const changes = await changeMany(transport, EDIT, { key: 'leads', body: [price(1), price(2), { id: 3 }] })
  expect(changes).toEqual([
    { id: 1, outcome: 'missing', updated_at: null },
    { id: 2, outcome: 'written', updated_at: 7 },
    { id: 3, outcome: 'nothing', updated_at: null },
  ])
  expect(sent).toEqual([[price(1), price(2)]])
  expect(await outcomes(changeMany(transport, EDIT, { key: 'leads', body: [{ id: 3 }] }))).toEqual(['nothing'])
  expect(sent).toHaveLength(1)
})

test('one id twice, no id and too many at once are refused before anything is sent', async () => {
  const { transport, sent } = answering()
  const change = (body: { id: number }[], most?: number) => changeMany(transport, EDIT, { key: 'leads', body, most })
  await expect(change([price(1), price(2), price(1)])).rejects.toMatchObject({
    faults: [{ path: '2.id', code: 'twice' }],
  })
  await expect(change([price(0)])).rejects.toMatchObject({ kind: 'invalid' })
  await expect(change([price(1), price(2)], 1)).rejects.toMatchObject({ faults: [{ code: 'too_many', max: 1 }] })
  const create = writeMany(transport, 'POST /api/v4/leads', {
    key: 'leads',
    shape: z.unknown(),
    body: [{}, {}],
    most: 1,
  })
  await expect(create).rejects.toMatchObject({ faults: [{ code: 'too_many', max: 1 }] })
  expect(sent).toEqual([])
})

test.each<[string, object, Changed['outcome'][]]>([
  ['a text by the id', { errors: { 2: 'Lead not found' } }, ['written', 'missing', 'written']],
  ['a code by the id', { errors: { 2: { code: 404 } } }, ['written', 'missing', 'written']],
  [
    'a place in the request',
    { errors: [{ request_id: '1', errors: { code: 'EntityNotFound', path: 'id' } }] },
    ['written', 'missing', 'written'],
  ],
  /* Only of those that are not there is it known that amo writes the others. */
  ['no right', { errors: { 1: 'Not enough rights' } }, ['refused', 'unknown', 'unknown']],
])('a refusal of single ones told as %s: what has become of each', async (_way, refusal, expected) => {
  const { transport, sent } = answering(json({ detail: 'x', ...refusal }, 400))
  const body = [price(1), price(2), price(3)]
  expect(await outcomes(changeMany(transport, EDIT, { key: 'leads', body }))).toEqual(expected)
  expect(sent).toHaveLength(1)
})

test('over the plan a change of several refuses every deal by name, a change of one says so by its kind', async () => {
  const { amo, server } = await start({ leads: many(2) })
  server.trap('over_plan')
  const several = amo.leads.updateMany([
    { id: 1, price: 5 },
    { id: 2, price: 5 },
  ])
  expect(await outcomes(several)).toEqual(['refused', 'refused'])
  await expect(amo.leads.update(1, { price: 5 })).rejects.toMatchObject({ kind: 'over_plan' })
  expect(server.world.leads.get(1)?.price).not.toBe(5)
})

test('where one refused stops all, the others are sent once more without him', async () => {
  const { transport, sent } = answering(json({ detail: 'x', errors: { 2: 'Source not found' } }, 400), written(1))
  const body = [price(1), price(2)]
  const changes = await changeMany(transport, EDIT, { key: 'leads', body, isWhole: true })
  expect(changes).toEqual([
    { id: 1, outcome: 'written', updated_at: 7 },
    { id: 2, outcome: 'missing', updated_at: null },
  ])
  expect(sent).toEqual([body, [price(1)]])
})

test('a refusal that is not of single ones is thrown: nothing is known to be written', async () => {
  const fault = { request_id: '0', errors: [{ code: 'TooLong', path: 'name' }] }
  const answers = [json({ 'validation-errors': [fault] }, 400), json({ errors: { 9: 'Lead not found' } }, 400)]
  const { transport } = answering(...answers)
  const change = () => changeMany(transport, EDIT, { key: 'leads', body: [price(1)] })
  await expect(change()).rejects.toMatchObject({ kind: 'invalid' })
  await expect(change()).rejects.toMatchObject({ kind: 'not_found' })
  /* A failure that names nobody: the gateway has given up, and anything may have been written. */
  await expect(change()).rejects.toMatchObject({ kind: 'unknown_outcome' })
})

test('new ones come back in the order they were given, and all of them or it is not known', async () => {
  const made = (...places: number[]) =>
    json({ _embedded: { leads: places.map((place) => ({ id: 10 + place, request_id: String(place) })) } })
  const { transport, sent } = answering(made(1, 0), made(0))
  const create = () =>
    writeMany(transport, 'POST /api/v4/leads', { key: 'leads', shape: z.looseObject({ id: z.int() }), body: [{}, {}] })
  expect(await create()).toMatchObject([{ id: 10 }, { id: 11 }])
  /* What was named as made is not lost with the failure. */
  await expect(create()).rejects.toMatchObject({
    kind: 'unknown_outcome',
    faults: [
      { path: 'id', code: '10' },
      { path: 'leads', code: 'not_all' },
    ],
  })
  expect(await writeMany(transport, 'POST /api/v4/leads', { key: 'leads', shape: z.unknown(), body: [] })).toEqual([])
  expect(sent).toHaveLength(2)
})

test('taking away tells whether there was anything', async () => {
  const gone = json({ detail: 'Lead not found' }, 404)
  const { transport } = answering(new Response(null, { status: 204 }), gone, json({ detail: 'no' }, 400))
  const remove = () => removeOne(transport, 'DELETE /api/v4/sources/{id}', { path: { id: 1 } })
  expect(await remove()).toBeTrue()
  expect(await remove()).toBeFalse()
  await expect(remove()).rejects.toMatchObject({ kind: 'invalid' })
})

test('accepted is not done: what amo has only taken is of unknown outcome', async () => {
  const { amo, server } = await start({ leads: many(1), contacts: [{ id: 5, name: 'Known' }] })
  const unknown = { kind: 'unknown_outcome' }
  server.trap('accepted_202')
  await expect(amo.leads.link(1, { contacts: [5] })).rejects.toMatchObject(unknown)
  await expect(amo.unsorted.decline('abc')).rejects.toMatchObject(unknown)
  await expect(amo.unsorted.accept('abc')).rejects.toMatchObject(unknown)
  /* Who reads no answer is told that there is none. */
  expect(await amo.call('PATCH /api/v4/tasks/{id}', { path: { id: 1 }, body: { text: 'x' } })).toBeNull()
  const tie = { entity_id: 1, to_entity_id: 5, to_entity_type: 'contacts' }
  const half = clientOf({ fetch: async () => json({ _embedded: { links: [tie] } }) })
  await expect(half.leads.link(1, { contacts: [5, 6] })).rejects.toMatchObject(unknown)
})

test('tags are added and taken away one by one, the others stay', async () => {
  const { amo } = await start()
  const { id } = await amo.leads.create({ name: 'Deal', tags: ['a', 'b'] })
  await amo.leads.update(id, { tags: { add: ['c'], remove: ['a'] } })
  const lead = await amo.leads.get(id)
  expect(lead?._embedded.tags?.map(({ name }) => name).toSorted()).toEqual(['b', 'c'])
})

test('a link to nobody is loud, a link that is there already is no fault', async () => {
  const { amo } = await start({ leads: many(1), contacts: [{ id: 5, name: 'Known' }] })
  await amo.leads.link(1, { contacts: [5] })
  await amo.leads.link(1, { contacts: [5] })
  expect((await amo.leads.get(1, { with: ['contacts'] }))?._embedded.contacts).toHaveLength(1)
  await expect(amo.leads.link(1, { contacts: [6] })).rejects.toMatchObject({ kind: 'invalid' })
})

test('what does not exist is not_found for a change, a note and a task', async () => {
  const { amo } = await start()
  const task = { entity_type: 'leads', entity_id: 1, text: 'Call', complete_till: 1_900_000_000 } as const
  const call = { direction: 'inbound', duration: 1, source: 'example', phone: '375290000001' } as const
  for (const asking of [
    () => amo.leads.update(1, { price: 1 }),
    () => amo.leads.notes(1).add({ note_type: 'common', params: { text: 'x' } }),
    () => amo.tasks.create(task),
    () => amo.call('PATCH /api/v4/tasks/{id}', { path: { id: 1 }, body: { text: 'x' } }),
    () => amo.call('POST /api/v4/calls', { body: [call] }),
  ]) {
    await expect(asking()).rejects.toMatchObject({ kind: 'not_found' })
  }
})

test('an incoming request: added, found, accepted by nothing but its own way', async () => {
  const { amo } = await start()
  const { uid, lead_id, isNew } = await amo.unsorted.addForm(form('request-1'))
  expect(isNew).toBeTrue()
  expect(await amo.unsorted.get(uid)).toMatchObject({ source_uid: 'request-1', category: 'forms' })
  const lead = await amo.leads.get(lead_id ?? 0)
  if (!lead) throw new Error('no deal')
  expect(await amo.directory.isIncoming(lead)).toBeTrue()
  await amo.leads.notes(lead.id).add({ note_type: 'common', params: { text: 'does not accept it' } })
  expect(await amo.unsorted.get(uid)).not.toBeNull()
  expect(await amo.unsorted.accept(uid)).toMatchObject({ lead_id })
  expect(await amo.unsorted.get(uid)).toBeNull()
  await expect(amo.unsorted.accept(uid)).rejects.toMatchObject({ kind: 'not_found' })
})

test('a request accepted into a stage of another pipeline goes over to it, without a stage it stays in its own', async () => {
  const stages = (from: number) => ({
    _embedded: { statuses: [{ id: from, type: 1 }, { id: from + 1 }, { id: from + 2 }, { id: 142 }, { id: 143 }] },
  })
  const { amo } = await start({
    pipelines: [
      { id: 1, is_main: true, ...stages(1000) },
      { id: 2, ...stages(2000) },
    ],
  })
  const accepted = async (uid: string, to?: { status_id: number }) => {
    const request = await amo.unsorted.addForm({ ...form(uid), lead: { name: uid }, pipeline_id: 2 })
    await amo.unsorted.accept(request.uid, to)
    const lead = await amo.leads.get(request.lead_id ?? 0)
    return [lead?.pipeline_id, lead?.status_id]
  }
  expect(await accepted('a', { status_id: 1002 })).toEqual([1, 1002])
  expect(await accepted('b')).toEqual([2, 2001])
  /* Every pipeline has one. */
  expect(await accepted('c', { status_id: 142 })).toEqual([2, 142])
  const refused = await amo.unsorted.addForm({ ...form('d'), lead: { name: 'd' }, pipeline_id: 2 })
  expect((await refusalOf(amo.unsorted.accept(refused.uid, { status_id: 9 }))).faults[0]?.path).toBe('status_id')
  expect(await amo.unsorted.get(refused.uid)).not.toBeNull()
})

test('a request that stays in the list after its deal has gone is told by the stage of the deal', async () => {
  const { amo, server } = await start()
  const { uid, lead_id } = await amo.unsorted.addForm(form('request-1'))
  server.trap('request_stays', { times: 1 })
  await amo.leads.update(lead_id ?? 0, { status_id: 142 })
  const lead = await amo.leads.get(lead_id ?? 0)
  expect(await amo.unsorted.get(uid)).not.toBeNull()
  expect([lead?.status_id, lead && (await amo.directory.isIncoming(lead))]).toEqual([142, false])
})

test('a client who comes again keeps his card: his request is tied to it by its id', async () => {
  const { amo, server } = await start()
  const [contact, company] = [
    await amo.contacts.create({ name: 'Known' }),
    await amo.companies.create({ name: 'Firm' }),
  ]
  const [people, firms] = [server.world.contacts.size, server.world.companies.size]
  const known = { contact: { id: contact.id }, company: { id: company.id } }
  const { uid, lead_id, contact_id } = await amo.unsorted.addForm(form('request-1', known))
  expect(contact_id).toBe(contact.id)
  const lead = await amo.leads.get(lead_id ?? 0, { with: ['contacts'] })
  expect(lead?._embedded.contacts).toMatchObject([{ id: contact.id }])
  expect(lead?._embedded.companies).toMatchObject([{ id: company.id }])
  await amo.unsorted.decline(uid)
  expect((await amo.contacts.get(contact.id))?.name).toBe('Known')
  /* Nobody of that number: nothing is made. */
  const stranger = amo.unsorted.addForm(form('request-2', { contact: { id: 999_999 } }))
  await expect(stranger).rejects.toMatchObject({ kind: 'not_found' })
  expect([server.world.contacts.size, server.world.companies.size]).toEqual([people, firms])
  expect(server.world.unsorted.size).toBe(0)
})

test('a request whose answer was lost is sent again and found, not doubled', async () => {
  const { amo, server } = await start()
  server.trap('lost_answer', { on: 'POST /api/v4/leads/unsorted/forms', times: 1 })
  await expect(amo.unsorted.addForm(form('request-1'))).rejects.toMatchObject({ kind: 'unknown_outcome' })
  const again = await amo.unsorted.addForm(form('request-1'))
  expect(again.isNew).toBeFalse()
  expect(await amo.unsorted.get(again.uid)).toMatchObject({ source_uid: 'request-1' })
  expect(server.world.unsorted.size).toBe(1)
})

test('visitors without names within one second are all kept, and each finds his own again', async () => {
  const { amo, server } = await start()
  const phones = ['375290000001', '375290000002', '375290000003']
  const visit = (phone: string) =>
    amo.unsorted.addForm(form(`request-${phone}`, { contact: { fields: { PHONE: phone } } }))
  const added = []
  for (const phone of phones) added.push(await visit(phone))
  expect(added.map(({ isNew }) => isNew)).toEqual([true, true, true])
  expect(server.world.unsorted.size).toBe(3)
  /* The form of the client keeps its name but for those amo cannot tell apart. */
  const formIds = [...server.world.unsorted.values()].map(({ metadata }) => metadata.form_id)
  expect(formIds).toEqual(['1', `1/request-${phones[1]}`, `1/request-${phones[2]}`])
  for (const [index, { contact_id }] of added.entries()) {
    const contact = await amo.contacts.get(contact_id ?? 0)
    expect(contact && phonesOf(contact)).toEqual([phones[index] ?? ''])
  }
  for (const [index, phone] of phones.entries()) {
    expect(await visit(phone)).toMatchObject({ uid: added[index]?.uid, isNew: false })
  }
  expect(server.world.unsorted.size).toBe(3)
  /* Two clicks at once. */
  const twice = await Promise.all([visit('375290000004'), visit('375290000004')])
  expect(twice.filter(({ isNew }) => isNew)).toHaveLength(1)
  expect(server.world.unsorted.size).toBe(4)
})

test('a namesake’s request is sent marked, and an answer lost there does not make a second one', async () => {
  const { amo, server } = await start()
  await amo.unsorted.addForm(form('request-1'))
  const second = form('request-2')
  /* Another form, another second: no namesake at all. */
  await amo.unsorted.addForm(form('request-3', { created_at: AT + 1 }))
  let posts = 0
  const losing = createAmo({
    origin: ORIGIN,
    tokens: { get: () => 'key' },
    writes: 'on',
    async fetch(url, init) {
      const answer = await server.fetch(url, init)
      if (init.method === 'POST') posts += 1
      if (posts === 2) throw new TypeError('the connection was closed')
      return answer
    },
  })
  await expect(losing.unsorted.addForm(second)).rejects.toMatchObject({ kind: 'unknown_outcome' })
  expect(await amo.unsorted.addForm(second)).toMatchObject({ isNew: false })
  expect([...server.world.unsorted.values()].map(({ source_uid }) => source_uid)).toEqual([
    'request-1',
    'request-3',
    'request-2',
  ])
})

test('the request of another site with the same count is not taken for ours, nor another call', async () => {
  const { amo, server } = await start()
  const { metadata } = form('1')
  /* Within one second a list has no order: among many the first one is seldom ours. */
  const formIds = ['2', '3', '4', '5', '6', '7']
  await amo.unsorted.addForm(form('1', { created_at: AT + 5 }))
  for (const form_id of formIds) await amo.unsorted.addForm(form('1', { metadata: { ...metadata, form_id } }))
  const mine = await amo.unsorted.addForm(form('1'))
  expect(await amo.unsorted.addForm(form('1'))).toEqual({ ...mine, isNew: false })

  const call = (uid: string, more: object = {}) => ({
    ...callOf(uid),
    metadata: { ...callOf(uid).metadata, ...more },
  })
  /* Each differs from the first in one thing, under the same id. */
  const callers = ['1', '2', '3', '4', '5'].map((last) => ({ from: `37529000001${last}` }))
  const calls = [{}, { called_at: AT + 1 }, { called_at: AT - 1 }, { service_code: 'another' }, ...callers]
  const added = []
  for (const more of calls) added.push(await amo.unsorted.addCall(call('told anew', more)))
  for (const [index, more] of calls.entries()) {
    const again = await amo.unsorted.addCall(call('another id', more))
    expect(again).toEqual({ ...added[index]!, isNew: false })
  }
  expect(server.world.unsorted.size).toBe(17)
})

test('a visitor whose card the lost request has made is known by its id the second time, and is no second request', async () => {
  const { amo, server } = await start()
  server.trap('lost_answer', { on: 'POST /api/v4/leads/unsorted/forms', times: 1 })
  const sent = async () => {
    const [known] = await amo.contacts.byPhone('375290000001')
    const contact = known ? { id: known.id } : { name: 'Ann', fields: { PHONE: '375290000001' } }
    return amo.unsorted.addForm(form('request-1', { contact }))
  }
  await expect(sent()).rejects.toMatchObject({ kind: 'unknown_outcome' })
  expect(await sent()).toMatchObject({ isNew: false })
  expect([server.world.unsorted.size, server.world.contacts.size]).toEqual([1, 1])
})

test('contacts and companies are asked by the same code', async () => {
  const { amo } = await start()
  const nameOf = async (clients: Clients, phone: string) => {
    const { id } = await clients.create({ name: phone, fields: { PHONE: phone } })
    const found = await clients.byPhone(phone, { with: ['leads'] })
    for await (const { items } of clients.pages({ query: phone })) expect(items.map((one) => one.id)).toEqual([id])
    return found.map(({ name, _embedded }) => [name, _embedded.leads.length])
  }
  expect(await nameOf(amo.contacts, '375290000001')).toEqual([['375290000001', 0]])
  expect(await nameOf(amo.companies, '375290000002')).toEqual([['375290000002', 0]])
})

test('what amo calls a duplicate and does not show is an error, not a second request', async () => {
  const sent: string[] = []
  const amo = clientOf({
    fetch: async (url, { method = '' }) => {
      sent.push(method)
      if (method === 'POST') return json({ detail: 'Duplicated data' }, 400)
      const category = new URL(url).searchParams.get('filter[category][]')
      const stranger = { uid: 'x', category, pipeline_id: 1, created_at: AT - 1, _embedded: {} }
      return json({ _embedded: { unsorted: [stranger] }, _links: { next: {} } })
    },
  })
  /* Not «unavailable»: what is sent again after a manager has accepted it makes a second deal. */
  const refused = { kind: 'unknown_outcome', faults: [{ path: 'source_uid', code: 'duplicate' }] }
  await expect(amo.unsorted.addForm(form('request-1', { contact: undefined }))).rejects.toMatchObject(refused)
  await expect(amo.unsorted.addCall(callOf('call-1'))).rejects.toMatchObject(refused)
  /* One look each: the newest come first, so what is older than the request is not walked through. */
  expect(sent).toEqual(['POST', 'GET', 'POST', 'GET'])
})

test('a call is looked for back to the earlier of its two moments', async () => {
  const metadata = { called_at: AT, service_code: 'example' }
  const request = { category: 'sip', pipeline_id: 1, _embedded: {}, metadata }
  const pages = [
    { ...request, uid: 'theirs', created_at: AT - 50 },
    { ...request, uid: 'ours', created_at: AT - 100, source_uid: 'call-1' },
  ]
  const amo = clientOf({
    fetch: async (url, { method }) => {
      if (method === 'POST') return json({ detail: 'Duplicated data' }, 400)
      const found = pages[Number(new URL(url).searchParams.get('page')) - 1]
      return json({ _embedded: { unsorted: [found] }, _links: { next: {} } })
    },
  })
  const added = await amo.unsorted.addCall({ ...callOf('call-1'), created_at: AT - 100 })
  expect(added).toMatchObject({ uid: 'ours', isNew: false })
})

test('a filter amo has not applied does not hand over strangers', async () => {
  const note = (id: number, note_type: string, updated_at: number) => {
    return { id, entity_type: 'leads' as const, entity_id: 1, note_type, updated_at, params: { text: 'x' } }
  }
  const task = { entity_type: 'leads' as const, entity_id: 1, text: 'Call', is_completed: false }
  const { amo, server } = await start({
    leads: many(2),
    contacts: [{ id: 1 }],
    notes: [note(1, 'common', AT), note(2, 'service_message', AT), note(3, 'common', AT - 100)],
    tasks: [
      { ...task, id: 1 },
      { ...task, id: 2, entity_id: 2 },
      { ...task, id: 3, is_completed: true },
      { ...task, id: 4, entity_type: 'contacts' },
    ],
  })
  await amo.unsorted.addForm(form('request-1'))
  await amo.unsorted.addCall(callOf('call-1'))
  /* amo compares the ends of a range of notes strictly: they are asked for with a second to spare. */
  expect(await idsOf(amo.leads.notes(1).pages({ updated: { from: AT, to: AT } }))).toEqual([1, 2])
  server.trap('filters_ignored')
  expect(await idsOf(amo.leads.notes(1).pages({ note_type: ['common'], updated: { from: AT } }))).toEqual([1])
  const tasks = amo.tasks.pages({ entity_type: 'leads', entity_id: [1], is_completed: false })
  expect(await idsOf(tasks)).toEqual([1])
  const categories: string[] = []
  for await (const { items } of amo.unsorted.pages({ category: ['forms'] })) {
    categories.push(...items.map(({ category }) => category))
  }
  expect(categories).toEqual(['forms'])
  /* No card asked for is no task: amo would leave the empty filter out. */
  expect(await idsOf(amo.tasks.pages({ entity_type: 'leads', entity_id: [] }))).toEqual([])
})

test('one call told twice is one request', async () => {
  const { amo, server } = await start()
  const first = await amo.unsorted.addCall(callOf('call-1'))
  const second = await amo.unsorted.addCall(callOf('call-1-again'))
  expect(second).toEqual({ ...first, isNew: false })
  expect(server.world.unsorted.size).toBe(1)
})

test('an emoji does not take the rest of the text with it', async () => {
  const { amo } = await start()
  const { id } = await amo.leads.create({ name: 'Roof 😀 urgent ✅', tags: ['a 😀 b'] })
  const lead = await amo.leads.get(id)
  expect(lead?.name).toBe('Roof  urgent ✅')
  expect(lead?._embedded.tags?.map(({ name }) => name)).toEqual(['a  b'])
  /* A new card is made without what is nothing to amo; a client who has typed only an emoji is not lost. */
  const nameless = await amo.unsorted.addForm(
    form('request-1', {
      lead: { name: ' ', tags: ['😀', 'site'] },
      contact: { name: '🔥', fields: { PHONE: '375290000009' } },
    }),
  )
  const request = await amo.leads.get(nameless.lead_id ?? 0)
  expect(request).toMatchObject({ name: `Сделка #${nameless.lead_id}`, _embedded: { tags: [{ name: 'site' }] } })
  const made = await amo.contacts.create({ first_name: '😀 Anna', fields: { PHONE: '😀375290000001' } })
  const card = await amo.contacts.get(made.id)
  expect(card?.first_name?.trim()).toBe('Anna')
  expect(card && phonesOf(card)).toEqual(['375290000001'])
  await expect(amo.leads.notes(id).add({ note_type: 'common', params: { text: '😀' } })).rejects.toMatchObject({
    faults: [{ path: 'params.text', code: 'empty' }],
  })
})

test('a declined request leaves no deal, a call is a request too', async () => {
  const { amo } = await start()
  const { uid, lead_id } = await amo.unsorted.addCall(callOf('call-1'))
  await amo.unsorted.decline(uid)
  expect(await amo.unsorted.get(uid)).toBeNull()
  expect(await amo.leads.get(lead_id ?? 0)).toBeNull()
})
