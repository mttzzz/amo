import { type Amo, type Event, noteParams, type NoteInput, type Page } from '../../src/index.ts'
import { createPrivate } from '../../src/private/index.ts'
import { first, type Json, refusal, type Section, type Side, type Tell } from './side.ts'

/* WHAT HAPPENS TO CARDS: notes of every type, tasks, calls, the window of a call, and the events all of it makes. */

const PIPELINE = '/api/v4/leads/pipelines'
const FIELDS = '/api/v4/leads/custom_fields'
const TEXT_FIELD = 'LIB act text'
const SELECT_FIELD = 'LIB act select'
const TAG = 'LIB act'
const UUID = '00000000-0000-4000-8000-000000000001'
/* Nobody has it: a window «a call is coming» sent to him is shown to nobody. */
const NOBODY = 1

const phone = (value: string) => ({ custom_fields_values: [{ field_code: 'PHONE', values: [{ value }] }] })
const now = () => Math.floor(Date.now() / 1000)

/* Tasks and notes are not taken away by the script's harness. */
const made = { tasks: [] as number[], notes: [] as number[] }

const NOTES: [string, Json][] = [
  ['common', { text: 'a & <b>c</b> "d" \'e\' 😀 end' }],
  ['call_in', { uniq: 'u1', duration: 5, source: 'Example', link: 'https://example.com', phone: '375290000101' }],
  [
    'call_out',
    { uniq: 'u2', duration: 0, source: 'Example', phone: '375290000101', call_status: 4, call_result: '<x>' },
  ],
  ['service_message', { service: 'Example', text: 'a & <b>' }],
  ['extended_service_message', { service: 'Example', text: 'line\nline' }],
  ['message_cashier', { status: 'created', text: 'a & <b>' }],
  ['geolocation', { text: 'g', address: 'a & <b>', longitude: '27.5', latitude: 53.9 }],
  ['sms_in', { text: 'a & <b>' }],
  ['sms_out', { text: 'x', phone: '375290000101' }],
  ['attachment', { file_uuid: UUID, version_uuid: UUID, file_name: 'a b.png' }],
  ['dropbox_attachment', { file_name: 'a.png' }],
  ['site_visit', { url: 'https://example.com' }],
  ['link_followed', { url: 'https://example.com' }],
  ['targeting_in', { contacts: [], campaign: 'c', service: 'facebook' }],
  ['targeting_out', { contacts: [], campaign: 'c', service: 'facebook' }],
  ['invoice_paid', { service: 'Example', text: 'a & <b>' }],
  ['key_action_completed', { name: 'a & <b> "c"' }],
  ['ai_result', { talk_id: 1, text: 'a & <b>' }],
]

/** What a refusal says, with the places in one order. */
function why(body: Json): unknown {
  const faults = body?.['validation-errors']
  if (!faults) return body?.errors ?? body?.detail ?? body
  return faults.map((one: Json) => [one.request_id, one.errors.map((e: Json) => `${e.path}:${e.code}`).toSorted()])
}

const rows = (reply: { body: Json }, key: string): Json[] => reply.body?._embedded?.[key] ?? []

/** The types of the events of a field carry its id: named as other ids are. */
const fieldTypes = (text: string, names: Map<number, string>) =>
  text.replaceAll(/custom_field_(?<id>\d+)_/gu, (word, id) => `custom_field_${names.get(Number(id)) ?? id}_`)

