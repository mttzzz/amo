import { expect, test } from 'bun:test'

import { type HookBody, type HookEvent, readBotBlock, readStageAction, readWebhook } from '../src/hooks/index.ts'
import { fieldValue, isAmoError, phonesOf } from '../src/index.ts'
import REAL from './fixtures/hooks.json' with { type: 'json' }

/* WHAT AMO SENDS, after the examples of both references: a form with PHP's brackets, every value a text. */

function formOf(tree: unknown, at = ''): [string, string][] {
  if (typeof tree !== 'object' || tree === null) return [[at, String(tree)]]
  return Object.entries(tree).flatMap(([key, value]) => formOf(value, at === '' ? key : `${at}[${key}]`))
}
const bodyOf = (tree: object): string => new URLSearchParams(formOf(tree)).toString()

const ACCOUNT = { account: { subdomain: 'example', id: 7, _links: { self: 'https://example.amocrm.ru' } } }
const read = (tree: object) => readWebhook(bodyOf({ ...tree, ...ACCOUNT }))
function only<K extends HookEvent['kind']>(tree: object, kind: K): Extract<HookEvent, { kind: K }> {
  const { events, rejected } = read(tree)
  expect(rejected).toEqual([])
  expect(events).toHaveLength(1)
  const [event] = events
  if (event?.kind !== kind) throw new Error(`a ${event?.kind}`)
  return event as Extract<HookEvent, { kind: K }>
}

const DEAL = {
  id: 1001,
  name: 'Deal',
  status_id: 142,
  old_status_id: 102,
  price: 500,
  responsible_user_id: 77,
  last_modified: 1_790_000_100,
  modified_user_id: 78,
  created_user_id: 0,
  date_create: 1_790_000_000,
  pipeline_id: 100,
  account_id: 7,
  tags: [{ id: 5, name: 'a' }],
  custom_fields: [
    { id: 501, name: 'Text', values: [{ value: 'x' }] },
    { id: 502, name: 'Date', values: ['1790000000'] },
    { id: 503, name: 'Select', values: [{ value: 'Red', enum: 9 }] },
    { id: 504, name: 'Radio', values: { value: '2', enum: 8 } },
    { id: 505, name: 'Address', values: [{ value: 'City', subtype: 'city' }] },
  ],
}

test('a deal that has moved comes in the names of the API, its numbers as numbers', () => {
  const { events, account } = read({ leads: { status: [DEAL] } })
  expect(account).toEqual({ id: 7, subdomain: 'example' })
  expect(events).toMatchObject([{ kind: 'card', entity: 'leads', action: 'status' }])
  const { card } = only({ leads: { status: [DEAL] } }, 'card')
  expect(card).toMatchObject({
    id: 1001,
    name: 'Deal',
    price: 500,
    status_id: 142,
    old_status_id: 102,
    pipeline_id: 100,
    old_pipeline_id: null,
    responsible_user_id: 77,
    old_responsible_user_id: null,
    created_by: 0,
    updated_by: 78,
    created_at: 1_790_000_000,
    updated_at: 1_790_000_100,
    tags: [{ id: 5, name: 'a' }],
    lead_ids: [],
  })
  expect(card.custom_fields_values?.map(({ values }) => values)).toEqual([
    [{ value: 'x' }],
    [{ value: '1790000000' }],
    [{ value: 'Red', enum_id: 9 }],
    [{ value: '2', enum_id: 8 }],
    [{ value: 'City', enum_code: 'city' }],
  ])
  expect(fieldValue(card, 503)).toBe('Red')
})

test("a pipeline's own hook has the stages alone, a deleted card its id", () => {
  const moved = { id: 1, status_id: 143, pipeline_id: 100, old_status_id: 102, old_pipeline_id: 100 }
  expect(only({ leads: { status: [moved] } }, 'card').card).toMatchObject({
    ...moved,
    name: null,
    price: null,
    updated_at: null,
    custom_fields_values: null,
  })
  expect(only({ leads: { delete: [{ id: 1, status_id: 143, pipeline_id: 100 }] } }, 'card')).toMatchObject({
    action: 'delete',
    card: { id: 1 },
  })
})

