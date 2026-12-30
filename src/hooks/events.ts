import { z } from '#zod'

import {
  anything,
  elementsOf,
  escapedText,
  fields,
  flag,
  id,
  idOrNone,
  idsOf,
  number,
  tags,
  text,
  whole,
} from './values.ts'

/* WHAT A WEBHOOK TELLS, in the names of the API v4. `raw` holds the element as it came: what has no name here is there. */

const CARDS = { 1: 'contacts', 2: 'leads', 3: 'companies', 12: 'customers' } as const
export type HookCardType = (typeof CARDS)[keyof typeof CARDS]
/* 1 a contact, 2 a deal, 3 a company, 12 a buyer. */
const cardType = whole.transform((value): HookCardType | null =>
  value === null ? null : (Object.entries(CARDS).find(([key]) => Number(key) === value)?.[1] ?? null),
)

const authorship = {
  responsible_user_id: whole,
  /** Whose it was, when that is what has changed. */
  old_responsible_user_id: whole,
  created_user_id: whole,
  created_at: whole,
  updated_at: whole,
}

/** A deal, contact, company or buyer. A deleted one has its id and little else, a pipeline's own hook only the stages. */
const card = z
  .object({
    id,
    name: escapedText,
    price: number,
    status_id: idOrNone,
    old_status_id: idOrNone,
    pipeline_id: idOrNone,
    old_pipeline_id: idOrNone,
    ...authorship,
    modified_user_id: whole,
    date_create: whole,
    last_modified: whole,
    linked_company_id: idOrNone,
    linked_leads_id: anything,
    tags,
    custom_fields: fields,
  })
  .transform(
    ({
      created_user_id,
      modified_user_id,
      date_create,
      last_modified,
      linked_company_id,
      linked_leads_id,
      custom_fields,
      ...rest
    }) => ({
      ...rest,
      created_by: created_user_id,
      updated_by: modified_user_id,
      created_at: rest.created_at ?? date_create,
      updated_at: rest.updated_at ?? last_modified,
      company_id: linked_company_id,
      lead_ids: idsOf(linked_leads_id),
      /** For `fieldValue` and `phonesOf`. Values are the texts of the hook: a date is a string of seconds. */
      custom_fields_values: custom_fields,
    }),
  )
export type HookCard = z.output<typeof card>

const NOTE_TYPES: Readonly<Record<number, string>> = {
  4: 'common',
  5: 'attachment',
  10: 'call_in',
  11: 'call_out',
  16: 'site_visit',
  18: 'targeting_in',
  19: 'targeting_out',
  24: 'geolocation',
  25: 'service_message',
  28: 'message_cashier',
  29: 'invoice_paid',
  32: 'link_followed',
  34: 'extended_service_message',
  37: 'key_action_completed',
  38: 'ai_result',
  101: 'dropbox_attachment',
  102: 'sms_in',
  103: 'sms_out',
}
/* What a text alone tells, by the kind of the note; of the others it is JSON. */
const ONE_PARAM: Readonly<Record<string, string>> = {
  common: 'text',
  key_action_completed: 'text',
  attachment: 'file_name',
  link_followed: 'url',
}
/* amo writes some of the names in its JSON as its old API did. */
const OLD_NAMES: Readonly<Record<string, string>> = {
  UNIQ: 'uniq',
  DURATION: 'duration',
  SRC: 'source',
  LINK: 'link',
  PHONE: 'phone',
  FILE_NAME: 'filename',
}
const jsonObject = z.record(z.string(), z.unknown())

function paramsOf(note_type: string | null, given: string | null): Record<string, unknown> | null {
  if (note_type === null || given === null) return null
  const only = ONE_PARAM[note_type]
  if (only !== undefined) return { [only]: given }
  try {
    const params = jsonObject.parse(JSON.parse(given))
    return Object.fromEntries(Object.entries(params).map(([name, value]) => [OLD_NAMES[name] ?? name, value]))
  } catch {
    return null
  }
}
const note = z
  .object({
    id,
    element_id: idOrNone,
    element_type: cardType,
    note_type: whole,
    /** Of an ordinary note. Of a call and the like it is JSON, see `params`. */
    text,
    created_by: whole,
    modified_by: whole,
    created_at: whole,
    updated_at: whole,
  })
  .transform(({ element_id, element_type, note_type: kind, modified_by, ...rest }) => {
    const note_type = NOTE_TYPES[kind ?? 0] ?? null
    return {
      ...rest,
      entity_id: element_id,
      entity_type: element_type,
      /** As in `amo.leads.notes`; `null` for a kind we do not know, its number is in `raw`. */
      note_type,
      /** What the note holds, by the names of the API (`uniq`, `duration`, `link` of a call), the values as the hook has them:
       *  texts as they were written, an `address` as `{ default }`. `null` when it cannot be read. */
      params: paramsOf(note_type, rest.text),
      updated_by: modified_by,
    }
  })