/** Events without their ids and times, in one order: within a second amo has none. */
function summaries(events: Json[], names: Map<number, string>): unknown[] {
  const values = (list: Json[]) =>
    list.map((one) => (one.task_deadline ? { task_deadline: { timestamp: '<moment>' } } : one))
  return events
    .map((one) => [
      fieldTypes(one.type, names),
      one.entity_type,
      one.created_by === 0 ? 'robot' : 'person',
      values(one.value_after),
      values(one.value_before),
    ])
    .toSorted((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
}

async function talk(side: Side, tell: Tell): Promise<void> {
  const { ask, name } = side
  /* Only what both sides say alike: the status and the part named. */
  const some = async (what: string, method: string, path: string, body: unknown, pick: (body: Json) => unknown) => {
    const reply = await ask(method, path, body)
    tell(what, { status: reply.status, type: '', body: pick(reply.body) })
    return reply
  }
  const refuse = (what: string, method: string, path: string, body?: unknown) => some(what, method, path, body, why)

  const account = (await ask('GET', '/api/v4/account')).body
  const me = name('<me>', account.current_user_id)
  const users = rows(await ask('GET', '/api/v4/users?limit=250'), 'users')
  const other = users.find((user) => String(user.email).endsWith('@team.amocrm.com') && user.id !== me)?.id
  name('<other>', other)
  const pipeline = first(await ask('GET', PIPELINE), 'pipelines')
  name('<pipeline>', pipeline?.id)
  const [s1 = 0, s2 = 0] = (pipeline?._embedded.statuses ?? [])
    .filter((stage: Json) => stage.type !== 1 && stage.id !== 142 && stage.id !== 143)
    .map((stage: Json) => stage.id)
  name('<stage a>', s1)
  name('<stage b>', s2)
  const fields = rows(await ask('GET', `${FIELDS}?limit=250`), 'custom_fields')
  const textField = fields.find((field) => field.name === TEXT_FIELD)!
  const selectField = fields.find((field) => field.name === SELECT_FIELD)!
  name('<text field>', textField.id)
  name('<select field>', selectField.id)
  const [red, green] = selectField.enums.map((option: Json) => option.id)
  name('<red>', red)
  name('<green>', green)

  const create = async (entity: string, body: Json, as: string) => {
    const reply = await ask('POST', `/api/v4/${entity}`, [body])
    return name(as, first(reply, entity)?.id)
  }
  const contact = await create('contacts', { name: 'LIB one deal', ...phone('+375290000101') }, '<contact>')
  const twice = await create('contacts', { name: 'LIB two deals', ...phone('+375 (29) 000-01-02') }, '<two deals>')
  await create('contacts', { name: 'LIB twin', ...phone('+375290000104') }, '<twin a>')
  await create('contacts', { name: 'LIB twin', ...phone('+375290000104') }, '<twin b>')
  await create('contacts', { name: 'LIB beside a company', ...phone('+375290000105') }, '<shared>')
  const company = await create('companies', { name: 'LIB company', ...phone('+375290000105') }, '<company>')
  const linked = (id: number) => ({ _embedded: { contacts: [{ id }] } })
  const lead = await create(
    'leads',
    { name: 'LIB act', status_id: s1, pipeline_id: pipeline?.id, ...linked(contact) },
    '<lead>',
  )
  await create('leads', { name: 'LIB second', ...linked(twice) }, '<lead b>')
  await create('leads', { name: 'LIB third', ...linked(twice) }, '<lead c>')
  const path = `/api/v4/leads/${lead}`
  await Bun.sleep(2000)

  /* Notes: every type, written and read back. */
  const noteIds = new Map<string, number>()
  for (const [type, params] of NOTES) {
    const sent = params.contacts ? { ...params, contacts: [contact] } : params
    const reply = await ask('POST', `${path}/notes`, [{ note_type: type, params: sent }])
    const id = name(`<${type}>`, first(reply, 'notes')?.id)
    noteIds.set(type, id)
    made.notes.push(id)
    tell(`add ${type}`, { status: reply.status, type: '', body: first(reply, 'notes')?.entity_id ?? why(reply.body) })
    await some(`read ${type}`, 'GET', `/api/v4/leads/notes/${id}`, undefined, (body) => [
      body?.note_type,
      // Ids in a text are not renamed: as numbers they are.
      body?.params?.contacts ? { ...body.params, contacts: body.params.contacts.map(Number) } : body?.params,
      body?.created_by,
      body?.responsible_user_id,
    ])
  }
  const note = (type: string): number => noteIds.get(type) ?? 0
  const common = note('common')

  /* Faults of a new note. */
  const add = (what: string, body: unknown, at = `${path}/notes`) => refuse(what, 'POST', at, body)
  await add('note of no type', [{ note_type: 'nope', params: { text: 'x' } }])
  await add('a type of amo', [{ note_type: 'mail_message', params: { text: 'x' } }])
  await add('note without params', [{ note_type: 'common' }])
  await add('note with empty params', [{ note_type: 'call_in', params: {} }])
  await add('unknown param', [{ note_type: 'common', params: { text: 'x', nonsense: 1 } }])
  await add('empty text', [{ note_type: 'common', params: { text: '' } }])
  await add('long text', [{ note_type: 'common', params: { text: 'я'.repeat(20_001) } }])
  await add('long service', [{ note_type: 'service_message', params: { service: 'x'.repeat(65), text: 'x' } }])
  await add('call status of nine', [
    { note_type: 'call_in', params: { uniq: 'u', duration: 1, source: 'E', phone: '1', call_status: 9 } },
  ])
  await add('negative duration', [
    { note_type: 'call_in', params: { uniq: 'u', duration: -1, source: 'E', phone: '1' } },
  ])
  await add('bad author', [{ note_type: 'common', created_by: NOBODY, params: { text: 'x' } }])
  await add('note for nobody', [{ note_type: 'common', params: { text: 'x' } }], '/api/v4/leads/1/notes')
  await add('no card', [{ note_type: 'common', params: { text: 'x' } }], '/api/v4/leads/notes')
  /* Where only some cards are not there, the others' notes are written under a refusal. */
  const note_of = (entity_id: number, value: string) => ({ entity_id, note_type: 'common', params: { text: value } })
  for (const [what, body] of [
    ['the second of two for nobody', [note_of(lead, 'kept second'), note_of(1, 'y')]],
    ['the first of two for nobody', [note_of(1, 'y'), note_of(lead, 'kept first')]],
  ] as const) {
    await add(what, body, '/api/v4/leads/notes')
    const kept = first(await ask('GET', `${path}/notes?order[id]=desc&limit=1`), 'notes')
    made.notes.push(name(`<${what}>`, kept?.id))
    tell(`${what}, then`, { status: 200, type: '', body: kept?.params })
  }

  /* Reading. */
  await some('missing note', 'GET', '/api/v4/leads/notes/1', undefined, (body) => body)
  await some('note by another card', 'GET', `/api/v4/contacts/${contact}/notes/${common}`, undefined, (body) => body)
  const ofCard = async (what: string, query: string, at = `${path}/notes`) =>
    some(what, 'GET', `${at}?limit=250&${query}`, undefined, (body) =>
      (body?._embedded?.notes ?? []).map((one: Json) => one.id).toSorted((a: number, b: number) => a - b),
    )
  await ofCard('notes of a type', 'filter[note_type][]=sms_in')
  await ofCard('notes of two types', 'filter[note_type][]=sms_in&filter[note_type][]=sms_out')
  await ofCard('notes of no type', 'filter[note_type][]=nonsense')
  await ofCard('notes of a type amo has', 'filter[note_type][]=mail_message')
  await ofCard('notes by id', `filter[id][]=${common}`)
  await ofCard('notes of a card by the filter', `filter[entity_id][]=${lead}`, '/api/v4/leads/notes')
  await ofCard('notes of the filter and not the path', `filter[entity_id][]=${lead}`, `/api/v4/leads/1/notes`)
  await ofCard('notes of a missing card', '', '/api/v4/leads/1/notes')
  const written = (await ask('GET', `/api/v4/leads/notes/${common}`)).body
  const at: number = written.updated_at
  for (const [what, range] of [
    ['both the second', `filter[updated_at][from]=${at}&filter[updated_at][to]=${at}`],
    ['a second around', `filter[updated_at][from]=${at - 1}&filter[updated_at][to]=${at + 1}`],
    ['from nought', `filter[updated_at][from]=0&filter[updated_at][to]=${at + 1}`],
    ['from one', `filter[updated_at][from]=1&filter[updated_at][to]=${at + 1}`],
    ['to alone', `filter[updated_at][to]=${at - 100}`],
    ['bare before', `filter[updated_at]=${at - 1}`],
  ]) {
    await ofCard(`notes ${what}`, `filter[id][]=${common}&${range}`)
  }
  await some('notes, newest first', 'GET', `${path}/notes?order[id]=desc&limit=3`, undefined, (body) =>
    body?._embedded?.notes.map((one: Json) => one.id),
  )
  await some('second page of notes', 'GET', `${path}/notes?order[id]=asc&limit=2&page=2`, undefined, (body) => [
    body?._page,
    body?._embedded?.notes.map((one: Json) => one.id),
  ])

  /* Changing. */
  const patched = (body: Json) =>
    (body?._embedded?.notes ?? (body?.id ? [body] : [])).map((one: Json) => [one.id, one.entity_id])
  const change = async (what: string, address: string, body: unknown) => {
    await some(what, 'PATCH', address, body, (answer) =>
      answer?.id || answer?._embedded ? patched(answer) : why(answer),
    )
    await some(`${what}, then`, 'GET', `/api/v4/leads/notes/${common}`, undefined, (answer) => [
      answer?.note_type,
      answer?.params,
      answer?.entity_id,
      answer?.responsible_user_id,
    ])
  }
  const text = (value: string) => ({ note_type: 'common', params: { text: value } })
  await change('by the card', `${path}/notes/${common}`, text('by the card'))
  await change('without a card', `/api/v4/leads/notes/${common}`, text('x'))
  await change('without params', `${path}/notes/${common}`, { note_type: 'common' })
  await change('several', '/api/v4/leads/notes', [{ id: common, entity_id: lead, ...text('several') }])
  await change('several by the card', `${path}/notes`, [{ id: common, ...text('by card') }])
  await change('a missing one first', '/api/v4/leads/notes', [
    { id: 1, entity_id: lead, ...text('x') },
    { id: common, entity_id: lead, ...text('after a missing one') },
  ])
  await change('two missing', '/api/v4/leads/notes', [
    { id: common, entity_id: lead, ...text('before two') },
    { id: 1, entity_id: lead, ...text('x') },
    { id: 2, entity_id: lead, ...text('x') },
  ])
  await change('a bad value', '/api/v4/leads/notes', [
    { id: common, entity_id: lead, ...text('bad') },
    { id: note('sms_in'), entity_id: lead, ...text('') },
  ])
  await change('one twice', '/api/v4/leads/notes', [
    { id: common, entity_id: lead, ...text('first') },
    { id: common, entity_id: lead, ...text('second') },
  ])
  await change('the wrong card', `/api/v4/leads/1/notes/${common}`, text('the wrong card'))
  await change('a card that is not', `/api/v4/leads/notes/${common}`, { entity_id: 1, ...text('to nobody') })
  await change('a missing note', '/api/v4/leads/notes/1', { entity_id: lead, ...text('x') })
  await change('a partial call', `${path}/notes/${note('call_in')}`, { note_type: 'call_in', params: { duration: 9 } })
  await change('another type', `${path}/notes/${common}`, {
    note_type: 'service_message',
    params: { service: 'Example', text: 'now a message' },
  })
  await change('back', `${path}/notes/${common}`, text('back'))

  /* Pins. */
  const pin = (what: string, id: number, to = 'pin') =>
    some(what, 'POST', `/api/v4/leads/notes/${id}/${to}`, undefined, (body) => body)
  const { updated_at: unpinnedAt } = (await ask('GET', `/api/v4/leads/notes/${common}`)).body
  const pinned = (what: string) =>
    some(what, 'GET', `/api/v4/leads/notes/${common}?with=is_pinned`, undefined, (body) => ({
      is_pinned: body?.is_pinned,
      isMoved: body?.updated_at !== unpinnedAt,
    }))
  await Bun.sleep(1100)
  await pin('pin', common)
  await pinned('pinned')
  await pin('pin again', common)
  await pin('pin a message', note('sms_in'))
  await pin('pin a missing one', 1)
  await pin('unpin', common, 'unpin')
  await pinned('unpinned')

  /* Tasks. */
  const till = now() + 3600
  const task = { text: 'LIB task', complete_till: till }
  const newTask = async (what: string, body: Json) => {
    const reply = await ask('POST', '/api/v4/tasks', [body])
    const id = first(reply, 'tasks')?.id
    if (id) made.tasks.push(id)
    tell(what, { status: reply.status, type: '', body: id ? 'made' : why(reply.body) })
    return name(`<task ${what}>`, id)
  }
  const taskOf = async (what: string, id: number) =>
    some(what, 'GET', `/api/v4/tasks/${id}`, undefined, (body) => ({
      entity_type: body?.entity_type,
      entity_id: body?.entity_id,
      text: body?.text,
      is_completed: body?.is_completed,
      result: body?.result,
      task_type_id: body?.task_type_id,
      responsible_user_id: body?.responsible_user_id,
      duration: body?.duration,
      term: body?.complete_till - till,
    }))
  const plain = await newTask('no card', task)
  const ofLead = await newTask('of a deal', { ...task, entity_id: lead, entity_type: 'leads' })
  await newTask('of a contact', { ...task, entity_id: contact, entity_type: 'contacts', task_type_id: 2 })
  await newTask('of a company', { ...task, entity_id: company, entity_type: 'companies' })
  await newTask('of a buyer', { ...task, entity_id: 1, entity_type: 'customers' })
  await newTask('an id without a kind', { ...task, entity_id: lead })
  const typed = await newTask('a kind without an id', { ...task, entity_type: 'leads' })
  await newTask('of nobody', { ...task, entity_id: 1, entity_type: 'leads' })
  await newTask('of no type', { ...task, task_type_id: 999 })
  await newTask('a term in words', { ...task, complete_till: 'tomorrow' })
  const born = await newTask('done at birth', { ...task, is_completed: true, result: { text: 'born' } })
  const early = await newTask('a result and not done', { ...task, result: { text: 'early' } })
  await newTask('empty text', { ...task, text: '' })
  await newTask('long text', { ...task, text: 'я'.repeat(4001) })
  await newTask('negative duration', { ...task, duration: -1 })
  await newTask('two, one of nobody', { ...task, entity_id: 1, entity_type: 'leads' })
  await some('missing task', 'GET', '/api/v4/tasks/1', undefined, (body) => body)
  for (const [what, id] of [
    ['no card', plain],
    ['of a deal', ofLead],
    ['typed', typed],
    ['born done', born],
    ['early', early],
  ] as const) {
    await taskOf(`read ${what}`, id)
  }

  const edit = async (what: string, body: unknown, id = ofLead, address = `/api/v4/tasks/${id}`) => {
    await some(what, 'PATCH', address, body, (answer) =>
      answer?.id || answer?._embedded
        ? (answer._embedded?.tasks ?? [answer]).map((one: Json) => [one.id, one.request_id]).toSorted()
        : why(answer),
    )
    await taskOf(`${what}, then`, id)
  }
  await edit('nothing', {})
  await edit('a text', { text: 'LIB changed' })
  await edit('a text of nobody', { text: null })
  await edit('a term of nobody', { complete_till: null })
  await edit('a card of nobody', { entity_id: null })
  await edit('a result', { result: { text: 'done' } })
  await edit('open again', { is_completed: false })
  await edit('done without a result', { is_completed: true })
  // A result for a done task within the second of its last change is «not modified».
  await Bun.sleep(1100)
  await edit('open with a result', { is_completed: false, result: { text: 'still' } })
  await edit('empty result', { is_completed: true, result: { text: '' } })
  await edit('to a contact', { entity_id: contact, entity_type: 'contacts' })
  await edit('by an id alone', { entity_id: lead })
  // A kind alone changes nothing, and within the second of the last change amo calls that «not modified».
  await Bun.sleep(1100)
  await edit('by a kind alone', { entity_type: 'leads' })
  await edit('to nobody', { entity_id: 1, entity_type: 'leads' })
  await edit('back to the deal', { entity_id: lead, entity_type: 'leads' })
  await edit('an id without a kind', { entity_id: lead }, typed)
  await edit('a type, a term, a person', { task_type_id: 2, complete_till: till + 100, duration: 60 })
  await refuse('a missing task', 'PATCH', '/api/v4/tasks/1', { text: 'x' })
  const several = '/api/v4/tasks'
  await edit(
    'a missing one first',
    [
      { id: 1, text: 'x' },
      { id: ofLead, text: 'LIB after' },
    ],
    ofLead,
    several,
  )
  await edit(
    'two missing last',
    [
      { id: ofLead, text: 'LIB two' },
      { id: 1, text: 'x' },
      { id: 2, text: 'x' },
    ],
    ofLead,
    several,
  )
  await edit(
    'all missing',
    [
      { id: 1, text: 'x' },
      { id: 2, text: 'x' },
    ],
    ofLead,
    several,
  )
  await edit(
    'a bad value',
    [
      { id: ofLead, text: 'LIB bad' },
      { id: plain, text: '' },
    ],
    ofLead,
    several,
  )
  await edit(
    'one twice',
    [
      { id: ofLead, text: 'LIB one' },
      { id: ofLead, text: 'LIB second' },
    ],
    ofLead,
    several,
  )
  await refuse('nothing to change', 'PATCH', several, [])

  const found = async (what: string, query: string) =>
    some(what, 'GET', `/api/v4/tasks?limit=250&${query}`, undefined, (body) =>
      body?._embedded
        ? body._embedded.tasks.map((one: Json) => one.id).toSorted((a: number, b: number) => a - b)
        : why(body),
    )
  await found('all tasks', '')
  await found('done', 'filter[is_completed]=1')
  await found('not done', 'filter[is_completed]=0')
  await found('done in another word', 'filter[is_completed]=2')
  await found('of deals', 'filter[entity_type]=leads')
  await found('of two kinds', 'filter[entity_type][]=leads&filter[entity_type][]=contacts')
  await found('of buyers', 'filter[entity_type]=customers')
  await found('of a deal', `filter[entity_type]=leads&filter[entity_id][]=${lead}`)
  await found('of an id alone', `filter[entity_id][]=${lead}`)
  await found('by ids', `filter[id][]=${plain}&filter[id][]=${ofLead}`)
  await found('of a person', `filter[responsible_user_id][]=${me}`)
  await found('of a person who is not', 'filter[responsible_user_id][]=1')
  await found('of a type', 'filter[task_type][]=2')
  await found('of a type that is not', 'filter[task_type][]=999')
  await found('by an author', 'filter[created_by][]=0')
  await found('by an unknown filter', 'filter[nonsense]=1')
  for (const [what, range] of [
    ['the term itself', `filter[complete_till][from]=${till}&filter[complete_till][to]=${till}`],
    ['from after it', `filter[complete_till][from]=${till + 1}`],
    ['to the term', `filter[complete_till][to]=${till}`],
    ['to before it', `filter[complete_till][to]=${till - 1}`],
  ]) {
    await found(`tasks ${what}`, range!)
  }
  const changed = (await ask('GET', `/api/v4/tasks/${plain}`)).body.updated_at
  for (const [what, range] of [
    ['the second itself', `filter[updated_at][from]=${changed}&filter[updated_at][to]=${changed}`],
    ['a second around', `filter[updated_at][from]=${changed - 1}&filter[updated_at][to]=${changed + 1}`],
    ['from nought', `filter[updated_at][from]=0&filter[updated_at][to]=${changed + 1}`],
    ['to alone, before', `filter[updated_at][to]=${changed - 100}`],
  ]) {
    await found(`updated ${what}`, `filter[id][]=${plain}&${range}`)
  }
  await some(
    'by term, latest first',
    'GET',
    `/api/v4/tasks?order[complete_till]=desc&order[id]=asc&limit=2`,
    undefined,
    (body) => body?._embedded?.tasks.map((one: Json) => one.id),
  )
  await some('second page of tasks', 'GET', '/api/v4/tasks?order[id]=asc&limit=2&page=2', undefined, (body) => [
    body?._page,
    body?._embedded?.tasks.map((one: Json) => one.id),
  ])

  /* Calls of a telephony. */
  const call = { direction: 'inbound', duration: 7, source: 'Example' }
  const ring = async (what: string, body: unknown) => {
    const reply = await ask('POST', '/api/v4/calls', body)
    for (const one of rows(reply, 'calls')) made.notes.push(name(`<call ${what} ${one.request_id}>`, one.id))
    tell(`call ${what}`, {
      status: reply.status,
      type: '',
      body: {
        calls: rows(reply, 'calls').map((one) => [one.entity_type, one.entity_id, one.request_id]),
        errors: reply.body?.errors ?? why(reply.body),
      },
    })
  }
  await ring('of a deal', [{ ...call, phone: '+375290000101', uniq: 'LIB-1' }])
  await ring('again', [{ ...call, phone: '+375290000101', uniq: 'LIB-1' }])
  await ring('of two deals', [{ ...call, phone: '375290000102' }])
  await ring('of twins', [{ ...call, phone: '+375290000104' }])
  await ring('of a company beside a contact', [{ ...call, phone: '+375290000105' }])
  await ring('of the last digits', [{ ...call, phone: '290000101' }])
  await ring('with another prefix', [{ ...call, phone: '80290000101' }])
  await ring('with brackets', [{ ...call, phone: '+375 (29) 000-01-01' }])
  await ring('of nobody', [{ ...call, phone: '+375290000999' }])
  await ring('one of two', [
    { ...call, phone: '+375290000101', request_id: 'found' },
    { ...call, phone: '+375290000999', request_id: 'lost' },
  ])
  await ring('all it takes', [
    {
      ...call,
      direction: 'outbound',
      phone: '+375290000101',
      uniq: 'LIB-2',
      link: 'https://example.com/1.mp3',
      call_result: 'a & <b>',
      call_status: 8,
      call_responsible: 'LIB person',
      responsible_user_id: me,
      created_by: me,
      created_at: now() - 1000,
    },
  ])
  for (const [what, body] of [
    ['without a direction', [{ duration: 1, source: 'E', phone: '375290000101' }]],
    ['of no direction', [{ ...call, direction: 'in', phone: '375290000101' }]],
    ['with a text for a duration', [{ ...call, duration: '5', phone: '375290000101' }]],
    ['with an empty phone', [{ ...call, phone: '' }]],
    ['with a bad link', [{ ...call, phone: '375290000101', link: 'not a link' }]],
    ['by nobody', [{ ...call, phone: '375290000101', responsible_user_id: NOBODY }]],
    ['with an unknown key', [{ ...call, phone: '375290000101', nonsense: 1 }]],
    ['with a long result', [{ ...call, phone: '375290000101', call_result: 'x'.repeat(256) }]],
    ['of nothing', []],
  ] as const) {
    await refuse(`call ${what}`, 'POST', '/api/v4/calls', body)
  }
  await some('the calls of the deal', 'GET', `${path}/notes?filter[note_type][]=call_out`, undefined, (body) =>
    (body?._embedded?.notes ?? []).map((one: Json) => [one.params, one.created_by, one.responsible_user_id]),
  )

  /* The window of a coming call: refusals, and a person who is not there. */
  const items = (body: Json) =>
    body?._embedded?.items.map((one: Json) => [one.element_type, one.element_id, one.phone_number]) ?? body?.errors
  const notify = (what: string, body: unknown) => some(`window ${what}`, 'POST', '/api/v2/events', body, items)
  await notify('without a type', { add: [{ phone_number: '375290000101', users: [NOBODY] }] })
  await notify('of another type', { add: [{ type: 'nope', phone_number: '375290000101', users: [NOBODY] }] })
  await notify('without a phone', { add: [{ type: 'phone_call', users: [NOBODY] }] })
  await notify('of a deal', { add: [{ type: 'phone_call', phone_number: '+375290000101', users: [NOBODY] }] })
  await notify('of two deals', { add: [{ type: 'phone_call', phone_number: '375290000102', users: [NOBODY] }] })
  await notify('of nobody', { add: [{ type: 'phone_call', phone_number: '+375290000999', users: [NOBODY] }] })

  /* What a review of the library asked of amo. */
  const till2 = till + 500
  const pairTask = { text: 'LIB pair', complete_till: till2 }
  const ofNobody = { ...pairTask, entity_id: 1, entity_type: 'leads' }
  await refuse('two tasks, the second of nobody', 'POST', '/api/v4/tasks', [pairTask, ofNobody])
  await refuse('two tasks, the first of nobody', 'POST', '/api/v4/tasks', [ofNobody, pairTask])
  await found(
    'tasks of the term of those pairs',
    `filter[complete_till][from]=${till2 - 1}&filter[complete_till][to]=${till2 + 1}`,
  )

  /* «Task not modified» is of one second: both writes within one of amo's, or asked again. */
  const updatedAt = (body: Json): number | undefined => body?._embedded?.tasks?.[0]?.updated_at ?? body?.updated_at
  const atOnce = async (what: string, address: string, earlier: unknown, later: unknown) => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await Bun.sleep(1100)
      const before = await ask('PATCH', address, earlier)
      const after = await ask('PATCH', address, later)
      if (after.status === 200 && updatedAt(before.body) !== updatedAt(after.body)) continue
      tell(what, { status: after.status, type: '', body: Object.values(after.body?.errors ?? {}) })
      return
    }
  }
  const p = await newTask('pair p', { ...pairTask, text: 'LIB pair p' })
  const q = await newTask('pair q', { ...pairTask, text: 'LIB pair q' })
  const done = { is_completed: true, result: { text: 'r' } }
  await atOnce('a result twice at once', `/api/v4/tasks/${p}`, done, { result: { text: 'other' } })
  await atOnce(
    'a batch with a result twice at once',
    '/api/v4/tasks',
    [{ id: p, ...done }],
    [
      { id: p, ...done },
      { id: q, text: 'LIB written beside' },
      { id: 1, text: 'x' },
    ],
  )
  await taskOf('the one beside the refused', q)

  /* The order of ties: a second key is asked for. */
  const tied = `filter[id][]=${p}&filter[id][]=${q}`
  for (const order of ['order[complete_till]=asc&order[id]=desc', 'order[complete_till]=desc&order[id]=desc']) {
    await some(`ties of ${order}`, 'GET', `/api/v4/tasks?${tied}&${order}`, undefined, (body) =>
      body?._embedded?.tasks.map((one: Json) => one.id),
    )
  }

  /* The moments of a call: which of them its note has. */
  const sentAt = now()
  for (const [what, stamps] of [
    ['its start only', { created_at: sentAt - 1000 }],
    ['both moments', { created_at: sentAt - 1000, updated_at: sentAt - 500 }],
    ['neither moment', {}],
  ] as const) {
    const reply = await ask('POST', '/api/v4/calls', [{ ...call, ...stamps, phone: '+375290000101' }])
    const id: number = rows(reply, 'calls')[0]?.id
    made.notes.push(name(`<call with ${what}>`, id))
    const kept = (await ask('GET', `/api/v4/leads/notes/${id}`)).body
    tell(`moments of a call with ${what}`, {
      status: reply.status,
      type: '',
      body: {
        start: kept.created_at === ('created_at' in stamps ? stamps.created_at : kept.created_at),
        changed:
          'updated_at' in stamps ? kept.updated_at === stamps.updated_at : Math.abs(kept.updated_at - sentAt) < 30,
      },
    })
  }

  /* A number stored without a plus, sent with one. */
  await create('contacts', { name: 'LIB no plus', ...phone('80290000106') }, '<no plus>')
  await Bun.sleep(2000)
  await ring('with a plus where none is stored', [{ ...call, phone: '+80290000106' }])

  /* Entities in the texts of tasks, results and what events tell of them. */
  const marks = 'a & <b> "c" \'d\' &amp;'
  const marked = await newTask('marked', { text: marks, complete_till: till2, entity_id: lead, entity_type: 'leads' })
  await Bun.sleep(1100)
  await ask('PATCH', `/api/v4/tasks/${marked}`, { is_completed: true, result: { text: marks } })
  await taskOf('a task with marks', marked)
  const notesOfMarks = await ask('POST', `${path}/notes`, [
    { note_type: 'common', params: { text: marks } },
    { note_type: 'service_message', params: { service: 'LIB', text: marks } },
  ])
  for (const one of rows(notesOfMarks, 'notes')) made.notes.push(one.id)
  await Bun.sleep(3000)
  const texts = (body: Json) =>
    (body?._embedded?.events ?? [])
      .flatMap((event: Json) => event.value_after.map((value: Json) => value.note?.text ?? value.task?.text))
      .filter((value: unknown) => String(value).startsWith('a '))
      .toSorted()
  await some(
    'marks in the events of a task',
    'GET',
    `/api/v4/events?filter[entity]=task&filter[entity_id][]=${marked}&with=note`,
    undefined,
    texts,
  )
  await some(
    'marks in the events of its card',
    'GET',
    `/api/v4/events?filter[entity]=lead&filter[entity_id][]=${lead}&filter[type]=common_note_added,service_note_added&with=note`,
    undefined,
    texts,
  )

  /* Events of what follows. */
  const update = (body: unknown) => ask('PATCH', path, body)
  await update({ status_id: s2 })
  await update({ price: 155 })
  await update({ name: 'LIB renamed' })
  if (other) await update({ responsible_user_id: other })
  await update({ custom_fields_values: [{ field_id: textField.id, values: [{ value: 'first' }] }] })
  await update({ custom_fields_values: [{ field_id: selectField.id, values: [{ enum_id: red }] }] })
  await update({ custom_fields_values: [{ field_id: selectField.id, values: [{ enum_id: green }] }] })
  await update({ tags_to_add: [{ name: `${TAG} one` }] })
  await update({ tags_to_delete: [{ name: `${TAG} one` }] })
  await ask('POST', `${path}/unlink`, [{ to_entity_id: contact, to_entity_type: 'contacts' }])
  await ask('POST', `${path}/link`, [{ to_entity_id: contact, to_entity_type: 'contacts' }])
  await Bun.sleep(3000)

  /* A refusal names the ids it was told: in words, so they are renamed here. */
  const refused = (errors: Json) => {
    const { value } = errors
    if (typeof value === 'string') return { ...errors, value: fieldTypes(value, side.names) }
    if (!value?.pipeline_id) return errors
    return { ...errors, value: { pipeline_id: Number(value.pipeline_id), status_id: Number(value.status_id) } }
  }
  const list = async (what: string, query: string, scope = `filter[entity]=lead&filter[entity_id][]=${lead}&`) =>
    some(what, 'GET', `/api/v4/events?${scope}${query}&limit=100`, undefined, (body) => {
      if (body?._embedded) return summaries(body._embedded.events, side.names)
      return body?.errors ? refused(body.errors) : (body?.detail ?? body)
    })
  const kinds = [
    'lead_status_changed',
    'sale_field_changed',
    'name_field_changed',
    'entity_responsible_changed',
    `custom_field_${textField.id}_value_changed`,
    `custom_field_${selectField.id}_value_changed`,
    'entity_tag_added',
    'entity_tag_deleted',
    'common_note_added',
    'outgoing_call',
  ]
  for (const type of kinds) await list(`events ${type.replace(/\d+/u, 'N')}`, `filter[type]=${type}`)
  await list('events of two types', 'filter[type][]=lead_status_changed&filter[type][]=sale_field_changed')
  await list('events of two types in one word', 'filter[type]=lead_status_changed,sale_field_changed')
  await list('events of an unknown type', 'filter[type]=nonsense')
  await list(
    'events of a field and another',
    `filter[type][]=custom_field_${textField.id}_value_changed&filter[type][]=sale_field_changed`,
  )
  await list('events of every field', 'filter[type]=custom_field_value_changed')
  await list(
    'events of tasks',
    'filter[type][]=task_added&filter[type][]=task_completed&filter[type][]=task_text_changed&filter[type][]=task_deadline_changed&filter[type][]=task_type_changed&filter[type][]=task_result_added',
    `filter[entity]=task&filter[entity_id][]=${ofLead}&`,
  )
  const one = (
    await ask('GET', `/api/v4/events?filter[entity]=lead&filter[entity_id][]=${lead}&filter[type]=sale_field_changed`)
  ).body._embedded.events[0]
  await list('an event by its id', `filter[id]=${one.id}`, '')
  await list('events by a list of ids', `filter[id][]=1&filter[type]=sale_field_changed`)
  await list('events of an unknown entity', 'filter[entity]=nonsense', '')
  await list(
    'events of a plural entity',
    `filter[entity]=leads&filter[entity_id][]=${lead}&filter[type]=sale_field_changed`,
    '',
  )
  await list('events of an id without an entity', `filter[entity_id][]=${lead}`, '')
  await list(
    'events of an id of two entities',
    `filter[entity][]=lead&filter[entity][]=contact&filter[entity_id][]=${lead}`,
    '',
  )
  const eleven = Array.from({ length: 11 }, (_, index) => `filter[entity_id][]=${index + 1}`).join('&')
  await list('events of eleven ids', `filter[entity]=lead&${eleven}`, '')
  await list('events of an author who is not', 'filter[created_by][]=1&filter[type]=sale_field_changed')
  await list('events of the robot', 'filter[created_by][]=0&filter[type]=sale_field_changed')
  const made_at: number = one.created_at
  for (const [what, range] of [
    ['the second itself', `filter[created_at][from]=${made_at}&filter[created_at][to]=${made_at}`],
    ['the second and the next', `filter[created_at][from]=${made_at}&filter[created_at][to]=${made_at + 1}`],
    ['from the next', `filter[created_at][from]=${made_at + 1}`],
    ['to alone', `filter[created_at][to]=${made_at}`],
    ['a bare second', `filter[created_at]=${made_at}`],
  ]) {
    await list(`events ${what}`, `filter[id]=${one.id}&${range}`)
  }
  const stage = (when: string, status: number) =>
    `filter[${when}][leads_statuses][0][pipeline_id]=${pipeline?.id}&filter[${when}][leads_statuses][0][status_id]=${status}`
  await list('events to a stage', `filter[type]=lead_status_changed&${stage('value_after', s2)}`)
  await list('events from a stage', `filter[type]=lead_status_changed&${stage('value_before', s2)}`)
  await list('events to a stage that is not', `filter[type]=lead_status_changed&${stage('value_after', 1)}`)
  if (other) {
    await list(
      'events to a person',
      `filter[type]=entity_responsible_changed&filter[value_after][responsible_user_id]=${other}`,
    )
    await list(
      'events from a person',
      `filter[type]=entity_responsible_changed&filter[value_before][responsible_user_id]=${me}`,
    )
  }
  await list(
    'events to an option',
    `filter[type]=custom_field_${selectField.id}_value_changed&filter[value_after][custom_field_values]=${green}`,
  )
  await list('events to an option of no field', `filter[value_after][custom_field_values]=${green}`)
  await list('events to a price', 'filter[type]=sale_field_changed&filter[value_after][value]=155')
  await list('events to a value of no type', 'filter[value_after][value]=155')
  await list('events to a value of another type', 'filter[type]=lead_status_changed&filter[value_after][value]=1')
  await list('events by an unknown value', 'filter[value_after][nonsense]=1')
  await list('events with an unknown with', 'with=nonsense&filter[type]=sale_field_changed')
  await some(
    'a note in its event',
    'GET',
    `/api/v4/events?filter[entity]=lead&filter[entity_id][]=${lead}&filter[type]=common_note_added&with=note,lead_name`,
    undefined,
    (body) =>
      // Within a second amo has no order.
      body?._embedded?.events
        .map((event: Json) => [event.value_after, event._embedded.entity.name])
        .toSorted((a: Json, b: Json) => a[0][0].note.text.localeCompare(b[0][0].note.text)),
  )
  await some('an event', 'GET', `/api/v4/events/${one.id}`, undefined, (body) => [body?.type, body?.value_after])
  await some('a missing event', 'GET', '/api/v4/events/01aaaaaaaaaaaaaaaaaaaaaaaa', undefined, (body) => body)
  for (const [what, range] of [
    ['from nought to a second of old', 'filter[created_at][from]=0&filter[created_at][to]=100'],
    ['from less than nought to it', 'filter[created_at][from]=-1&filter[created_at][to]=100'],
    ['from less than nought to now', `filter[created_at][from]=-1&filter[created_at][to]=${now() + 100}`],
  ]) {
    await list(`events ${what}`, `filter[type]=sale_field_changed&${range}`)
  }
  await list(
    'events to a name in another case',
    'filter[type]=name_field_changed&filter[value_after][value]=lib renamed',
  )
  await some('the types of events', 'GET', '/api/v4/events/types', undefined, (body) =>
    ['lead_added', 'lead_status_changed', `custom_field_${textField.id}_value_changed`].map((key) =>
      body?._embedded?.events_types.some((type: Json) => type.key === key),
    ),
  )
}

