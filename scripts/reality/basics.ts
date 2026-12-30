import { type Amo, dayOf, fieldValue, fieldValues, phonesOf } from '../../src/index.ts'
import { first, type Json, refusal, type Section, type Side, type Tell, until } from './side.ts'

/* DEALS, CONTACTS, COMPANIES, their fields, notes, tasks and links, the incoming requests: what the forms of a site need. */

const OPTIONS = ['Red', 'Green', '12'].map((value, index) => ({ value, sort: index + 1 }))
const FIELDS: { type: string; name: string; enums?: typeof OPTIONS }[] = [
  'text numeric checkbox date date_time url textarea birthday streetaddress smart_address legal_entity'
    .split(' ')
    .map((type) => ({ type, name: type })),
  ['select', 'multiselect', 'radiobutton'].map((type) => ({ type, name: type, enums: OPTIONS })),
].flat()

const PIPELINE = '/api/v4/leads/pipelines'
const phone = (value: string, more: Json = {}) => ({ field_code: 'PHONE', values: [{ value, ...more }] })

/** The conversation. `tell` notes an answer under a name; the rest only prepares. */
async function talk(side: Side, tell: Tell): Promise<void> {
  const { ask, name } = side
  const say = async (what: string, method: string, path: string, body?: unknown) => {
    const reply = await ask(method, path, body)
    tell(what, reply)
    return reply
  }

  const account = (await ask('GET', '/api/v4/account')).body
  name('<account>', account.id)
  const me = name('<me>', account.current_user_id)
  const pipeline = first(await ask('GET', PIPELINE), 'pipelines')
  name('<pipeline>', pipeline?.id)
  const stages: number[] = pipeline?._embedded.statuses.slice(0, 3).map((stage: Json) => stage.id)
  const [incoming = 0, first_ = 0, second = 0] = stages
  for (const [index, id] of stages.entries()) name(`<stage ${index}>`, id)
  const fields = new Map<string, Json>()
  for (const entity of ['leads', 'contacts']) {
    for (const field of (await ask('GET', `/api/v4/${entity}/custom_fields?limit=250`)).body._embedded.custom_fields) {
      fields.set(field.code ?? field.name, field)
      name(`<field ${field.code ?? field.name}>`, field.id)
      for (const { id, value } of field.enums ?? []) name(`<option ${value}>`, id)
    }
  }
  const field = (type: string): number => fields.get(type)?.id
  const option = (type: string, place: number): number => fields.get(type)?.enums[place].id

  /* What is not there. */
  for (const path of ['leads', 'contacts', 'companies', 'tasks', 'leads/notes', 'leads/unsorted']) {
    await say(`missing ${path}`, 'GET', `/api/v4/${path}/1`)
  }
  await say('missing person', 'GET', '/api/v4/users/1')
  await say('nobody', 'GET', '/api/v4/users/0')
  await say('missing field', 'GET', '/api/v4/leads/custom_fields/1')
  await say('missing pipeline', 'GET', `${PIPELINE}/1`)
  await say('missing stage', 'GET', `${PIPELINE}/${pipeline?.id}/statuses/1`)
  await say('stage', 'GET', `${PIPELINE}/${pipeline?.id}/statuses/${incoming}`)
  await say('unknown path', 'GET', '/api/v4/nothing')
  await say('an id that is no number', 'GET', '/api/v4/leads/abc')
  await say('empty list', 'GET', '/api/v4/leads')

  /* Creating. */
  const made = await say('new deal', 'POST', '/api/v4/leads', [
    { name: 'Deal', status_id: first_, pipeline_id: pipeline?.id },
  ])
  const lead = name('<lead>', first(made, 'leads')?.id)
  const path = `/api/v4/leads/${lead}`
  await say('the deal', 'GET', `${path}?with=contacts,catalog_elements,loss_reason`)
  await say('deals of nought', 'GET', '/api/v4/leads/0')
  await say('an unknown filter', 'GET', '/api/v4/leads?filter[nonsense]=1')
  await say('an unknown with', 'GET', '/api/v4/leads?with=nonsense')
  await say('page beyond the end', 'GET', '/api/v4/leads?page=2')
  await say('a deal among the incoming', 'POST', '/api/v4/leads', [{ name: 'Deal', status_id: incoming }])
  await say('nothing to create', 'POST', '/api/v4/leads', [])
  await say('an object for a list', 'POST', '/api/v4/leads', { name: 'Deal' })
  await say('broken body', 'PATCH', path, '{"price":')
  await say('one bad of two', 'POST', '/api/v4/leads', [{ name: 'Good' }, { name: 'Bad', status_id: 1 }])

  /* Changing. */
  const change = async (what: string, body: unknown) => {
    await say(what, 'PATCH', path, body)
    const { name: called, price, status_id, custom_fields_values, _embedded } = (await ask('GET', path)).body
    tell(`${what}, then`, {
      status: 200,
      type: '',
      body: { called, price, status_id, custom_fields_values, ..._embedded },
    })
  }
  await change('price', { price: 100 })
  await change('price in a string', { price: '200' })
  await change('price of half', { price: 10.5 })
  await change('no price', { price: null })
  await change('no name', { name: null })
  await change('emoji', { name: 'deal 😀 end' })
  await change('long name', { name: 'я'.repeat(300) })
  await change('unknown key', { nonsense: 1, price: 7 })
  await change('nothing', {})
  await change('bad stage', { status_id: 1 })
  await change('stage of the incoming', { status_id: incoming })
  await change('bad person', { responsible_user_id: 1 })
  await change('tags', { _embedded: { tags: [{ name: 'a' }] } })
  await change('other tags', { _embedded: { tags: [{ name: 'b' }] } })
  await change('a tag more', { tags_to_add: [{ name: 'x, y' }] })
  await change('a tag less', { tags_to_delete: [{ name: 'b' }] })
  await change('no tags', { _embedded: { tags: null } })
  await say('a deal that is not', 'PATCH', '/api/v4/leads/1', { price: 7 })

  /* Values of fields. */
  const VALUES: [string, unknown][] = [
    ['text', [{ value: 'a & <b>c</b> "d"' }]],
    ['text', [{ value: 12 }]],
    ['text', [{ value: '' }]],
    ['text', []],
    ['text', [{ value: 'я'.repeat(256) }]],
    ['text', [{ value: 'я'.repeat(257) }]],
    ['text', [{ value: null }]],
    ['text', [{ value: 'a' }, { value: 'b' }]],
    ['numeric', [{ value: 12.5 }]],
    ['numeric', [{ value: '12.50' }]],
    ['numeric', [{ value: '12,5' }]],
    ['numeric', [{ value: 0 }]],
    ['numeric', null],
    ['checkbox', [{ value: true }]],
    ['checkbox', [{ value: '1' }]],
    ['checkbox', [{ value: false }]],
    ['date', [{ value: 1_798_545_600 }]],
    ['date', [{ value: '2026-12-31T10:00:00+00:00' }]],
    ['date', [{ value: '2026-12-31T22:00:00Z' }]],
    ['date', [{ value: '2026-12-31' }]],
    ['date', [{ value: '1798545600' }]],
    ['date', [{ value: '' }]],
    ['date', [{ value: null }]],
    ['date', null],
    ['date_time', [{ value: 1_798_545_600 }]],
    ['date_time', [{ value: '2026-12-31T22:00:00+03:00' }]],
    ['birthday', [{ value: '1990-06-30T10:00:00+00:00' }]],
    ['url', [{ value: 'https://example.com/a?b=1&c=2' }]],
    ['url', [{ value: 'just text' }]],
    ['url', [{ value: `https://example.com/${'a'.repeat(1981)}` }]],
    ['textarea', [{ value: 'a\nb\r\nc 😀' }]],
    ['textarea', [{ value: 'я'.repeat(26_001) }]],
    ['streetaddress', [{ value: 'a'.repeat(1000) }]],
    [
      'smart_address',
      [
        { value: 'Minsk', enum_code: 'city' },
        { value: 'BY', enum_code: 'country' },
      ],
    ],
    ['smart_address', [{ value: 'Main 1', enum_code: 'address_line_1' }]],
    ['smart_address', [{ value: 'Minsk' }]],
    ['legal_entity', [{ value: { name: 'Example Ltd', vat_id: '100000001' } }]],
    ['legal_entity', [{ value: 'Example Ltd' }]],
    ['select', [{ value: 'Red' }]],
    ['select', [{ value: 'red' }]],
    ['select', [{ enum_id: option('select', 1) }]],
    ['select', [{ enum_id: 1 }]],
    ['select', [{ value: 'Red' }, { value: 'Green' }]],
    ['select', null],
    ['radiobutton', [{ value: 'Green' }]],
    ['multiselect', [{ value: 'Red' }, { enum_id: option('multiselect', 2) }]],
    ['multiselect', [{ value: 'Green' }]],
    ['multiselect', [{ value: 'Red' }, { value: 'Blue' }]],
    ['multiselect', null],
    ['multiselect', [{ value: '12' }, { value: 'Green' }, { value: 'Red' }]],
  ]
  for (const [index, [type, values]] of VALUES.entries()) {
    const what = `${index}. ${type} = ${JSON.stringify(values)
      ?.replaceAll(/\d{6,}/gu, '…')
      .slice(0, 60)}`
    const reply = await ask('PATCH', path, { custom_fields_values: [{ field_id: field(type), values }] })
    const kept = (await ask('GET', path)).body.custom_fields_values?.find((one: Json) => one.field_id === field(type))
    tell(what, { ...reply, body: { answer: reply.status === 200 ? 'taken' : reply.body, kept } })
  }
  await say('unknown field', 'PATCH', path, { custom_fields_values: [{ field_id: 1, values: [{ value: 'x' }] }] })
  await say('unknown code', 'PATCH', path, { custom_fields_values: [{ field_code: 'NOPE', values: [{ value: 'x' }] }] })
  await say('field of a contact', 'PATCH', path, {
    custom_fields_values: [{ ...phone('1'), field_code: undefined, field_id: field('PHONE') }],
  })

  /* Contacts and links. */
  const contact = name(
    '<contact>',
    first(
      await say('new contact', 'POST', '/api/v4/contacts', [
        { name: 'Contact', custom_fields_values: [phone('+375 29 000-00-01')], request_id: 'mark' },
      ]),
      'contacts',
    )?.id,
  )
  const card = `/api/v4/contacts/${contact}`
  await say('the contact', 'GET', `${card}?with=leads`)
  for (const [what, values] of [
    ['other phones', [{ value: '375290000002', enum_code: 'MOB' }, { value: '80290000003' }]],
    ['phone of no kind', [{ value: '1', enum_code: 'NOPE' }]],
    ['phone as a number', [{ value: 375_290_000_002 }]],
    ['phone again', [{ value: '+375 29 000-00-01' }]],
  ] as const) {
    await say(what, 'PATCH', card, { custom_fields_values: [{ field_code: 'PHONE', values }] })
    tell(`${what}, then`, { status: 200, type: '', body: (await ask('GET', card)).body.custom_fields_values })
  }
  await say('a contact that is not', 'PATCH', '/api/v4/contacts/1', { name: 'x' })
  for (const query of ['375290000001', '290000001', '80290000001', 'Contact', '12', '0', '00']) {
    await say(`search ${query}`, 'GET', `/api/v4/contacts?query=${query}`)
  }
  await say('link', 'POST', `${path}/link`, [{ to_entity_id: contact, to_entity_type: 'contacts' }])
  await say('link again', 'POST', `${path}/link`, [{ to_entity_id: contact, to_entity_type: 'contacts' }])
  await say('link to nobody', 'POST', `${path}/link`, [{ to_entity_id: 1, to_entity_type: 'contacts' }])
  await say('links', 'GET', `${path}/links`)
  await say('the linked deal', 'GET', `${path}?with=contacts`)
  await say('unlink', 'POST', `${path}/unlink`, [{ to_entity_id: contact, to_entity_type: 'contacts' }])
  await say('no links', 'GET', `${path}/links`)
  const complex = await say('deal, contact and company at once', 'POST', '/api/v4/leads/complex', [
    {
      name: 'Complex',
      _embedded: { contacts: [{ name: 'Second' }], companies: [{ name: 'Company' }], tags: [{ name: 'a' }] },
    },
  ])
  const company = name('<company>', complex.body?.[0]?.company_id)
  name('<complex lead>', complex.body?.[0]?.id)
  name('<complex contact>', complex.body?.[0]?.contact_id)
  await say('its company', 'GET', `/api/v4/companies/${company}?with=contacts,leads`)
  await say('two contacts at once', 'POST', '/api/v4/leads/complex', [
    { name: 'x', _embedded: { contacts: [{ name: 'a' }, { name: 'b' }] } },
  ])
  const lonely = await say('a deal with a contact that is not', 'POST', '/api/v4/leads', [
    { name: 'Lonely', _embedded: { contacts: [{ id: 1 }] } },
  ])
  const lonelyId = name('<lonely>', first(lonely, 'leads')?.id)
  await say('it came without', 'GET', `/api/v4/leads/${lonelyId}?with=contacts`)

  /* Notes and tasks. */
  const note = async (what: string, body: unknown, at = path) => say(what, 'POST', `${at}/notes`, [body])
  const written = first(await note('note', { note_type: 'common', params: { text: 'a & <b>c</b>' } }), 'notes')?.id
  await say('the note', 'GET', `/api/v4/leads/notes/${written}`)
  await note('message of a service', {
    note_type: 'extended_service_message',
    params: { service: 'Example', text: 'done' },
  })
  await note('call', {
    note_type: 'call_in',
    params: { uniq: 'u', duration: 5, source: 'Example', link: 'https://example.com', phone: '375290000001' },
  })
  await note('note of no kind', { note_type: 'nope', params: { text: 'x' } })
  await note('note without a text', { note_type: 'common', params: {} })
  await note('long note', { note_type: 'common', params: { text: 'a'.repeat(20_001) } })
  await note('note for nobody', { note_type: 'common', params: { text: 'x' } }, '/api/v4/leads/1')
  const calls = await say('calls', 'GET', `${path}/notes?filter[note_type][]=call_in`)
  const at: number = calls.body?._embedded?.notes[0].updated_at
  for (const [from, to] of [
    [0, 0],
    [-1, 0],
    [0, 1],
    [-1, 1],
  ] as const) {
    const range = `filter[updated_at][from]=${at + from}&filter[updated_at][to]=${at + to}`
    const found = await ask('GET', `${path}/notes?filter[note_type][]=call_in&${range}`)
    tell(`notes within ${from}…${to} seconds`, { status: found.status, type: '', body: '' })
  }
  const till = Math.floor(Date.now() / 1000) + 3600
  const task = { text: 'Task', complete_till: till, entity_id: lead, entity_type: 'leads' }
  const planned = first(await say('task', 'POST', '/api/v4/tasks', [task]), 'tasks')?.id
  const known = await ask('GET', `/api/v4/tasks/${planned}`)
  tell('the task', { ...known, body: { ...known.body, complete_till: known.body.complete_till === till } })
  await say('task for nobody', 'POST', '/api/v4/tasks', [{ ...task, entity_id: 1 }])
  await say('task without a term', 'POST', '/api/v4/tasks', [{ text: 'Task' }])
  await say('task done', 'PATCH', `/api/v4/tasks/${planned}`, { is_completed: true, result: { text: 'done' } })
  await say(
    'open tasks',
    'GET',
    `/api/v4/tasks?filter[entity_type]=leads&filter[entity_id][]=${lead}&filter[is_completed]=0`,
  )
  /* amo moves the deal once more when it has settled the task: the borders are asked anew around the moment of now. */
  const dealsAround = async () => {
    const { updated_at: changed } = (await ask('GET', path)).body
    const range = (from: number, to: number) =>
      `filter[updated_at][from]=${changed + from}&filter[updated_at][to]=${changed + to}`
    const found: [string, number][] = []
    for (const [from, to] of [
      [0, 0],
      [-1, 0],
      [0, 1],
      [-1, 1],
    ] as const) {
      const { status } = await ask('GET', `/api/v4/leads?filter[id][]=${lead}&${range(from, to)}`)
      found.push([`${from}…${to}`, status])
    }
    return found
  }
  const around = await until('deals around a moment', dealsAround, (found) => found.at(-1)?.[1] === 200)
  for (const [range, status] of around) tell(`deals within ${range} seconds`, { status, type: '', body: '' })

  /* Incoming requests. */
  const now = Math.floor(Date.now() / 1000)
  const form = (source_uid: string, called: string) => ({
    source_name: 'Example',
    source_uid,
    created_at: now,
    pipeline_id: pipeline?.id,
    _embedded: {
      leads: [{ name: called }],
      contacts: [{ name: 'Visitor', custom_fields_values: [phone('375290000011')] }],
      companies: [{ name: 'Visitor company' }],
    },
    metadata: {
      form_id: '1',
      form_name: 'Form',
      form_page: 'https://example.com',
      form_sent_at: now,
      ip: '192.0.2.1',
      referer: 'https://example.com',
    },
  })
  const receive = async (mark: string, what = `request ${mark}`, uid = mark) => {
    const reply = await say(what, 'POST', '/api/v4/leads/unsorted/forms', [form(`${now}-${uid}`, `Request ${mark}`)])
    const request = first(reply, 'unsorted')
    const own = request?._embedded
    return { uid: request?.uid, lead: own?.leads[0]?.id, contact: own?.contacts[0]?.id }
  }
  const state = async (what: string, id: number) => {
    const { status_id, responsible_user_id, group_id } = (await ask('GET', `/api/v4/leads/${id}`)).body
    tell(what, { status: 200, type: '', body: { status_id, responsible_user_id, group_id } })
  }
  const one = await receive('one')
  await receive('one', 'the same request again')
  await receive('one', 'the same with an id of its own', 'another')
  const seen = await ask('GET', `/api/v4/leads/unsorted/${one.uid}`)
  tell('the request', {
    ...seen,
    body: { ...seen.body, source_uid: '', metadata: Object.keys(seen.body.metadata).toSorted() },
  })
  await state('its deal', one.lead)
  await ask('POST', `/api/v4/leads/${one.lead}/notes`, [{ note_type: 'common', params: { text: 'x' } }])
  await state('its deal after a note', one.lead)
  await say('its contact changed', 'PATCH', `/api/v4/contacts/${one.contact}`, { name: 'Visitor' })
  await state('its deal after that', one.lead)
  await say('its deal changed', 'PATCH', `/api/v4/leads/${one.lead}`, { price: 5 })
  await state('it is accepted', one.lead)
  await say('the request is gone', 'GET', `/api/v4/leads/unsorted/${one.uid}`)
  await receive('one', 'the same after a PATCH')
  const two = await receive('two')
  name('<request lead>', two.lead)
  name('<request contact>', two.contact)
  await say('accepted into no stage', 'POST', `/api/v4/leads/unsorted/${two.uid}/accept`, { user_id: me, status_id: 1 })
  await say('accepted', 'POST', `/api/v4/leads/unsorted/${two.uid}/accept`, { user_id: me, status_id: second })
  await state('the accepted deal', two.lead)
  await say('accepted twice', 'POST', `/api/v4/leads/unsorted/${two.uid}/accept`, { user_id: me })
  await receive('two', 'the same after an accept')
  const three = await receive('three')
  await ask('DELETE', `/api/v4/leads/unsorted/${three.uid}/decline`, { user_id: me })
  await say('the declined deal', 'GET', `/api/v4/leads/${three.lead}`)
  await receive('three', 'the same after a decline')
}