export type HookNote = z.output<typeof note>

const task = z
  .object({
    id,
    text: escapedText,
    element_id: idOrNone,
    element_type: cardType,
    task_type: idOrNone,
    status: flag,
    /** The deadline in seconds. `complete_till` of a hook is a text without its time zone. */
    complete_before: whole,
    ...authorship,
    modified_by: whole,
    action_close: flag,
    old_text: text,
    result: z.object({ text }).nullable().catch(null),
  })
  .transform(
    ({
      element_id,
      element_type,
      task_type,
      status,
      complete_before,
      created_user_id,
      modified_by,
      action_close,
      ...rest
    }) => ({
      ...rest,
      entity_id: element_id,
      entity_type: element_type,
      task_type_id: task_type,
      is_completed: status,
      complete_till: complete_before,
      created_by: created_user_id,
      updated_by: modified_by,
      /** This very change has completed it. */
      isCompletedNow: action_close === true,
    }),
  )
export type HookTask = z.output<typeof task>

const inside = z
  .object({ leads: anything, contacts: anything, companies: anything })
  .catch({ leads: [], contacts: [], companies: [] })
const formOf = z.object({ source: text, source_uid: text }).catch({ source: null, source_uid: null })
const incoming = z
  .object({
    uid: z.string().min(1),
    category: text,
    source: text,
    source_name: text,
    source_uid: text,
    pipeline_id: idOrNone,
    lead_id: idOrNone,
    created_at: whole,
    modified_user_id: whole,
    data: inside,
    accept_result: inside,
    decline_result: inside,
    /** The form as it was filled in: the only place where a declined one names its source. */
    source_data: formOf,
  })
  .transform(({ lead_id, source, data, accept_result, decline_result, modified_user_id, source_data, ...rest }) => {
    const all = (what: 'leads' | 'contacts' | 'companies') => [
      ...new Set([data, accept_result, decline_result].flatMap((from) => idsOf(from[what]))),
    ]
    return {
      ...rest,
      source_name: rest.source_name ?? source ?? source_data.source,
      source_uid: rest.source_uid ?? source_data.source_uid,
      updated_by: modified_user_id,
      lead_ids: [...new Set([...(lead_id === null ? [] : [lead_id]), ...all('leads')])],
      contact_ids: all('contacts'),
      company_ids: all('companies'),
    }
  })
export type HookIncoming = z.output<typeof incoming>

const element = z
  .object({
    id,
    catalog_id: id,
    name: text,
    created_by: whole,
    modified_by: whole,
    created_at: whole,
    updated_at: whole,
    custom_fields: fields,
  })
  .transform(({ modified_by, custom_fields, ...rest }) => ({
    ...rest,
    updated_by: modified_by,
    custom_fields_values: custom_fields,
  }))
export type HookElement = z.output<typeof element>

const talk = z
  .object({
    talk_id: id,
    chat_id: text,
    contact_id: idOrNone,
    entity_id: idOrNone,
    /** `lead`, `customer`. */
    entity_type: text,
    is_in_work: flag,
    is_read: flag,
    rate: whole,
    origin: text,
    created_at: whole,
    updated_at: whole,
  })
  .transform(({ talk_id, ...rest }) => ({ id: talk_id, ...rest }))
export type HookTalk = z.output<typeof talk>

const person = z.object({ id: text, type: text, name: text, user_id: idOrNone }).nullable().catch(null)
const message = z
  .object({
    id: z.string().min(1),
    chat_id: text,
    talk_id: idOrNone,
    contact_id: idOrNone,
    entity_id: idOrNone,
    element_id: idOrNone,
    element_type: cardType,
    text,
    message_type: text,
    /** The messenger: `telegram`. */
    origin: text,
    created_at: whole,
    author: person,
    recipient: person,
    attachment: z.object({ type: text, link: text, file_name: text }).nullable().catch(null),
  })
  .transform(({ element_id, element_type, entity_id, ...rest }) => ({
    ...rest,
    entity_id: entity_id ?? element_id,
    entity_type: element_type,
  }))