test('companies come among contacts and are told apart', () => {
  const phone = [{ id: 91, name: 'Phone', code: 'PHONE', values: [{ value: '375290000001', enum: 911 }] }]
  const { events } = read({
    contacts: {
      update: [
        {
          id: 1,
          type: 'contact',
          old_responsible_user_id: 77,
          custom_fields: phone,
          linked_company_id: 2,
          linked_leads_id: { 5: { ID: 5 } },
        },
        { id: 2, type: 'company' },
      ],
    },
  })
  expect(events).toMatchObject([
    {
      entity: 'contacts',
      action: 'update',
      card: { id: 1, old_responsible_user_id: 77, company_id: 2, lead_ids: [5] },
    },
    { entity: 'companies', action: 'update', card: { id: 2 } },
  ])
  const [event] = events
  expect(event?.kind === 'card' && phonesOf(event.card)).toEqual(['375290000001'])
})

test('a note names its card and its kind, wherever it hangs', () => {
  const note = {
    id: 9,
    text: 'a & <b>',
    note_type: 4,
    element_type: 3,
    element_id: 30,
    created_by: 77,
    modified_by: 78,
    created_at: 1,
    updated_at: 2,
  }
  expect(only({ contacts: { note: [{ note, type: 'company' }] } }, 'note').note).toMatchObject({
    id: 9,
    text: 'a & <b>',
    note_type: 'common',
    entity_type: 'companies',
    entity_id: 30,
    updated_by: 78,
  })
  expect(only({ leads: { note: [{ note: { ...note, note_type: 77 } }] } }, 'note').note.note_type).toBeNull()
})

test('a task has its deadline in seconds and says whether it has just been completed', () => {
  const task = {
    id: 6,
    element_id: 0,
    element_type: 0,
    task_type: 1,
    text: 'Call',
    status: 1,
    complete_till: '2026-10-02 20:59:00',
    complete_before: 1_790_100_000,
    action_close: 1,
    created_user_id: 77,
    modified_by: 78,
    updated_at: 5,
  }
  const { task: told } = only({ task: { update: [{ ...task, result: { id: 3, text: 'Done' } }] } }, 'task')
  expect(told).toMatchObject({
    id: 6,
    entity_id: null,
    entity_type: null,
    task_type_id: 1,
    is_completed: true,
    isCompletedNow: true,
    complete_till: 1_790_100_000,
    result: { text: 'Done' },
    updated_by: 78,
  })
  expect(only({ task: { update: [{ ...task, status: 0, action_close: 0 }] } }, 'task').task).toMatchObject({
    is_completed: false,
    isCompletedNow: false,
    result: null,
  })
  expect(only({ task: { delete: [{ id: 6 }] } }, 'task')).toMatchObject({
    action: 'delete',
    task: { id: 6, is_completed: null },
  })
})

test('an incoming request: added, accepted and declined, with the cards it has made', () => {
  const added = {
    uid: 'u1',
    category: 'forms',
    lead_id: 5,
    pipeline_id: 100,
    source: 'Form',
    created_at: 3,
    data: { leads: [{ name: 'Request' }], contacts: [{ id: 8 }] },
  }
  expect(only({ unsorted: { add: [added] } }, 'incoming')).toMatchObject({
    action: 'add',
    incoming: { uid: 'u1', lead_ids: [5], contact_ids: [8], company_ids: [], source_name: 'Form' },
  })
  const gone = { uid: 'u1', category: 'forms', created_at: 3, modified_user_id: 77 }
  expect(
    only(
      { unsorted: { delete: [{ ...gone, action: 'accept', accept_result: { leads: [5], contacts: [8] } }] } },
      'incoming',
    ),
  ).toMatchObject({ action: 'accept', incoming: { lead_ids: [5], contact_ids: [8], updated_by: 77 } })
  expect(
    only({ unsorted: { delete: [{ ...gone, action: 'decline', decline_result: { leads: [5] } }] } }, 'incoming'),
  ).toMatchObject({ action: 'decline', incoming: { lead_ids: [5] } })
})