/** The library itself at work, with what a site and a telephony send. */
async function work(amo: Amo): Promise<Json> {
  const told: Json = {}
  const { current_user_id } = await amo.account.get()
  const [pipeline] = await amo.directory.pipelines()
  const [, first_] = pipeline?._embedded.statuses ?? []
  const idOf = new Map((await amo.directory.fields('leads')).map((one) => [one.name, one.id]))
  const by = (named: Json) => Object.fromEntries(Object.entries(named).map(([type, value]) => [idOf.get(type), value]))
  const at = Math.floor(Date.now() / 1000)

  told.people = [(await amo.directory.person(current_user_id ?? 0)) !== null, await amo.directory.person(1)]
  told.nothing = [await amo.leads.get(1), (await amo.leads.byIds([1, 2])).size]
  const values = {
    text: 'a 😀 b',
    numeric: '12.50',
    checkbox: true,
    date: '2026-12-31',
    birthday: '1990-06-30',
    date_time: '2026-12-31T10:00:00Z',
    url: 'https://example.com',
    select: 'Green',
    multiselect: ['Red', '12'],
    smart_address: [{ value: 'Minsk', enum_code: 'city' }],
    legal_entity: [{ value: { name: 'Example Ltd' } }],
  }
  const { id: known } = await amo.contacts.create({ name: 'Known', fields: { PHONE: '+375 29 000-00-01' } })
  const { id } = await amo.leads.create({
    name: 'Site 😀 request',
    status_id: first_?.id,
    pipeline_id: pipeline?.id,
    price: 100,
    tags: ['site', 'a, b'],
    contacts: [known],
    fields: { ...by(values), UTM_SOURCE: 'x 😀 y' },
  })
  const read = async () => {
    const lead = await amo.leads.get(id, { with: ['contacts'] })
    if (!lead) throw new Error('the deal is gone')
    const kept = Object.keys(values).map((name) => [name, fieldValues(lead, idOf.get(name) ?? 0)])
    return {
      name: lead.name,
      price: lead.price,
      tags: lead._embedded.tags?.map((tag) => tag.name).toSorted(),
      contacts: lead._embedded.contacts.map((contact) => contact.id === known),
      day: fieldValues(lead, idOf.get('date') ?? 0).map((seconds) => dayOf(Number(seconds))),
      utm: fieldValue(lead, 'UTM_SOURCE'),
      ...Object.fromEntries(kept),
    }
  }
  told.created = await read()
  await amo.leads.update(id, {
    price: 5,
    tags: { add: ['c'], remove: ['site'] },
    fields: by({ text: null, date: null, select: 'Red' }),
  })
  told.changed = await read()
  told.refused = [
    await refusal(amo.leads.update(1, { price: 1 })),
    await refusal(amo.companies.update(1, { name: 'x' })),
    await refusal(amo.leads.link(id, { contacts: [1] })),
    await refusal(amo.leads.notes(1).add({ note_type: 'common', params: { text: 'x' } })),
    await refusal(amo.tasks.create({ text: 'x', complete_till: at, entity_type: 'leads', entity_id: 1 })),
    await refusal(amo.leads.update(id, { status_id: 1 })),
  ]
  const { value: page } = await amo.contacts.pages({ query: '375290000001', with: ['leads'] }).next()
  told.found = page?.items.map((contact) => [contact.id === known, phonesOf(contact), contact._embedded.leads.length])
  told.complex = Object.keys(
    await amo.leads.createComplex({
      lead: { name: 'Complex' },
      contact: { first_name: 'New' },
      company: { name: 'Firm' },
    }),
  )
  await amo.leads.notes(id).add({ note_type: 'sms_out', params: { text: 'a & b', phone: '375290000001' } })
  const { value: notes } = await amo.leads
    .notes(id)
    .pages({ note_type: ['sms_out'], updated: { from: at } })
    .next()
  told.notes = notes?.items.map(({ params }) => params)
  await amo.tasks.create({ text: 'Call', complete_till: at, entity_type: 'leads', entity_id: id })
  const { value: tasks } = await amo.tasks.pages({ entity_type: 'leads', entity_id: [id], is_completed: false }).next()
  told.tasks = tasks?.items.map(({ text }) => text)

  const visit = (from: string) =>
    amo.unsorted.addForm({
      source_name: 'Site',
      source_uid: `${at}-${from}`,
      created_at: at,
      contact: { fields: { PHONE: from } },
      metadata: { form_id: '1', form_name: 'Form', form_page: 'https://example.com', form_sent_at: at },
    })
  const visits = [
    await visit('375290000001'),
    await visit('375290000002'),
    await visit('375290000002'),
    await visit('375290000001'),
  ]
  told.visits = visits.map(({ uid, isNew }) => [visits.findIndex((other) => other.uid === uid), isNew])
  const call = () =>
    amo.unsorted.addCall({
      source_name: 'Telephony',
      source_uid: `${at}-call`,
      metadata: {
        from: 'site',
        phone: '375290000001',
        called_at: at,
        duration: 1,
        link: '',
        service_code: 'x',
        uniq: `${at}`,
      },
    })
  told.calls = [(await call()).isNew, (await call()).isNew]
  const [visited] = visits
  const incoming = await amo.leads.get(visited?.lead_id ?? 0)
  told.incoming = incoming && (await amo.directory.isIncoming(incoming))
  await amo.unsorted.accept(visited?.uid ?? '', { user_id: current_user_id ?? undefined })
  const taken = await amo.leads.get(visited?.lead_id ?? 0)
  told.taken = taken && [await amo.directory.isIncoming(taken), taken.responsible_user_id === current_user_id]
  told.twice = await refusal(amo.unsorted.accept(visited?.uid ?? ''))
  await amo.unsorted.decline(visits[1]?.uid ?? '')
  told.declined = await amo.leads.get(visits[1]?.lead_id ?? 0)
  return told
}

