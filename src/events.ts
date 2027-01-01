import { z } from '#zod'

import { readAll, readList } from './answers.ts'
import { IDS_AT_ONCE, bounded, tooMany } from './by-ids.ts'
import { AmoError } from './errors.ts'
import { inRange, type Page, pagesOf, rangeQuery, type TimeRange } from './pages.ts'
import { getOne } from './requests.ts'
import { selfLinks } from './shapes/common.ts'
import { extra, softObject } from './shapes/soft.ts'
import { unescaped } from './text.ts'
import type { Parts, Transport } from './transport.ts'

/* EVENTS: what has happened in the account, newest first and in no other order. Read only; amo writes them. */

const id = z.int().positive()
const user = z.int().nonnegative()

/* One change of `value_before` or `value_after`: a list of objects, each with one of these keys, by the type of the event.
   Others are told as they are. */
const change = softObject({
  /* `lead_status_changed` */
  lead_status: softObject({ id, pipeline_id: id }).optional(),
  /* `customer_status_changed`; not seen by ourselves */
  customer_status: softObject({ id }).optional(),
  /* `entity_responsible_changed` */
  responsible_user: softObject({ id: user }).optional(),
  /* `custom_field_{id}_value_changed`: every change of a field; `enum_id` for fields of options. */
  custom_field_value: softObject({
    field_id: id,
    field_type: z.int(),
    enum_id: z.int().nullish(),
    text: z.string(),
    is_masked: extra(z.boolean()),
  }).optional(),
  /* `sale_field_changed`: the price of a deal. */
  sale_field_value: softObject({ sale: z.number(), sale_with_minor_units: extra(z.number().nullable()) }).optional(),
  /* `name_field_changed` */
  name_field_value: softObject({ name: z.string() }).optional(),
  /* `entity_tag_added`, `entity_tag_deleted` */
  tag: softObject({ name: z.string() }).optional(),
  /* `entity_linked`, `entity_unlinked`: the key is `link` for both. The type is `false` for an element of a list. */
  link: softObject({ entity: softObject({ type: z.union([z.string(), z.literal(false)]), id }) }).optional(),
  /* Events of notes, calls and SMS, and `task_result_added`. With `with=note` the text comes too, as it was written. */
  note: softObject({ id, text: z.string().nullish() }).optional(),
  /* `task_text_changed` */
  task: softObject({ text: z.string() }).optional(),
  /* `task_deadline_changed` */
  task_deadline: softObject({ timestamp: z.int() }).optional(),
  /* `task_type_changed` */
  task_type: softObject({ id }).optional(),
  /* Messages of chats; not seen by ourselves. */
  message: softObject({
    id: z.string(),
    origin: z.string().optional(),
    talk_id: z.coerce.number().optional(),
  }).optional(),
})
export type EventChange = z.infer<typeof change>

const linked = softObject({
  id,
  /** Only when asked by `with`. */
  name: extra(z.string().nullable()),
  is_deleted: extra(z.boolean()),
  /** Of an element: its list, and with `with: ['catalog_name']` the name of the list. */
  catalog_id: id.optional(),
  catalog_name: extra(z.string().nullable()),
  /** Of a chat message: whose it is, when the event names the deal or the buyer. */
  linked_talk_contact_id: id.optional(),
  /** Of a contact that lies among the incoming requests, or a deal that does. */
  is_unsorted: extra(z.boolean()),
  _links: selfLinks,
})

const rawEvent = softObject({
  id: z.string().min(1),
  type: z.string(),
  entity_id: id,
  /** In the singular: `lead`, `contact`, `company`, `customer`, `task`, `talk`; `catalog_element` for an element of any list,
   *  though it is asked for as `catalog_{id}`: which list it is stands in `_embedded.entity.catalog_id`. */
  entity_type: z.string(),
  /** 0: a robot, which is also what an integration's key writes as. */
  created_by: z.int(),
  created_at: z.int(),
  value_after: z.array(change),
  value_before: z.array(change),
  account_id: extra(z.int()),
  /** amo's words for the type of the event, and for that of the thing. */
  name: extra(z.string().nullable()),
  entity_type_name: extra(z.string().nullable()),
  /** The integration that wrote it. */
  oauth_client_uuid: extra(z.string().nullable()),
  _links: selfLinks,
  /* For some types of talks amo gives an empty list here. */
  _embedded: softObject({ entity: z.union([linked, z.array(z.unknown())]).optional() }).optional(),
})