export type HookMessage = z.output<typeof message>

const review = z.object({ id, source_id: idOrNone, status: text, reject_reason: text })
const template = z.object({
  id,
  name: text,
  /** `waba`. */
  type: text,
  reviews: anything.transform((given) => elementsOf(given).flatMap((one) => review.safeParse(one).data ?? [])),
})
export type HookTemplate = z.output<typeof template>

type CardAction = 'add' | 'update' | 'delete' | 'restore' | 'status' | 'responsible'
interface Told {
  /** The element as it came, every value a text. */
  raw: unknown
}

/** `kind` is ours: what to tell the events apart by. */
export type HookEvent = Told &
  (
    | {
        kind: 'card'
        entity: HookCardType
        /** A contact and a company tell a new responsible person as `update`: see `old_responsible_user_id`. */
        action: CardAction
        card: HookCard
      }
    | { kind: 'note'; action: 'add'; note: HookNote }
    | { kind: 'task'; action: 'add' | 'update' | 'delete' | 'responsible'; task: HookTask }
    /** An accepted or declined request comes to amo's `delete`. */
    | { kind: 'incoming'; action: 'add' | 'update' | 'accept' | 'decline' | 'delete'; incoming: HookIncoming }
    | { kind: 'element'; action: 'add' | 'update' | 'delete'; element: HookElement }
    | { kind: 'talk'; action: 'add' | 'update'; talk: HookTalk }
    /** `incoming`: written by the client. */
    | { kind: 'message'; action: 'add'; direction: 'incoming' | 'outgoing'; message: HookMessage }
    | { kind: 'template_review'; action: 'add'; template: HookTemplate }
  )

const typed = z.object({ type: text }).catch({ type: null })
const wrapped = z.object({ note: anything })
const cardAction = z.enum(['add', 'update', 'delete', 'restore', 'status', 'responsible'])
const change = z.enum(['add', 'update', 'delete'])
const taskAction = z.enum(['add', 'update', 'delete', 'responsible'])
const talkAction = z.enum(['add', 'update'])
const ended = z.object({ action: z.enum(['accept', 'decline']) })

function cardEvent(entity: HookCardType, action: string, raw: unknown): HookEvent {
  if (action === 'note') return { kind: 'note', action: 'add', note: note.parse(wrapped.parse(raw).note), raw }
  return { kind: 'card', entity, action: cardAction.parse(action), card: card.parse(raw), raw }
}

/** By the key of the body. Throws on what it does not know. */
export const READERS: Readonly<Record<string, (action: string, raw: unknown) => HookEvent>> = {
  leads: (action, raw) => cardEvent('leads', action, raw),
  customers: (action, raw) => cardEvent('customers', action, raw),
  /* Companies come among the contacts, told apart by `type`. */
  contacts: (action, raw) => cardEvent(typed.parse(raw).type === 'company' ? 'companies' : 'contacts', action, raw),
  companies: (action, raw) => cardEvent('companies', action, raw),
  task: (action, raw) => ({ kind: 'task', action: taskAction.parse(action), task: task.parse(raw), raw }),
  unsorted: (action, raw) => ({
    kind: 'incoming',
    action: (action === 'delete' && ended.safeParse(raw).data?.action) || change.parse(action),
    incoming: incoming.parse(raw),
    raw,
  }),
  catalogs: (action, raw) => ({ kind: 'element', action: change.parse(action), element: element.parse(raw), raw }),
  talk: (action, raw) => ({ kind: 'talk', action: talkAction.parse(action), talk: talk.parse(raw), raw }),
  message: (action, raw) => ({
    kind: 'message',
    action: z.literal('add').parse(action),
    direction: 'incoming',
    message: message.parse(raw),
    raw,
  }),
  outgoing_message: (action, raw) => ({
    kind: 'message',
    action: z.literal('add').parse(action),
    direction: 'outgoing',
    message: message.parse(raw),
    raw,
  }),
  chat_template_review: (action, raw) => ({
    kind: 'template_review',
    action: z.literal('add').parse(action),
    template: template.parse(raw),
    raw,
  }),
}