test('elements, talks, messages and templates', () => {
  expect(
    only(
      {
        catalogs: {
          update: [
            {
              id: 3,
              catalog_id: 60,
              name: 'Item',
              custom_fields: [{ id: 1, code: 'PRICE', values: [{ value: 100 }] }],
            },
          ],
        },
      },
      'element',
    ).element,
  ).toMatchObject({
    id: 3,
    catalog_id: 60,
    custom_fields_values: [{ field_code: 'PRICE', values: [{ value: '100' }] }],
  })
  expect(
    only(
      {
        talk: {
          update: [
            {
              talk_id: 191,
              contact_id: 8,
              entity_id: 5,
              entity_type: 'lead',
              is_in_work: 0,
              is_read: 1,
              updated_at: 4,
            },
          ],
        },
      },
      'talk',
    ).talk,
  ).toMatchObject({ id: 191, is_in_work: false, is_read: true, entity_id: 5 })
  const said = {
    id: 'm1',
    chat_id: 'c1',
    talk_id: 191,
    contact_id: 8,
    text: 'Hi',
    created_at: 5,
    element_type: 2,
    element_id: 5,
    author: { id: 'a1', type: 'external' },
  }
  expect(only({ message: { add: [said] } }, 'message')).toMatchObject({
    direction: 'incoming',
    message: {
      id: 'm1',
      entity_type: 'leads',
      entity_id: 5,
      author: { id: 'a1', user_id: null },
      recipient: null,
      attachment: null,
    },
  })
  expect(only({ outgoing_message: { add: [said] } }, 'message').direction).toBe('outgoing')
  expect(
    only(
      {
        chat_template_review: {
          add: [{ id: 5, name: 'T', type: 'waba', reviews: [{ id: 1, source_id: 2, status: 'review' }] }],
        },
      },
      'template_review',
    ).template.reviews,
  ).toEqual([{ id: 1, source_id: 2, status: 'review', reject_reason: null }])
})

test('what is not known is told, and does not take the rest with it', () => {
  const { events, rejected } = read({
    leads: { add: [{ id: 'x' }, { id: 5 }], sing: [{ id: 6 }] },
    planets: { add: [{ id: 7 }] },
  })
  expect(events).toMatchObject([{ card: { id: 5 } }])
  expect(rejected.map(({ path }) => path)).toEqual(['leads.add.0', 'leads.sing.0', 'planets.add.0'])
  expect(rejected[0]?.raw).toEqual({ id: 'x' })
  for (const body of ['', 'a=1&account[id]=7', '{"leads":{"add":[{"id":5}]}}', 'account[id]=7']) {
    expect(() => readWebhook(body)).toThrow('unknown_hook')
  }
})

test('a body already parsed by a framework reads the same, flat or as a tree', () => {
  const tree = { leads: { add: [{ id: '5', name: 'Deal' }] }, account: { id: '7' } }
  const flat = Object.fromEntries(formOf(tree))
  expect(flat['leads[add][0][id]']).toBe('5')
  for (const body of [tree, flat, new URLSearchParams(formOf(tree))]) {
    expect(readWebhook(body)).toMatchObject({
      account: { id: 7, subdomain: null },
      events: [{ card: { id: 5, name: 'Deal' } }],
    })
  }
  /* A hook of a task may name the address alone. */
  expect(readWebhook('task[delete][0][id]=6&account[subdomain]=example').account).toEqual({
    id: null,
    subdomain: 'example',
  })
  /* A list with a gap in its keys. */
  expect(readWebhook('leads[add][0][id]=5&leads[add][2][id]=6').events).toHaveLength(2)
})

test('keys from outside change nothing but what is read, however they are named or nested', () => {
  readWebhook(
    'leads[__proto__][0][id]=5&__proto__[polluted]=1&leads[add][0][__proto__][polluted]=1&leads[add][0][id]=5&constructor[prototype][polluted]=1',
  )
  expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  expect(readWebhook('toString[add][0][id]=5').events).toEqual([])
})

/** The code of the refusal of a body, or `read`. */
function refusalOf(body: HookBody): string | undefined {
  try {
    readWebhook(body)
    return 'read'
  } catch (error) {
    if (!isAmoError(error)) throw error
    expect(error.kind).toBe('invalid')
    return error.faults[0]?.code
  }
}

test('a body of more than 20 000 pairs is refused, raw or as a framework has made it', () => {
  const pairs = (count: number): [string, string][] => [
    ['leads[add][0][id]', '5'],
    ...Array.from({ length: count - 1 }, (_, place): [string, string] => [`x[${place}]`, '1']),
  ]
  const text = (count: number) => new URLSearchParams(pairs(count)).toString()
  expect(refusalOf(text(20_000))).toBe('read')
  expect(refusalOf(text(20_001))).toBe('too_many')
  /* Told before anything is made of it. */
  expect(refusalOf('&'.repeat(20_000))).toBe('too_many')
  /* The same pair again and again is as much work, though little comes of it. */
  const same = Array.from({ length: 20_001 }, (): [string, string] => ['leads[add][0][id]', '5'])
  expect(refusalOf(new URLSearchParams(same))).toBe('too_many')
  const tree = { leads: { add: [{ id: 5 }] }, x: Array.from({ length: 20_000 }, () => 1) }
  expect(refusalOf(tree)).toBe('too_many')
})