const GROUP = 'LIB'
const groupOf = async (real: Side): Promise<string | undefined> =>
  (await real.ask('GET', '/api/v4/leads/custom_fields/groups')).body._embedded.custom_field_groups.find(
    (one: Json) => one.name === GROUP,
  )?.id

export const basics: Section = {
  /* Big ids, as amo's are: a small one would be taken for a number that means something. */
  seed: {
    account: { id: 70_000_001, current_user_id: 70_000_002, datetime_settings: { timezone: 'Europe/Moscow' } },
    users: [{ id: 70_000_002, name: 'Administrator' }],
    pipelines: [
      {
        id: 70_000_010,
        name: 'Воронка',
        is_main: true,
        _embedded: {
          statuses: ['Неразобранное', 'Первичный контакт', 'Переговоры'].map((name, index) => ({
            id: 70_000_011 + index,
            name,
            sort: (index + 1) * 10,
            type: index === 0 ? 1 : 0,
            color: index === 0 ? '#c1c1c1' : '#99ccff',
          })),
        },
      },
    ],
    fields: {
      contacts: [
        {
          id: 70_000_200,
          type: 'multitext',
          name: 'Телефон',
          code: 'PHONE',
          enums: ['WORK', 'WORKDD', 'MOB'].map((value, index) => ({ id: 70_000_201 + index, value, sort: index })),
        },
      ],
      leads: FIELDS.map((field, index) => ({
        ...field,
        id: 70_000_100 + index,
        enums: field.enums?.map((option, place) => ({ ...option, id: 70_001_000 + index * 10 + place })),
      })),
    },
  },
  async prepare(real) {
    const group = first(
      await real.ask('POST', '/api/v4/leads/custom_fields/groups', [{ name: GROUP, sort: 50 }]),
      'custom_field_groups',
    )
    const made = await real.ask(
      'POST',
      '/api/v4/leads/custom_fields',
      FIELDS.map((field) => ({ ...field, group_id: group?.id })),
    )
    if (made.status !== 200) throw new Error(`no fields: ${JSON.stringify(made.body)}`)
  },
  talk,
  work,
  async cleanUp(real) {
    const group = await groupOf(real)
    const { custom_fields } = (await real.ask('GET', '/api/v4/leads/custom_fields?limit=250')).body._embedded
    for (const field of custom_fields) {
      if (field.group_id === group) await real.ask('DELETE', `/api/v4/leads/custom_fields/${field.id}`)
    }
    if (group) await real.ask('DELETE', `/api/v4/leads/custom_fields/groups/${group}`)
  },
}