async function all<T>(pages: AsyncGenerator<Page<T>, void, void>): Promise<T[]> {
  const found: T[] = []
  for await (const page of pages) found.push(...page.items)
  return found
}

/** The library itself at work, as a telephony and a robot use it. */
async function work(amo: Amo): Promise<Json> {
  const told: Json = {}
  const { id: contact } = await amo.contacts.create({ name: 'LIB work', fields: { PHONE: '375290000201' } })
  const { id: lead } = await amo.leads.create({ name: 'LIB work', contacts: [contact] })
  const at = now() - 2

  const notes = amo.leads.notes(lead)
  const added = await notes.addMany([
    { note_type: 'common', params: { text: 'a & <b>' } },
    { note_type: 'sms_out', params: { text: 'sms', phone: '375290000201' } },
  ] satisfies NoteInput[])
  made.notes.push(...added.map((one) => one.id))
  const [common, sms] = added
  const kinds = amo.notes('leads')
  told.read = (await all(kinds.pages({ entity_id: [lead], updated: { from: at } }))).map((one) => [
    one.note_type,
    noteParams(one, 'common', 'sms_out'),
  ])
  await notes.update(common!.id, { note_type: 'common', params: { text: 'changed' } })
  told.changed = await kinds.updateMany([
    { id: 1, entity_id: lead, note_type: 'common', params: { text: 'x' } },
    { id: sms!.id, entity_id: lead, note_type: 'sms_out', params: { text: 'again', phone: '375290000201' } },
  ])
  told.changed = (told.changed as Json[]).map((one) => one.outcome)
  told.pins = [
    await notes.pin(common!.id),
    await notes.pin(sms!.id),
    (await notes.get(common!.id, { with: ['is_pinned'] }))?.is_pinned,
  ]
  await notes.unpin(common!.id)
  told.missingNote = await refusal(notes.update(1, { note_type: 'common', params: { text: 'x' } }))
  told.partly = await refusal(
    kinds.addMany([
      { entity_id: 1, note_type: 'common', params: { text: 'x' } },
      { entity_id: lead, note_type: 'common', params: { text: 'written all the same' } },
    ]),
  )
  const written = (await all(kinds.pages({ entity_id: [lead], order: 'id', direction: 'desc' })))[0]!
  made.notes.push(written.id)
  told.writtenAllTheSame = noteParams(written, 'common')?.text
  told.nobody = await refusal(kinds.addMany([{ entity_id: 1, note_type: 'common', params: { text: 'x' } }]))

  const till = now() + 7200
  const { id: taskId } = await amo.tasks.create({
    text: 'Call back',
    complete_till: till,
    entity_type: 'leads',
    entity_id: lead,
  })
  made.tasks.push(taskId)
  await amo.tasks.complete(taskId, 'done')
  // Sent again at once amo refuses it, and the library looks.
  told.again = (await amo.tasks.complete(taskId, 'done')).id === taskId
  const done = await amo.tasks.get(taskId)
  told.done = [done?.is_completed, done?.result?.text]
  await amo.tasks.reopen(taskId)
  const open = await amo.tasks.get(taskId)
  told.open = [open?.is_completed, open?.result]
  told.batch = (
    await amo.tasks.updateMany([
      { id: 1, duration: 60 },
      { id: taskId, duration: 60 },
    ])
  ).map((one) => one.outcome)
  told.gone = (await amo.tasks.updateMany([{ id: 1, duration: 60 }])).map((one) => one.outcome)
  told.listed = (
    await all(
      amo.tasks.pages({
        entity_type: 'leads',
        entity_id: [lead],
        complete_till: { from: till, to: till },
        is_completed: false,
      }),
    )
  ).map((one) => one.duration)
  told.lost = await refusal(amo.tasks.create({ text: 'x', complete_till: till, entity_type: 'leads', entity_id: 1 }))

  const call = { direction: 'inbound', duration: 3, source: 'Example' } as const
  const mark = `LIB-${at}`
  const outcomes = await amo.calls.addMany([
    { ...call, phone: '+375 (29) 000-02-01', uniq: mark },
    { ...call, phone: '+375290000998' },
  ])
  for (const one of outcomes) if (one) made.notes.push(one.id)
  told.calls = outcomes.map((one) => one && [one.entity_type, one.entity_id === lead])
  told.looked = (await amo.calls.find({ ...call, phone: '+375290000201', uniq: mark, created_at: at })).map(
    (one) => one.entity_type,
  )
  told.window = await amo.calls
    .notify({ phone: '+375290000201', users: [NOBODY] })
    .then((one) => [one.element_type, one.element_id === lead])

  await Bun.sleep(3000)
  const events: Event[] = await all(amo.events.pages({ entity: ['task'], entity_id: [taskId], limit: 2 }))
  told.events = events.map((event) => event.type).toSorted()
  const [seen] = events
  told.one = (await amo.events.get(seen!.id))?.type === seen!.type
  told.types = (await amo.events.types()).some((type) => type.key === 'lead_added')
  return told
}