test('a body nested deeper than 16 is refused, raw or as a framework has made it', () => {
  const key = (parts: number) => `leads[add][0][id]=5&a${'[b]'.repeat(parts - 1)}=1`
  expect(refusalOf(key(16))).toBe('read')
  expect(refusalOf(key(17))).toBe('too_deep')
  expect(refusalOf(key(50_000))).toBe('too_deep')
  const nested = (depth: number, open: string, close: string): HookBody =>
    JSON.parse(`{"leads":{"add":${open.repeat(depth)}1${close.repeat(depth)}}}`)
  expect(refusalOf(nested(14, '[', ']'))).toBe('read')
  expect(refusalOf(nested(15, '[', ']'))).toBe('too_deep')
  expect(refusalOf(nested(200_000, '[', ']'))).toBe('too_deep')
  expect(refusalOf(nested(200_000, '{"a":', '}'))).toBe('too_deep')
})

test('a deal with a thousand filled fields is far inside what is read', () => {
  const filled = Array.from({ length: 1000 }, (_, place) => ({
    id: place + 1,
    name: 'Field',
    code: 'CODE',
    values: [{ value: 'x', enum: 1 }],
  }))
  const { card } = only({ leads: { update: [{ id: 5, custom_fields: filled }] } }, 'card')
  expect(card.custom_fields_values).toHaveLength(1000)
})

test('a single value in the place of a list, or of an entity, is told', () => {
  const { events, rejected } = readWebhook('leads[add][0][id]=5&leads[update]=7&contacts=9')
  expect(events).toHaveLength(1)
  expect(rejected).toEqual([
    { path: 'leads.update', raw: '7' },
    { path: 'contacts', raw: '9' },
  ])
})

test('`[]` goes on after the highest index there is, as in PHP', () => {
  const body = 'leads[add][0][id]=5&leads[add][][id]=6&leads[add][4][id]=7&leads[add][][id]=8'
  const { events } = readWebhook(body)
  expect(events.map((event) => event.kind === 'card' && event.card.id)).toEqual([5, 6, 7, 8])
})

test('no text keeps U+0000 or half a character, in the event, in `raw` and in names', () => {
  const half = String.fromCharCode(0xd800)
  const bodies: HookBody[] = [
    'leads[add][0][id]=5&leads[add][0][na%00me]=a%00b&account[subdomain]=x%00',
    { leads: { add: [{ id: 5, [`na\0me`]: `a\0b` }] }, account: { subdomain: `x\0` } },
  ]
  for (const body of bodies) {
    const { account, events } = readWebhook(body)
    expect(account.subdomain).toBe('x')
    expect(events).toMatchObject([{ card: { name: 'ab' }, raw: { name: 'ab' } }])
  }
  const { events } = readWebhook({ leads: { add: [{ id: 5, name: `a${half}b 🙂` }] } })
  expect(events).toMatchObject([{ card: { name: 'a\uFFFDb 🙂' } }])
})

test('a field whose id does not read is left out, and the event stays', () => {
  const filled = [
    { id: 'x', values: [{ value: '1' }] },
    { code: 'REFERRER', values: [{ value: '1' }] },
    { id: 501, values: [{ value: '2' }] },
  ]
  const event = only({ leads: { add: [{ id: 5, custom_fields: filled }] } }, 'card')
  expect(event.card.custom_fields_values).toMatchObject([{ field_id: 501 }])
  expect(event.raw).toMatchObject({ custom_fields: [{ id: 'x' }, { code: 'REFERRER' }, { id: '501' }] })
})

test('a buyer is element_type 12, and a task changed after it was completed has not just been completed', () => {
  const task = { id: 6, element_type: 12, element_id: 30, status: 1, action_close: 0 }
  expect(only({ task: { update: [task] } }, 'task').task).toMatchObject({
    entity_type: 'customers',
    is_completed: true,
    isCompletedNow: false,
  })
})

test('an element of a list without its list is rejected', () => {
  const { events, rejected } = read({ catalogs: { add: [{ id: 3, name: 'Item' }] } })
  expect(events).toEqual([])
  expect(rejected.map(({ path }) => path)).toEqual(['catalogs.add.0'])
})