/* The text of an ordinary note, of a key action and of a task result comes with `&`, `<`, `>` and `"` as entities; no
   other does. */
const ESCAPED = new Set(['common_note_added', 'key_action_completed', 'task_result_added'])

const written = (changes: EventChange[]): EventChange[] =>
  changes.map((one) => (one.note?.text ? { ...one, note: { ...one.note, text: unescaped(one.note.text) } } : one))

export const eventShape = rawEvent.transform((event) =>
  ESCAPED.has(event.type)
    ? { ...event, value_after: written(event.value_after), value_before: written(event.value_before) }
    : event,
)
export type Event = z.infer<typeof rawEvent>

const eventType = softObject({ key: z.string(), type: z.int(), lang: z.string() })
export type EventType = z.infer<typeof eventType>

export type EventEntity = 'lead' | 'contact' | 'company' | 'customer' | 'task' | 'talk' | `catalog_${number}`

/** The types of the reference; `custom_field_{id}_value_changed` for one field; the account may hold more (`types`). */
export type EventTypeKey =
  | `${'lead' | 'contact' | 'company' | 'customer'}_${'added' | 'deleted' | 'linked' | 'unlinked'}`
  | `${'lead' | 'contact' | 'company'}_restored`
  | 'lead_status_changed'
  | 'customer_status_changed'
  | `task_${'added' | 'deleted' | 'completed' | 'type_changed' | 'text_changed' | 'deadline_changed' | 'result_added'}`
  | `${'incoming' | 'outgoing'}_${'call' | 'mail' | 'chat_message' | 'sms'}`
  | 'entity_direct_message'
  | `entity_${'tag_added' | 'tag_deleted' | 'linked' | 'unlinked' | 'responsible_changed' | 'merged'}`
  | `${'sale' | 'name' | 'ltv'}_field_changed`
  | 'custom_field_value_changed'
  | `custom_field_${number}_value_changed`
  | `${'common' | 'attachment' | 'targeting_in' | 'targeting_out' | 'geo' | 'service' | 'site_visit'}_note_added`
  | 'common_note_deleted'
  | 'message_to_cashier_note_added'
  | 'key_action_completed'
  | 'link_followed'
  | (string & Record<never, never>)

interface Values {
  /** `lead_status_changed`: the stage and its pipeline; a stage amo does not know is refused. */
  leads_statuses: readonly { pipeline_id: number; status_id: number }[]
  /** `customer_status_changed`; not seen by ourselves. */
  customers_statuses: readonly { status_id: number }[]
  /** `entity_responsible_changed` */
  responsible_user_id: number | readonly number[]
  /** The options of one field: `type` must be `custom_field_{id}_value_changed` alone. */
  custom_field_values: readonly number[]
  /** The exact value: `custom_field_value_changed`, `sale_field_changed`, `name_field_changed`, `ltv_field_changed`,
   *  `nps_rate_added`. */
  value: string | number
}

/** One filter by the value before or after a change. Each goes with its types, amo refuses another one. */
export type EventValue = {
  [Kind in keyof Values]: Pick<Values, Kind> & { [Other in Exclude<keyof Values, Kind>]?: never }
}[keyof Values]

export interface EventWith {
  /** The names of the linked entities and of the event's own. */
  with?: readonly (
    | 'contact_name'
    | 'lead_name'
    | 'company_name'
    | 'customer_name'
    | 'catalog_name'
    | 'catalog_element_name'
    /** The text of the note in `value_after`. */
    | 'note'
  )[]
}