export const activity: Section = {
  seed: {
    users: [
      { id: 1001, name: 'Admin', rights: { is_admin: true } },
      { id: 1002, name: 'Technical', email: 'tech@team.amocrm.com' },
    ],
    pipelines: [
      {
        id: 2001,
        name: 'Sales',
        _embedded: {
          statuses: [
            { id: 2011, name: 'First', sort: 20 },
            { id: 2012, name: 'Second', sort: 30 },
          ],
        },
      },
    ],
    fields: {
      leads: [
        { id: 3001, name: TEXT_FIELD, type: 'text' },
        {
          id: 3002,
          name: SELECT_FIELD,
          type: 'select',
          enums: [
            { id: 3011, value: 'LIB red' },
            { id: 3012, value: 'LIB green' },
          ],
        },
      ],
    },
  },
  async prepare(real) {
    // What the test server was told before is not the account's.
    made.tasks.length = 0
    made.notes.length = 0
    await real.ask('POST', FIELDS, [
      { name: TEXT_FIELD, type: 'text' },
      {
        name: SELECT_FIELD,
        type: 'select',
        enums: [
          { value: 'LIB red', sort: 1 },
          { value: 'LIB green', sort: 2 },
        ],
      },
    ])
  },
  talk,
  work,
  async cleanUp(real, amo) {
    const own = createPrivate(amo)
    await own.remove('tasks', made.tasks.splice(0))
    await own.remove('notes', made.notes.splice(0))
    for (const field of rows(await real.ask('GET', `${FIELDS}?limit=250`), 'custom_fields')) {
      if (field.name === TEXT_FIELD || field.name === SELECT_FIELD) await real.ask('DELETE', `${FIELDS}/${field.id}`)
    }
    const tags = rows(await real.ask('GET', '/api/v4/leads/tags?limit=250'), 'tags').filter((tag) =>
      String(tag.name).startsWith(TAG),
    )
    if (tags.length > 0)
      await own.remove(
        'tags',
        tags.map((tag) => tag.id),
      )
  },
}