test('an action nobody has set anything in has settings all the same, a new object every time', () => {
  const body = 'account_id=7&event[data][id]=5'
  for (const tail of ['', '&action[settings][widget][x]=1', '&action[settings][widget][settings][0]=a', '&action=1'])
    expect(readStageAction(body + tail).settings).toEqual({})
  readStageAction(body).settings['mine'] = 1
  expect(readStageAction(body).settings).toEqual({})
})

test('a stage action of no named kind is of a deal, of a kind that does not read of none', () => {
  const of = (tail: string) => readStageAction(`account_id=7&event[data][id]=5${tail}`).event.data.entity_type
  expect(of('')).toBe('leads')
  expect(of('&event[data][element_type]=12')).toBe('customers')
  for (const unreadable of ['abc', '', '99']) expect(of(`&event[data][element_type]=${unreadable}`)).toBeNull()
})

test('the action of a widget in a pipeline, with what a person has set there', () => {
  const body = bodyOf({
    event: {
      type: 14,
      type_code: 'lead_status_changed',
      data: { id: 5, element_type: 2, status_id: 102, pipeline_id: 100, direction_of_movement: 'went_to_trigger' },
      time: 3,
    },
    action: { settings: { widget: { settings: { note: 'x' } } } },
    subdomain: 'example',
    account_id: 7,
  })
  expect(readStageAction(body)).toEqual({
    account_id: 7,
    subdomain: 'example',
    event: {
      type: 14,
      type_code: 'lead_status_changed',
      time: 3,
      data: { id: 5, entity_type: 'leads', status_id: 102, pipeline_id: 100, direction_of_movement: 'went_to_trigger' },
    },
    settings: { note: 'x' },
  })
  expect(() => readStageAction('account_id=7')).toThrow('unknown_hook')
})

test('the block of a widget in a bot', () => {
  const return_url = 'https://example.amocrm.ru/api/v4/salesbot/1/continue/2'
  expect(readBotBlock(bodyOf({ token: 't', data: { a: 1 }, return_url }))).toEqual({
    token: 't',
    data: { a: '1' },
    return_url,
  })
  expect(readBotBlock(bodyOf({ token: 't', data: ['a', 'b'], return_url })).data).toEqual(['a', 'b'])
  expect(readBotBlock(bodyOf({ token: 't', data: 'text', return_url })).data).toBe('text')
  expect(readBotBlock(bodyOf({ token: 't', return_url })).data).toBeUndefined()
  expect(() => readBotBlock(bodyOf({ data: { a: 1 }, return_url }))).toThrow('unknown_hook')
})

/* WHAT AMO HAS REALLY SENT (December 2026): `fixtures/hooks.json` holds the bodies of two technical accounts, one of each kind,
   byte for byte but for the ids, moments and names, which are invented. */

const real = (what: string): HookEvent[] => {
  const { account, events, rejected } = readWebhook(REAL[what as keyof typeof REAL])
  expect([account, rejected]).toEqual([{ id: 1_000_001, subdomain: 'example' }, []])
  return events
}

test('every body amo has sent is read whole', () => {
  for (const what of Object.keys(REAL)) expect(real(what), what).toHaveLength(1)
})

test('names, tags, values of fields and texts of tasks come with entities and are read as they were written', () => {
  const [lead] = real('leads add')
  if (lead?.kind !== 'card') throw new Error('no card')
  const values = lead.card.custom_fields_values?.map((field) => [
    field.field_name,
    field.values.map(({ value }) => value),
  ])
  expect(Object.fromEntries(values ?? [])).toMatchObject({
    text: ['a & <b>'],
    numeric: ['12.5'],
    checkbox: ['1'],
    date: ['1790024400'],
    multiselect: ['Red', 'Green'],
    radiobutton: ['Green'],
    smart_address: ['Minsk', 'BY'],
    url: ['https://example.com/?a=1&b=2'],
    birthday: ['17.05.1990'],
    legal_entity: [{ name: 'Example Ltd', inn: '100000001' }],
    textarea: ['one\ntwo'],
  })
  expect(lead.card.tags.map(({ name }) => name)).toEqual(['a', 'b, c'])

  const client = {
    id: 1,
    type: 'contact',
    name: 'Ann &amp; &lt;Co&gt; &quot;x&quot; &amp;lt;',
    tags: [{ id: 2, name: 'a &amp; b' }],
  }
  const { card } = only({ contacts: { add: [client] } }, 'card')
  expect(card).toMatchObject({ name: 'Ann & <Co> "x" &lt;', tags: [{ name: 'a & b' }] })

  /* What a task was before, its result, a note and an element are not escaped: taken as they come. */
  const renamed = { id: 3, text: 'a &amp; b', old_text: 'a & &amp; b' }
  expect(only({ task: { update: [renamed] } }, 'task').task).toMatchObject({ text: 'a & b', old_text: 'a & &amp; b' })
  expect(real('task update closed')).toMatchObject([{ task: { result: { text: 'done & <b>' }, isCompletedNow: true } }])
  expect(real('leads note 4')).toMatchObject([{ note: { text: 'a & <b>\nline' } }])
  expect(real('catalogs add')).toMatchObject([
    { element: { name: 'a & <b> "q"', custom_fields_values: [{ values: [{ value: 'a & <b> "q"' }] }] } },
  ])
})