export interface EventOptions extends EventWith {
  /** 250 at most. */
  id?: readonly string[]
  /** When it happened, seconds, both ends included. A second of a hundred events and more may lose some of them at a
   *  border, and new events shift the pages, so one may come twice: `/walk` reads them all, each once. */
  created?: TimeRange
  /** At most 10 people; 0 is the robot. A person who is not in the account is refused. */
  created_by?: number | readonly number[]
  entity?: readonly EventEntity[]
  /** At most 10, and only beside exactly one `entity`. */
  entity_id?: readonly number[]
  /** A type amo does not know is refused; one field type goes alone. */
  type?: readonly EventTypeKey[]
  value_before?: EventValue
  value_after?: EventValue
  /** 250 by default: amo gives no more, the reference says 100. */
  limit?: number
  /** This page alone, by one request: for whoever keeps his place himself. It comes also when nothing on it is what was
   *  asked (`count` tells how many there were), an empty one does not. */
  page?: number
}

export interface Events {
  /** Newest first. amo gives 250 a page at most. */
  pages: (options?: EventOptions) => AsyncGenerator<Page<Event>, void, void>
  /** `null`: there is none with this id. */
  get: (id: string, options?: EventWith) => Promise<Event | null>
  /** Every type this account knows, with its name in `language` (`ru`, `en`, …; the key's person's by default). */
  types: (options?: { language?: string }) => Promise<EventType[]>
}

const LIST = 'GET /api/v4/events'
const GET = 'GET /api/v4/events/{id}'
const TYPES = 'GET /api/v4/events/types'

const AT_ONCE = 10

type Query = NonNullable<Parts['query']>

/* An empty list stays one, so that nothing is asked and nothing found: amo would answer it with everything. */
const joined = (values: readonly (string | number)[]) => (values.length === 0 ? [] : values.join(','))

function valueQuery(side: 'value_before' | 'value_after', filter: EventValue | undefined): Query {
  if (!filter) return {}
  const key = `filter[${side}]`
  if (filter.value !== undefined) return { [`${key}[value]`]: filter.value }
  /* A list in brackets answers 500: one string with commas is what amo reads. */
  /* 0 is a person too, the robot: only an absent filter is skipped. */
  if (filter.responsible_user_id !== undefined)
    return { [`${key}[responsible_user_id]`]: joined([filter.responsible_user_id].flat()) }
  if (filter.custom_field_values) return { [`${key}[custom_field_values]`]: joined(filter.custom_field_values) }
  const [kind, stages] = filter.leads_statuses
    ? (['leads_statuses', filter.leads_statuses] as const)
    : (['customers_statuses', filter.customers_statuses ?? []] as const)
  /* Without a stage there would be no filter at all, and amo would answer with everything. */
  if (stages.length === 0) return { [`${key}[${kind}]`]: [] }
  return Object.fromEntries(
    stages.flatMap((stage, index) =>
      Object.entries(stage).map(([name, value]) => [`${key}[${kind}][${index}][${name}]`, value]),
    ),
  )
}

function refuse(path: string, code: string, max?: number): never {
  throw new AmoError('invalid', { operation: LIST, faults: [{ path, code, ...(max && { max }) }] })
}

function check({ id: ids, entity, entity_id, value_before, value_after }: EventOptions, authors?: number[]): void {
  if (ids && ids.length > IDS_AT_ONCE) tooMany(LIST, 'id')
  for (const [side, filter] of [
    ['value_before', value_before],
    ['value_after', value_after],
  ] as const) {
    /* Of two amo would be sent one, and the other would be dropped in silence. */
    if (filter && Object.keys(filter).length !== 1) refuse(side, 'one_filter')
  }
  if (entity_id && entity?.length !== 1) refuse('entity', 'needs_one')
  if (entity_id && entity_id.length > AT_ONCE) refuse('entity_id', 'too_many', AT_ONCE)
  /* amo takes 0 for «no filter» and gives everything. */
  if (entity_id?.some((one) => !(one > 0))) refuse('entity_id', 'wrong_kind')
  if (authors && authors.length > AT_ONCE) refuse('created_by', 'too_many', AT_ONCE)
}

const besides = (event: Event) => {
  const card = event._embedded?.entity
  return card && !Array.isArray(card) ? card : undefined
}

/* An element is asked for by its list and comes back as `catalog_element`, the list standing beside. A chat message is
   filtered by the contact and may name the deal or the buyer of the talk, the contact standing beside (not seen by
   ourselves). */
const sameEntity = (event: Event, entity: readonly EventEntity[]) =>
  entity.some((one) => one === event.entity_type) ||
  (event.entity_type === 'catalog_element' && entity.includes(`catalog_${besides(event)?.catalog_id ?? 0}`)) ||
  (entity.includes('contact') && event.type.endsWith('_chat_message'))

const sameCard = (event: Event, ids: readonly number[], entity: readonly EventEntity[] = []) =>
  ids.includes(event.entity_id) ||
  (entity.includes('contact') && ids.includes(besides(event)?.linked_talk_contact_id ?? 0))

const sameValue = (told: string | number, asked: string | number): boolean =>
  String(told).toLowerCase() === String(asked).toLowerCase() || Number(told) === Number(asked)

/* Does one side of an event hold what the filter by it asks? What a change does not show passes. */
function holds(changes: readonly EventChange[], filter: EventValue | undefined): boolean {
  if (!filter) return true
  return changes.some((one) => {
    const { lead_status: stage, custom_field_value: field } = one
    if (filter.leads_statuses)
      return filter.leads_statuses.some(
        (wanted) => wanted.status_id === stage?.id && wanted.pipeline_id === stage?.pipeline_id,
      )
    if (filter.customers_statuses)
      return filter.customers_statuses.some((wanted) => wanted.status_id === one.customer_status?.id)
    if (filter.responsible_user_id !== undefined)
      return [filter.responsible_user_id].flat().includes(one.responsible_user?.id ?? -1)
    if (filter.custom_field_values) return filter.custom_field_values.includes(field?.enum_id ?? -1)
    /* Of the fields only a text (1) and a number (2) come back as they are asked. */
    const told =
      one.sale_field_value?.sale ??
      one.name_field_value?.name ??
      (field && (field.field_type === 1 || field.field_type === 2) ? field.text : undefined)
    return told === undefined || sameValue(told, filter.value)
  })
}

/* The generic type finds the changes of every field, which amo names by their ids. */
const sameType = (type: string, asked: readonly string[]) =>
  asked.includes(type) ||
  (asked.includes('custom_field_value_changed') && /^custom_field_\d+_value_changed$/u.test(type))

export function createEvents(transport: Transport): Events {
  return {
    pages(options = {}) {
      const { id: ids, created, created_by, entity, entity_id, type, value_before, value_after, with: withs } = options
      const authors = created_by === undefined ? undefined : [created_by].flat()
      check(options, authors)
      return pagesOf(transport, {
        operation: LIST,
        key: 'events',
        shape: eventShape,
        parts: {
          query: {
            /* By a list in brackets amo does not filter at all: one string with commas. */
            'filter[id]': ids && joined(ids),
            'filter[entity][]': entity,
            'filter[entity_id][]': entity_id,
            'filter[type]': type && joined(type),
            'filter[created_by][]': authors,
            /* A `to` without a `from` amo refuses. */
            ...rangeQuery(LIST, 'created_at', bounded(created)),
            ...valueQuery('value_before', value_before),
            ...valueQuery('value_after', value_after),
            with: withs?.join(',') || undefined,
          },
        },
        limit: options.limit,
        page: options.page,
        fits: (event, slack) =>
          (ids?.includes(event.id) ?? true) &&
          inRange(event.created_at, created, slack) &&
          (authors?.includes(event.created_by) ?? true) &&
          (entity === undefined || sameEntity(event, entity)) &&
          (entity_id === undefined || sameCard(event, entity_id, entity)) &&
          (type === undefined || sameType(event.type, type)) &&
          holds(event.value_before, value_before) &&
          holds(event.value_after, value_after),
      })
    },

    async get(eventId, { with: withs } = {}) {
      /* Without an id the address is the list. */
      if (eventId.trim() === '') refuse('id', 'empty')
      return getOne(transport, GET, eventShape, {
        path: { id: eventId },
        query: { with: withs?.join(',') || undefined },
      })
    },

    async types({ language } = {}) {
      const answer = await transport.send(TYPES, { query: { language_code: language } })
      return readAll(eventType, TYPES, answer, readList('events_types', TYPES, answer).elements)
    },
  }
}