test('every kind of note is known by its number, with what it holds by the names of the API', () => {
  const held: Record<string, [string, object]> = {
    4: ['common', { text: 'a & <b>\nline' }],
    5: ['attachment', { file_name: 'a b.png' }],
    11: ['call_out', { uniq: 'u2', duration: 0, source: 'Example', phone: '375290000001' }],
    16: ['site_visit', { url: 'https://example.com/?a=1&b=2' }],
    18: ['targeting_in', { campaign: 'c', service: 'facebook' }],
    19: ['targeting_out', { campaign: 'c', service: 'facebook' }],
    24: ['geolocation', { text: 'here', longitude: 27.5, latitude: 53.9 }],
    28: ['message_cashier', { status: 'shown', text: 'a & <b> "q"' }],
    29: ['invoice_paid', { service: 'Example', text: 'paid' }],
    32: ['link_followed', { url: 'https://example.com' }],
    34: ['extended_service_message', { service: 'Example', text: 'a & <b> "q"' }],
    37: ['key_action_completed', { text: 'a & <b> "q"' }],
    38: ['ai_result', { talk_id: 7, text: 'a & <b> "q"' }],
    101: ['dropbox_attachment', { filename: 'a.png', link: null }],
    102: ['sms_in', { text: 'a & <b> "q"', phone: '375290000001' }],
    103: ['sms_out', { text: 'x', phone: '375290000001' }],
  }
  for (const [number, [note_type, params]] of Object.entries(held))
    expect(real(`leads note ${number}`), note_type).toMatchObject([
      { note: { note_type, params, entity_type: 'leads' } },
    ])
  expect(real('contacts note 10')).toMatchObject([
    {
      note: {
        note_type: 'call_in',
        entity_type: 'contacts',
        params: { duration: 5, call_status: 4, call_result: 'ok' },
      },
    },
  ])
  expect(real('contacts note 25')).toMatchObject([
    { note: { note_type: 'service_message', entity_type: 'companies', params: { service: 'Example', text: 'x & y' } } },
  ])

  /* JSON that is none, and a kind without a name: the text stays, and nothing is made up of it. */
  const odd = (note_type: number, text: string) =>
    only({ leads: { note: [{ note: { id: 9, note_type, text } }] } }, 'note').note
  expect(odd(10, '{"UNIQ":')).toMatchObject({ note_type: 'call_in', params: null, text: '{"UNIQ":' })
  expect(odd(10, '[1]').params).toBeNull()
  expect(odd(77, '{"a":1}')).toMatchObject({ note_type: null, params: null })
})

test('a request names its deal when it comes, and its cards when it is accepted or declined', () => {
  expect(real('unsorted add add-forms')).toMatchObject([
    {
      action: 'add',
      incoming: { category: 'forms', source_name: '& form', source_uid: 'own-1790000809', lead_ids: [200_071] },
    },
  ])
  expect(real('unsorted delete accept-forms')).toMatchObject([
    { action: 'accept', incoming: { source_name: null, lead_ids: [200_010], contact_ids: [200_007] } },
  ])
  expect(real('unsorted delete decline-forms')).toMatchObject([
    {
      action: 'decline',
      incoming: { source_name: 'form', source_uid: 'own-2', lead_ids: [200_044], contact_ids: [200_012] },
    },
  ])
})

test('who had it before is told of a deal, a client and a task alike', () => {
  expect(real('leads responsible')).toMatchObject([
    { action: 'responsible', card: { responsible_user_id: 78, old_responsible_user_id: 77, updated_by: 77 } },
  ])
  expect(real('task update given')).toMatchObject([
    { action: 'update', task: { responsible_user_id: 78, old_responsible_user_id: 77, updated_by: 77 } },
  ])
})
