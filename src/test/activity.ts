// Notes, tasks, calls and events.

import { badBody, batch } from './cards.ts'
import { tieFile } from './drive.ts'
import { type Filter, type FilterPart, ids, list, moment, strings } from './list.ts'
import {
  fail,
  isInt,
  isObject,
  link,
  mistyped,
  NO_CONTENT,
  numbered,
  ok,
  overlong,
  problem,
  refused,
  requestId,
  withs,
  type Ctx,
  type FieldError,
  type ItemErrors,
  type Reply,
} from './reply.ts'
import type { AmoEvent, Card, CardType, EntityType, Note, Task, World } from './types.ts'
import { dropped, tooLong } from './values.ts'
import { CLOSED_STATUSES, emit, ENTITY_TYPES, exists, nextId, statusOf, type Ref } from './world.ts'

/* NOTES */

/* What a param of a note has to be. `number`: a number or its text; `scalar`: a text or a number. */
interface Rule {
  kind: 'text' | 'int' | 'scalar' | 'number' | 'url' | 'uuid' | 'contacts' | 'choice'
  optional?: boolean
  /** Told of an empty value too, beside «blank». */
  min?: number
  max?: number
  choices?: readonly string[]
}

const TEXT: Rule = { kind: 'text', min: 1, max: 20_000 }
const WORD: Rule = { kind: 'scalar' }
const CALL: Record<string, Rule> = {
  uniq: WORD,
  duration: { kind: 'int' },
  source: WORD,
  phone: { kind: 'scalar', min: 1, max: 64 },
  link: { kind: 'url', optional: true },
  call_result: { kind: 'scalar', optional: true, max: 255 },
  call_status: { kind: 'choice', optional: true, choices: ['1', '2', '3', '4', '5', '6', '7'] },
  call_responsible: { kind: 'scalar', optional: true, max: 255 },
}
const SERVICE: Record<string, Rule> = { service: { kind: 'scalar', min: 1, max: 64 }, text: TEXT }
const SMS: Record<string, Rule> = { text: TEXT, phone: { kind: 'scalar', optional: true, min: 1, max: 64 } }
const PLACE: Record<string, Rule> = {
  text: TEXT,
  address: WORD,
  longitude: { kind: 'number' },
  latitude: { kind: 'number' },
}
const TARGETING: Record<string, Rule> = {
  contacts: { kind: 'contacts' },
  campaign: WORD,
  service: { kind: 'choice', choices: ['facebook'] },
}
const UUID: Rule = { kind: 'uuid' }

/** The types amo takes from a key, with their params. It knows `zoom_meeting` too, which nobody got it to accept. */
const NOTE_PARAMS: Record<string, Record<string, Rule>> = {
  common: { text: TEXT },
  call_in: CALL,
  call_out: CALL,
  service_message: SERVICE,
  extended_service_message: SERVICE,
  message_cashier: { status: { kind: 'choice', choices: ['created', 'shown', 'canceled'] }, text: TEXT },
  geolocation: PLACE,
  sms_in: SMS,
  sms_out: SMS,
  attachment: { file_uuid: UUID, version_uuid: UUID, file_name: WORD },
  dropbox_attachment: { file_name: WORD },
  site_visit: { url: WORD },
  link_followed: { url: { kind: 'url' } },
  targeting_in: TARGETING,
  targeting_out: TARGETING,
  invoice_paid: { service: WORD, text: TEXT, icon_url: { kind: 'scalar', optional: true } },
  key_action_completed: { name: WORD },
  ai_result: { talk_id: { kind: 'int' }, text: TEXT },
}
/** Types amo has and takes from nobody: a filter by them finds what there is. */
const OWN_TYPES = new Set(['mail_message', 'amomail_message'])

/** The event a new note makes, when it is not `{type}_note_added`. */
const NOTE_EVENTS: Record<string, string> = {
  call_in: 'incoming_call',
  call_out: 'outgoing_call',
  sms_in: 'incoming_sms',
  sms_out: 'outgoing_sms',
  extended_service_message: 'service_note_added',
  service_message: 'service_note_added',
  invoice_paid: 'service_note_added',
  geolocation: 'geo_note_added',
  message_cashier: 'message_to_cashier_note_added',
  dropbox_attachment: 'dropbox_attachment',
  link_followed: 'link_followed',
  key_action_completed: 'key_action_completed',
  ai_result: 'ai_result',
}

/** The numbers amo knows entity and note types by, seen in its fault about a note. */
const ELEMENT_TYPES: Record<CardType, number> = { contacts: 1, leads: 2, companies: 3, customers: 12 }

/* A card a note or a task may be for. With buyers switched off amo knows none of them. */
const there = (world: World, type: CardType, id: number) =>
  type === 'customers'
    ? world.account.customers_mode !== 'disabled' && world.customers.has(id)
    : exists(world, { type, id })
const NOTE_NUMBERS: Record<string, number> = { common: 4, call_in: 10, call_out: 11 }

/** Keys of a note amo knows; it swallows the others without a word. */
const NOTE_KEYS = [
  'id',
  'entity_id',
  'note_type',
  'params',
  'created_by',
  'responsible_user_id',
  'created_at',
  'updated_at',
  'request_id',
  'is_need_to_trigger_digital_pipeline',
]

const UUID_SHAPE = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i

const DIGITS = /^-?\d+(?:\.\d+)?$/

/** The fault of one value, if it has one; `path` is where it stands. */
function paramFault(errors: FieldError[], path: string, value: unknown, rule: Rule): void {
  const refuse = (code: string, detail: string): void => {
    errors.push({ code, path, detail })
  }
  const short = (min: number) =>
    refuse('TooShort', `This value is too short. It should have ${min} character${min > 1 ? 's' : ''} or more.`)
  if (value === '') {
    refuse('NotBlank', 'This value should not be blank.')
    if (rule.min !== undefined) short(rule.min)
    else if (rule.kind === 'choice') fail(errors, 'NotSupportedChoice', path)
    return
  }
  switch (rule.kind) {
    case 'int':
      if (!isInt(value)) mistyped(errors, path, 'int')
      else if (value < 0) fail(errors, 'TooLow', path)
      return
    case 'choice':
      if (!rule.choices?.includes(String(value)) || (path.endsWith('call_status') && typeof value !== 'number'))
        fail(errors, 'NotSupportedChoice', path)
      return
    case 'number':
      if (typeof value !== 'number' && !DIGITS.test(String(value))) refuse('InvalidValue', 'This value is not valid.')
      return
    case 'contacts':
      if (!Array.isArray(value) || value.length === 0) refuse('NotBlank', 'This value should not be blank.')
      return
    case 'uuid':
      if (!UUID_SHAPE.test(String(value))) refuse('51120b12-a2bc-41bf-aa53-cd73daf330d0', 'This is not a valid UUID.')
      return
    case 'url':
      if (typeof value !== 'string' || !/^[a-z]+:\/\/\S+$/i.test(value))
        refuse('57c2f299-1154-4870-89bb-ef3b1f5ad229', 'This value is not a valid URL.')
      return
    default:
      if (typeof value !== 'string' && typeof value !== 'number') return refuse('InvalidType', 'This value is wrong.')
      if (rule.min !== undefined && dropped(String(value)).length < rule.min) short(rule.min)
      if (rule.max !== undefined && tooLong(dropped(String(value)), rule.max)) overlong(errors, path, rule.max)
  }
}

/** `params` of a note checked against its type: unknown ones are refused, unlike unknown keys of the note. */
function paramFaults(errors: FieldError[], type: string, params: Record<string, unknown>): void {
  const rules = NOTE_PARAMS[type]!
  for (const [key, rule] of Object.entries(rules)) {
    if (params[key] === undefined) {
      if (!rule.optional) fail(errors, 'FieldMissing', `params.${key}`)
    } else if (params[key] === null) {
      if (rule.optional) continue
      fail(errors, 'NotNullable', `params.${key}`)
      errors.push({ code: 'NotBlank', path: `params.${key}`, detail: 'This value should not be blank.' })
    } else paramFault(errors, `params.${key}`, params[key], rule)
  }
  for (const key of Object.keys(params))
    if (!Object.hasOwn(rules, key))
      errors.push({ code: 'FieldNotExpected', path: `params.${key}`, detail: 'This field was not expected.' })
}

/** As amo keeps them: texts without what it drops. */
function kept(params: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(params).map(([key, value]) => [key, typeof value === 'string' ? dropped(value) : value]),
  )
}

const escaped = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')

/** How a note reads back: amo adds what was not said, renames and escapes. */
function paramsView(type: string, params: Record<string, unknown>): Record<string, unknown> {
  const or = (key: string) => params[key] ?? null
  switch (type) {
    case 'common': {
      const { text } = params
      if (typeof text !== 'string' && typeof text !== 'number') return params
      return { ...params, text: escaped(`${text}`).trim() }
    }
    case 'call_in':
    case 'call_out': {
      const { call_responsible: _, ...told } = params
      return { ...told, link: or('link'), call_result: or('call_result'), call_status: or('call_status') }
    }
    case 'sms_in':
    case 'sms_out':
      return { ...params, phone: or('phone') }
    case 'geolocation':
      return { ...params, longitude: Number(params.longitude), latitude: Number(params.latitude) }
    case 'attachment': {
      const name = String(params.file_name)
      return {
        is_drive_attachment: true,
        ...params,
        text: name,
        original_name: name,
        file_name: name.replaceAll(' ', '_'),
      }
    }
    case 'dropbox_attachment':
      return { link: null, filename: params.file_name }
    case 'targeting_in':
    case 'targeting_out':
      return { ...params, contacts: Array.isArray(params.contacts) ? params.contacts.map(String) : params.contacts }
    case 'invoice_paid':
      return { ...params, icon_url: or('icon_url') }
    case 'key_action_completed':
      return { text: escaped(String(params.name)) }
    case 'ai_result':
      return { ...params, answer_id: null, is_error: false }
    default:
      return params
  }
}

function noteView(ctx: Ctx, note: Note, withPin: boolean) {
  const { entity_type, params, is_pinned, ...record } = note
  return {
    ...record,
    params: paramsView(note.note_type, params),
    ...(withPin && { is_pinned: is_pinned === true }),
    _links: link(ctx, `${entity_type}/${note.entity_id}/notes/${note.id}`),
  }
}

/* Borders of notes and tasks are compared strictly; a bare number is a `from`; a `from` of nought finds nothing. Notes
   take no `to` without a `from`, tasks do. */
function strictRange<T>(of: (item: T) => number, loneTo: boolean): Filter<T> {
  return (parts) => {
    const bounds = new Map<string, number>()
    for (const { keys, value } of parts) {
      const [side = 'from', more] = keys
      if (more !== undefined || (side !== 'from' && side !== 'to') || !/^\d+$/.test(value)) return undefined
      bounds.set(side, Number(value))
    }
    const from = bounds.get('from')
    const to = bounds.get('to') ?? Number.POSITIVE_INFINITY
    if (from === undefined && !loneTo) return undefined
    if (from === 0) return () => false
    return (item) => of(item) > (from ?? 0) && of(item) < to
  }
}

export function listNotes(ctx: Ctx): Reply {
  const [type, entity] = ctx.params as [CardType, string?]
  const asked = withs(ctx, ['is_pinned'])
  /* `filter[entity_id]` takes the place of the card of the path. */
  const byCard = [...ctx.query.keys()].some((key) => key.startsWith('filter[entity_id]'))
  let items = [...ctx.world.notes.values()].filter((note) => note.entity_type === type)
  if (entity !== undefined && !byCard) items = items.filter((note) => note.entity_id === Number(entity))
  const byType = strings<Note>((note) => note.note_type)
  return list(ctx, {
    key: 'notes',
    items,
    id: (note) => note.id,
    view: (note) => noteView(ctx, note, asked.has('is_pinned')),
    filters: {
      id: ids((note) => note.id),
      entity_id: ids((note) => note.entity_id),
      /* One type amo does not know and it filters none of them. */
      note_type: (parts) =>
        parts.every(({ value }) => Object.hasOwn(NOTE_PARAMS, value) || OWN_TYPES.has(value))
          ? byType(parts)
          : undefined,
      updated_at: strictRange((note) => note.updated_at, false),
    },
    orders: { id: (note) => note.id, updated_at: (note) => note.updated_at },
    params: ['with'],
  })
}

/** The note an address names: of its kind, and of its card when the address names one. */
function noteAt(world: World, type: CardType, card: string | undefined, id: unknown): Note | undefined {
  const note = world.notes.get(Number(id))
  if (!note || note.entity_type !== type) return undefined
  return card === undefined || note.entity_id === Number(card) ? note : undefined
}

export function getNote(ctx: Ctx): Reply {
  const [type, ...rest] = ctx.params as [CardType, ...string[]]
  const asked = withs(ctx, ['is_pinned'])
  const note = noteAt(ctx.world, type, rest.length === 2 ? rest[0] : undefined, rest.at(-1))
  return note ? ok(noteView(ctx, note, asked.has('is_pinned'))) : NO_CONTENT
}

const BAD_REQUEST_BODY = 'Invalid result because of invalid request body'

function userFaults(ctx: Ctx, errors: FieldError[], item: Record<string, unknown>, keys: string[]): void {
  for (const key of keys) {
    const id = item[key]
    if (id !== undefined && id !== 0 && !ctx.world.users.has(id as number)) fail(errors, 'NotSupportedChoice', key)
  }
}

function swallow(ctx: Ctx, item: Record<string, unknown>, known: readonly string[], prefix: string): void {
  for (const key of Object.keys(item)) if (!known.includes(key)) ctx.ignore(`${prefix}${key}`)
}

/** The faults of a note as written; `entityId` is what the path or the note says of its card. */
function noteFaults(ctx: Ctx, item: Record<string, unknown>, entityId: unknown): FieldError[] {
  const errors: FieldError[] = []
  if (entityId === undefined) fail(errors, 'FieldMissing', 'entity_id')
  else if (!isInt(entityId)) mistyped(errors, 'entity_id', 'int')
  const type = String(item.note_type)
  if (item.note_type === undefined) fail(errors, 'FieldMissing', 'note_type')
  else if (!Object.hasOwn(NOTE_PARAMS, type)) fail(errors, 'NotSupportedChoice', 'note_type')
  else if (isObject(item.params)) paramFaults(errors, type, item.params)
  userFaults(ctx, errors, item, ['created_by', 'responsible_user_id'])
  return errors
}

export function createNotes(ctx: Ctx): Reply {
  const { world, now } = ctx
  const [type, entity] = ctx.params as [CardType, string?]
  const items = batch(ctx)
  if (!items) return badBody(ctx)
  if (items.some((item) => !isObject(item.params))) return problem(400, BAD_REQUEST_BODY)
  const faults: ItemErrors[] = []
  const lost: Record<string, unknown> = {}

  for (const [index, item] of items.entries()) {
    swallow(ctx, item, NOTE_KEYS, `${index}.`)
    const entityId = entity === undefined ? item.entity_id : Number(entity)
    const errors = noteFaults(ctx, item, entityId)
    if (errors.length > 0) faults.push({ request_id: requestId(item, index), errors })
    else if (!there(world, type, entityId as number)) {
      const source = {
        last_modified: now,
        element_id: entityId,
        element_type: ELEMENT_TYPES[type],
        note_type: NOTE_NUMBERS[String(item.note_type)],
        text: (item.params as Record<string, unknown>).text,
      }
      lost[index] = { code: 226, message: 'Error 226.', source }
    }
  }
  if (faults.length > 0) return refused(faults)

  // Those for a card that is there are written, whatever is said of the others.
  const created = items.flatMap((item, index) => {
    if (Object.hasOwn(lost, index)) return []
    const entityId = entity === undefined ? (item.entity_id as number) : Number(entity)
    const note = addNote(world, now, {
      entity_type: type,
      entity_id: entityId,
      note_type: String(item.note_type),
      params: kept(item.params as Record<string, unknown>),
      // Without `created_by` the author is the robot.
      created_by: (item.created_by as number) ?? 0,
      responsible_user_id: item.responsible_user_id as number | undefined,
      created_at: item.created_at as number | undefined,
      updated_at: item.updated_at as number | undefined,
    })
    return [
      {
        id: note.id,
        entity_id: entityId,
        request_id: requestId(item, index),
        _links: link(ctx, `${type}/${entityId}/notes/${note.id}`),
      },
    ]
  })
  if (Object.keys(lost).length > 0) {
    // amo is PHP: places from nought on are a list, others an object by their places.
    const isList = Object.keys(lost).every((place, index) => Number(place) === index)
    return problem(400, 'Invalid request', { errors: isList ? Object.values(lost) : lost })
  }
  const path = entity === undefined ? `${type}/notes` : `${type}/${entity}/notes`
  return { status: 200, list: 'notes', json: { _links: link(ctx, path), _embedded: { notes: created } } }
}

type NewNote = Pick<Note, 'entity_type' | 'entity_id' | 'note_type' | 'params' | 'created_by'> &
  Partial<Pick<Note, 'responsible_user_id' | 'created_at' | 'updated_at' | 'updated_by'>>

/** A note and the event amo makes of it. */
function addNote(world: World, now: number, told: NewNote): Note {
  const note: Note = {
    ...told,
    id: nextId(world, world.notes),
    updated_by: told.updated_by ?? told.created_by,
    created_at: told.created_at ?? now,
    updated_at: told.updated_at ?? now,
    responsible_user_id: told.responsible_user_id ?? world.account.current_user_id,
    group_id: 0,
    account_id: world.account.id,
  }
  world.notes.set(note.id, note)
  // A note with a file ties the file to the card.
  if (note.note_type === 'attachment')
    tieFile(world.drive, note.entity_type, note.entity_id, String(note.params.file_uuid))
  const event = NOTE_EVENTS[note.note_type] ?? `${note.note_type}_note_added`
  /* The event of a note written with an old time of its own carries that time. */
  emit(world, event, { type: note.entity_type, id: note.entity_id }, note.created_at, {
    after: [{ note: { id: note.id } }],
    by: note.created_by,
  })
  return note
}

export function updateNotes(ctx: Ctx): Reply {
  const { world, now } = ctx
  const [type, ...rest] = ctx.params as [CardType, ...string[]]
  /* What stands in the path: `notes/{id}` or `{card}/notes/{id}` for one, `notes` or `{card}/notes` for several. */
  const oneId = ctx.path.endsWith('/notes') ? undefined : Number(rest.at(-1))
  const card = rest.length === (oneId === undefined ? 1 : 2) ? rest[0] : undefined
  const single = oneId !== undefined
  const items = single ? (isObject(ctx.body) ? [ctx.body] : undefined) : batch(ctx)
  if (!items) return badBody(ctx)

  const faults: ItemErrors[] = []
  for (const [index, item] of items.entries()) {
    swallow(ctx, item, NOTE_KEYS, single ? '' : `${index}.`)
    const errors = noteFaults(ctx, item, card === undefined ? item.entity_id : Number(card))
    if (!single && item.id === undefined) fail(errors, 'FieldMissing', 'id')
    if (errors.length > 0) faults.push({ request_id: requestId(item, index), errors })
  }
  if (faults.length > 0) return refused(faults)
  if (items.some((item) => !isObject(item.params))) return problem(400, BAD_REQUEST_BODY)

  /* amo looks for the note alone: not at the card of the path, and it echoes whatever card it is told. */
  const found = items.map((item) => noteAt(world, type, undefined, oneId ?? item.id))
  if (single && !found[0]) return problem(400, numbered(225))

  const answers = new Map<number, Record<string, unknown>>()
  const missing: Record<string, string> = {}
  for (const [index, item] of items.entries()) {
    const note = found[index]
    if (!note) {
      missing[String(item.id)] = 'Note not found'
      continue
    }
    note.note_type = String(item.note_type)
    note.params = kept(item.params as Record<string, unknown>)
    note.responsible_user_id = (item.responsible_user_id as number) ?? note.responsible_user_id
    note.updated_at = (item.updated_at as number) ?? now
    note.updated_by = world.account.current_user_id
    const entityId = card === undefined ? (item.entity_id as number) : Number(card)
    answers.set(note.id, {
      id: note.id,
      entity_id: entityId,
      updated_at: note.updated_at,
      _links: link(ctx, `${type}/${entityId}/notes/${note.id}`),
    })
  }
  // The others are written all the same.
  if (Object.keys(missing).length > 0) return problem(400, 'Invalid request body', { errors: missing })
  if (single) return ok([...answers.values()][0])
  const updated = [...answers.values()]
  return { status: 200, list: 'notes', json: { _links: link(ctx, `${type}/notes`), _embedded: { notes: updated } } }
}

/** Only an ordinary note can be pinned: to amo there is no other. */
function pinned(ctx: Ctx, to: boolean): Reply {
  const [type, id] = ctx.params as [CardType, string]
  const note = noteAt(ctx.world, type, undefined, id)
  if (note?.note_type !== 'common') return problem(404, 'Requested entity not found')
  note.is_pinned = to
  return NO_CONTENT
}

export const pinNote = (ctx: Ctx): Reply => pinned(ctx, true)
export const unpinNote = (ctx: Ctx): Reply => pinned(ctx, false)

/* TASKS */

const TASK_KEYS = [
  'responsible_user_id',
  'entity_id',
  'entity_type',
  'is_completed',
  'task_type_id',
  'text',
  'duration',
  'complete_till',
  'result',
  'created_by',
  'updated_by',
  'created_at',
  'updated_at',
]

const TASK_ENTITIES = new Set(['leads', 'contacts', 'companies', 'customers'])

const taskView = (ctx: Ctx, task: Task) => ({ ...task, _links: link(ctx, `tasks/${task.id}`) })

/* amo takes the first order it is told and no other. */
function firstOrder(ctx: Ctx): Ctx {
  const later = [...ctx.query.keys()].filter((key) => key.startsWith('order[')).slice(1)
  if (later.length === 0) return ctx
  const query = new URLSearchParams(ctx.query)
  for (const key of later) query.delete(key)
  return { ...ctx, query }
}

export function listTasks(asked: Ctx): Reply {
  const ctx = firstOrder(asked)
  const { world } = ctx
  const types = [...ctx.query.entries()].filter(([key]) => key.startsWith('filter[task_type]'))
  /* One type amo does not know refuses the whole list. */
  if (types.some(([, value]) => !world.account.task_types.some((type) => String(type.id) === value)))
    return problem(400, 'Invalid filter task type')
  const byPerson = ids<Task>((task) => task.responsible_user_id)
  const byKind = strings<Task>((task) => task.entity_type)
  const byIds = (of: (task: Task) => number) => ids(of)
  return list(ctx, {
    key: 'tasks',
    items: [...world.tasks.values()],
    id: (task) => task.id,
    view: (task) => taskView(ctx, task),
    filters: {
      id: byIds((task) => task.id),
      entity_id: ids((task) => task.entity_id),
      /* A list of kinds amo ignores, as a word it does not know. */
      entity_type: (parts) =>
        parts.every((part) => part.keys.length === 0 && TASK_ENTITIES.has(part.value)) ? byKind(parts) : undefined,
      is_completed: (parts: FilterPart[]) => {
        const value = parts.at(-1)!.value
        if (!['0', '1', 'false', 'true'].includes(value)) return undefined
        return (task) => task.is_completed === (value === '1' || value === 'true')
      },
      /* For people it does not know amo gives every task. */
      responsible_user_id: (parts) =>
        parts.some((part) => world.users.has(Number(part.value))) ? byPerson(parts) : undefined,
      task_type: byIds((task) => task.task_type_id),
      created_by: byIds((task) => task.created_by),
      updated_at: strictRange((task) => task.updated_at, true),
      complete_till: (parts) => {
        let from = Number.NEGATIVE_INFINITY
        let to = Number.POSITIVE_INFINITY
        for (const { keys, value } of parts) {
          const [side, more] = keys
          if (more !== undefined || (side !== 'from' && side !== 'to') || !/^\d+$/.test(value)) return undefined
          if (side === 'from') from = Number(value)
          else to = Number(value)
        }
        return (task) => task.complete_till >= from && task.complete_till <= to
      },
    },
    orders: {
      id: (task) => task.id,
      complete_till: (task) => task.complete_till,
      created_at: (task) => task.created_at,
    },
    /* Asked by `updated_at`, either way, they come by it upwards. */
    natural: ctx.query.has('order[updated_at]')
      ? (a: Task, b: Task) => a.updated_at - b.updated_at || a.id - b.id
      : undefined,
  })
}

export function getTask(ctx: Ctx): Reply {
  const task = ctx.world.tasks.get(Number(ctx.params[0]))
  return task ? ok(taskView(ctx, task)) : NO_CONTENT
}

const NOT_NULL = ['complete_till', 'entity_id', 'entity_type']

/** The faults of a task as written; `current` is the one a PATCH changes. */
function taskFaults(ctx: Ctx, item: Record<string, unknown>, current?: Task): FieldError[] {
  const { world } = ctx
  const errors: FieldError[] = []
  const blank = (path: string, value: unknown) => {
    errors.push({ code: 'NotBlank', path, detail: 'This value should not be blank.' })
    if (value === '')
      errors.push({
        code: 'TooShort',
        path,
        detail: 'This value is too short. It should have 1 character or more.',
      })
  }
  if (!current) {
    for (const key of ['text', 'complete_till']) if (item[key] === undefined) fail(errors, 'FieldMissing', key)
  } else for (const key of NOT_NULL) if (item[key] === null) fail(errors, 'NotNullable', key)
  if (item.text === '' || item.text === null) blank('text', item.text)
  else if (item.text !== undefined && typeof item.text !== 'string') mistyped(errors, 'text', 'string')
  else if (typeof item.text === 'string' && tooLong(dropped(item.text), 4000)) overlong(errors, 'text', 4000)
  for (const key of ['complete_till', 'duration', 'entity_id', 'created_at', 'updated_at'])
    if (item[key] !== undefined && item[key] !== null && !isInt(item[key])) mistyped(errors, key, 'int')
  if (isInt(item.duration) && item.duration < 0) fail(errors, 'TooLow', 'duration')
  if (item.is_completed !== undefined && typeof item.is_completed !== 'boolean')
    mistyped(errors, 'is_completed', 'bool')
  if (item.result !== undefined) {
    const text = isObject(item.result) ? item.result.text : undefined
    if (!isObject(item.result)) mistyped(errors, 'result', 'array')
    else if (typeof text !== 'string' || text === '') blank('result.text', text)
    else if (tooLong(dropped(text), 4000)) overlong(errors, 'result.text', 4000)
  }
  if (item.task_type_id !== undefined && !world.account.task_types.some((type) => type.id === item.task_type_id))
    fail(errors, 'NotSupportedChoice', 'task_type_id')
  userFaults(ctx, errors, item, ['responsible_user_id', 'created_by'])
  return errors
}

/* What a task gets for the card a write names, or the refusal. A card is checked when a task is made and never after. */
function taskCard(item: Record<string, unknown>, current?: Task): 'untouched' | 'no_kind' | Partial<Task> {
  const id = item.entity_id as number | undefined
  const type = item.entity_type as EntityType | undefined
  if (id === undefined) return 'untouched'
  if (current) {
    const kind = type ?? current.entity_type
    return kind ? { entity_id: id, entity_type: kind } : 'no_kind'
  }
  if (id === 0) return 'untouched'
  return type ? { entity_id: id, entity_type: type } : 'no_kind'
}

const TASK_EVENTS: { key: keyof Task; type: string; wrap: (value: unknown) => unknown }[] = [
  { key: 'text', type: 'task_text_changed', wrap: (text) => ({ task: { text } }) },
  { key: 'complete_till', type: 'task_deadline_changed', wrap: (timestamp) => ({ task_deadline: { timestamp } }) },
  { key: 'task_type_id', type: 'task_type_changed', wrap: (id) => ({ task_type: { id } }) },
  { key: 'responsible_user_id', type: 'entity_responsible_changed', wrap: (id) => ({ responsible_user: { id } }) },
]

/** The events of a task are of the task itself, not of its card. */
function tellTask(world: World, now: number, task: Task, before: Task | undefined): void {
  const ref = { type: 'tasks', id: task.id } as const
  if (!before) return emit(world, 'task_added', ref, now)
  for (const { key, type, wrap } of TASK_EVENTS) {
    if (before[key] !== task[key])
      emit(world, type, ref, now, { before: [wrap(before[key])], after: [wrap(task[key])] })
  }
  // Every result written anew is told, of a task completed before too; the same words again are not.
  const had = Array.isArray(before.result) ? undefined : before.result.text
  if (!Array.isArray(task.result) && task.result.text !== had) {
    const note = { id: nextId(world, world.notes), text: task.result.text }
    emit(world, 'task_result_added', ref, now, { after: [{ note }] })
  }
  if (task.is_completed && !before.is_completed) emit(world, 'task_completed', ref, now)
}

function writeTask(ctx: Ctx, item: Record<string, unknown>, card: Partial<Task>, current?: Task): Task {
  const { world, now } = ctx
  const before = current && { ...current }
  const task: Task = current ?? {
    id: nextId(world, world.tasks),
    created_by: 0,
    updated_by: 0,
    created_at: now,
    updated_at: now,
    responsible_user_id: world.account.current_user_id,
    group_id: 0,
    entity_id: null,
    entity_type: null,
    duration: 0,
    is_completed: false,
    task_type_id: 1,
    text: '',
    result: [],
    complete_till: now,
    account_id: world.account.id,
  }
  const { entity_id: _, entity_type: __, result: ___, ...values } = item
  for (const key of TASK_KEYS) if (values[key] !== undefined) Object.assign(task, { [key]: values[key] })
  Object.assign(task, card)
  // A task opened again has no result; a result completes it, whatever is said beside.
  if (item.is_completed === false) task.result = []
  if (isObject(item.result)) {
    task.result = { text: dropped(String(item.result.text)) }
    task.is_completed = true
  }
  task.text = dropped(task.text)
  // A creation does not take `updated_at`.
  task.updated_at = current ? ((item.updated_at as number) ?? now) : now
  task.updated_by = (item.updated_by as number) ?? 0
  world.tasks.set(task.id, task)
  tellTask(world, now, task, before)
  return task
}

export function createTasks(ctx: Ctx): Reply {
  const items = batch(ctx)
  if (!items) return badBody(ctx)
  const faults: ItemErrors[] = []
  for (const [index, item] of items.entries()) {
    swallow(ctx, item, [...TASK_KEYS, 'request_id'], `${index}.`)
    const errors = taskFaults(ctx, item)
    if (errors.length > 0) faults.push({ request_id: requestId(item, index), errors })
  }
  if (faults.length > 0) return refused(faults)
  const cards = items.map((item) => taskCard(item))
  if (cards.includes('no_kind')) return problem(400, numbered(235))
  const lost = cards.some((card) => typeof card === 'object' && !there(ctx.world, card.entity_type!, card.entity_id!))
  if (lost) return problem(400, numbered(237))
  const created = items.map((item, index) => {
    const card = cards[index]!
    const { id } = writeTask(ctx, item, typeof card === 'object' ? card : {})
    return { id, request_id: requestId(item, index), _links: link(ctx, `tasks/${id}`) }
  })
  return { status: 200, list: 'tasks', json: { _links: link(ctx, 'tasks'), _embedded: { tasks: created } } }
}

export function updateTasks(ctx: Ctx): Reply {
  const single = ctx.params[0] !== undefined
  const items = single ? (isObject(ctx.body) ? [ctx.body] : undefined) : batch(ctx)
  if (!items) return badBody(ctx)
  const faults: ItemErrors[] = []
  if (!single) {
    for (const [index, item] of items.entries())
      if (item.id === undefined)
        faults.push({
          request_id: requestId(item, index),
          errors: [{ code: 'FieldMissing', path: 'id', detail: 'This field is missing.' }],
        })
    if (faults.length > 0) return refused(faults)
  }
  const tasks = items.map((item) => ctx.world.tasks.get(Number(single ? ctx.params[0] : item.id)))
  for (const [index, item] of items.entries()) {
    swallow(ctx, item, [...TASK_KEYS, 'id', 'request_id'], single ? '' : `${index}.`)
    const errors = taskFaults(ctx, item, tasks[index] ?? ({} as Task))
    if (errors.length > 0) faults.push({ request_id: requestId(item, index), errors })
  }
  if (faults.length > 0) return refused(faults)
  if (tasks.every((task) => !task)) return problem(400, 'Error 282.')
  const cards = items.map((item, index) => taskCard(item, tasks[index]))
  if (tasks.some((task, index) => task && cards[index] === 'no_kind')) return problem(400, 'Error 235.')
  // A result for a task done within this very second changes no row, and amo says so of that one; the others of a
  // batch are written, and the missing ones are not named.
  const same = new Set(
    items.flatMap((item, index) => {
      const task = tasks[index]
      return item.result !== undefined && task?.is_completed && task.updated_at === ctx.now ? [task] : []
    }),
  )

  // Those that are not there are left out of the answer, and nothing is said of them. One task told twice is written
  // once, the later words over the earlier, and answered with the first place.
  const writes = new Map<Task, { item: Record<string, unknown>; card: Partial<Task>; request_id: unknown }>()
  for (const [index, item] of items.entries()) {
    const current = tasks[index]
    if (!current || same.has(current)) continue
    const told = writes.get(current)
    const card = cards[index]!
    writes.set(current, {
      item: { ...told?.item, ...item },
      card: { ...told?.card, ...(typeof card === 'object' && card) },
      request_id: told?.request_id ?? requestId(item, index),
    })
  }
  const answers = [...writes].map(([current, { item, card, request_id }]) => {
    const { id, updated_at } = writeTask(ctx, item, card, current)
    return { id, updated_at, request_id, _links: link(ctx, `tasks/${id}`) }
  })
  if (same.size > 0) {
    const errors = Object.fromEntries([...same].map(({ id }) => [id, 'Task not modified']))
    return problem(400, 'Invalid request', { errors })
  }
  if (single) return ok(answers[0])
  return { status: 200, list: 'tasks', json: { _links: link(ctx, 'tasks'), _embedded: { tasks: answers } } }
}

/* CALLS */

const phonesOf = (card: Card): string[] =>
  (card.custom_fields_values ?? [])
    .filter((field) => field.field_code === 'PHONE')
    .flatMap((field) => field.values.map(({ value }) => String(value)))

const digits = (phone: string) => phone.replaceAll(/\D/g, '')

/** amo looks for the number as written among the stored ones, and among their digits when it is digits itself. */
const hasPhone = (card: Card, phone: string) => {
  const plain = /^\+?\d+$/.test(phone)
  return phonesOf(card).some((stored) => (plain ? digits(stored).includes(digits(phone)) : stored.includes(phone)))
}

/** The card a call goes to: of a company before a contact, the newest of them; its deal when there is one open deal. */
function ownerOfPhone(world: World, phone: string): Ref | undefined {
  for (const type of ['companies', 'contacts'] as const) {
    const card = [...world[type].values()].toReversed().find((one) => !one.is_deleted && hasPhone(one, phone))
    if (!card) continue
    const deals = world.links.flatMap((one) =>
      one.entity_type === 'leads' && one.to_entity_type === type && one.to_entity_id === card.id ? [one.entity_id] : [],
    )
    const open = deals.filter((id) => {
      const lead = world.leads.get(id)
      return lead && !lead.is_deleted && !CLOSED_STATUSES.includes(lead.status_id)
    })
    return open.length === 1 ? { type: 'leads', id: open[0]! } : { type, id: card.id }
  }
  return undefined
}

const CALL_KEYS: Record<string, Rule> = {
  direction: { kind: 'choice', choices: ['inbound', 'outbound'] },
  duration: { kind: 'int' },
  source: WORD,
  phone: { kind: 'scalar', min: 5, max: 64 },
  uniq: { kind: 'scalar', optional: true },
  link: { kind: 'url', optional: true },
  call_result: { kind: 'scalar', optional: true, max: 255 },
  // Unlike a note, this address takes any number.
  call_status: { kind: 'int', optional: true },
  call_responsible: { kind: 'scalar', optional: true, max: 255 },
  responsible_user_id: { kind: 'int', optional: true },
  created_by: { kind: 'int', optional: true },
  updated_by: { kind: 'int', optional: true },
  created_at: { kind: 'int', optional: true },
  updated_at: { kind: 'int', optional: true },
  request_id: { kind: 'scalar', optional: true },
}
const SINGULAR: Record<EntityType, string> = { leads: 'lead', contacts: 'contact', companies: 'company' }

export function createCalls(ctx: Ctx): Reply {
  const { world, now } = ctx
  const items = batch(ctx)
  if (!items) return badBody(ctx)
  const faults: ItemErrors[] = []
  for (const [index, item] of items.entries()) {
    const errors: FieldError[] = []
    for (const [key, rule] of Object.entries(CALL_KEYS)) {
      const value = item[key]
      // A missing result may be said as an empty one.
      if (value === undefined || (key === 'call_result' && value === '')) {
        if (value === undefined && !rule.optional) fail(errors, 'FieldMissing', key)
      } else paramFault(errors, key, value, rule)
    }
    for (const key of Object.keys(item))
      if (!Object.hasOwn(CALL_KEYS, key))
        errors.push({ code: 'FieldNotExpected', path: key, detail: 'This field was not expected.' })
    userFaults(ctx, errors, item, ['responsible_user_id', 'created_by'])
    if (errors.length > 0) faults.push({ request_id: requestId(item, index), errors })
  }
  if (faults.length > 0) return refused(faults)

  const nobody: Record<string, unknown>[] = []
  const calls = items.flatMap((item, index) => {
    const owner = ownerOfPhone(world, String(item.phone))
    if (!owner) {
      const request_id = requestId(item, index)
      nobody.push({ title: 'Entity not found', status: 263, detail: 'Entity not found', request_id })
      return []
    }
    const { direction, request_id: _, created_by, created_at, updated_at, updated_by, ...rest } = item
    const { responsible_user_id, call_responsible: __, ...params } = rest
    const note = addNote(world, now, {
      entity_type: owner.type,
      entity_id: owner.id,
      note_type: direction === 'inbound' ? 'call_in' : 'call_out',
      params,
      created_by: (created_by as number) ?? 0,
      updated_by: updated_by as number | undefined,
      responsible_user_id: responsible_user_id as number | undefined,
      created_at: created_at as number | undefined,
      updated_at: updated_at as number | undefined,
    })
    return [
      {
        id: note.id,
        entity_id: owner.id,
        entity_type: SINGULAR[owner.type],
        account_id: world.account.id,
        request_id: requestId(item, index),
        _embedded: { entity: { id: owner.id, _links: link(ctx, `${owner.type}/${owner.id}`) } },
      },
    ]
  })
  const json = { _total_items: calls.length, errors: nobody, _embedded: { calls } }
  if (calls.length === 0) return { status: 400, json }
  return { status: 200, list: 'calls', json }
}

const ELEMENT_OF: Record<EntityType, number> = { contacts: 1, leads: 2, companies: 3 }

/** The window «a call is coming»: nothing is kept, only the answer tells which card would be shown. */
export function notifyCall(ctx: Ctx): Reply {
  const { world } = ctx
  if (!isObject(ctx.body) || Object.keys(ctx.body).length === 0)
    return { status: 400, json: { response: { error: 'Пустое тело запроса при типе запроса POST' } } }
  const add = Array.isArray(ctx.body.add) ? ctx.body.add.filter(isObject) : []
  if (add.length === 0) return { status: 400, json: { response: { error_code: '400' } } }

  const badType = add.filter((one) => one.type !== 'phone_call')
  const badPhone = add.filter((one) => typeof one.phone_number !== 'string' || one.phone_number === '')
  if (badType.length > 0 || badPhone.length > 0) {
    // A wrong type is told four times over, under the names of the other faults too.
    const errors = {
      ...(badType.length > 0 && {
        incorrect_type: badType,
        incorrect_data: badType,
        incorrect_entity_id: badType,
        incorrect_entity_type: badType,
      }),
      ...(badPhone.length > 0 && { incorrect_phone_number: badPhone }),
    }
    const detail = 'Some parameters incorrect. All errors are saved in "errors" key.'
    return { status: 400, json: { errors, status: 400, detail, title: 'Incorrect parameters', type: '' } }
  }
  const items = add.map((one) => {
    const phone = String(one.phone_number)
    const owner = ownerOfPhone(world, phone)
    return {
      element_type: owner ? ELEMENT_OF[owner.type] : null,
      element_id: owner?.id ?? null,
      uid: `00000000-0000-4000-8000-${String(world.lastId).padStart(12, '0')}`,
      phone_number: phone,
    }
  })
  return { status: 202, json: { _links: { self: { href: '/api/v2/events' } }, _embedded: { items } } }
}

/* EVENTS */

/** The types of events amo knows; `custom_field_{id}_value_changed` is one for every field of the account. */
const EVENT_TYPES = new Set([
  ...['lead', 'contact', 'company', 'customer'].flatMap((one) => [
    `${one}_added`,
    `${one}_deleted`,
    `${one}_linked`,
    `${one}_unlinked`,
  ]),
  ...['lead', 'contact', 'company'].map((one) => `${one}_restored`),
  'lead_status_changed',
  'customer_status_changed',
  ...['added', 'deleted', 'completed', 'type_changed', 'text_changed', 'deadline_changed', 'result_added'].map(
    (one) => `task_${one}`,
  ),
  ...['call', 'mail', 'chat_message', 'sms'].flatMap((one) => [`incoming_${one}`, `outgoing_${one}`]),
  'entity_direct_message',
  ...['tag_added', 'tag_deleted', 'linked', 'unlinked', 'responsible_changed', 'merged'].map((one) => `entity_${one}`),
  'sale_field_changed',
  'name_field_changed',
  'ltv_field_changed',
  'custom_field_value_changed',
  ...['common', 'attachment', 'targeting_in', 'targeting_out', 'geo', 'service', 'site_visit'].map(
    (one) => `${one}_note_added`,
  ),
  'common_note_deleted',
  'message_to_cashier_note_added',
  'key_action_completed',
  'link_followed',
  'dropbox_attachment',
  'ai_result',
])

const FIELD_TYPE = /^custom_field_(?<id>\d+)_value_changed$/

const ENTITY_WORDS: Record<string, string> = {
  lead: 'lead',
  leads: 'lead',
  contact: 'contact',
  contacts: 'contact',
  company: 'company',
  companies: 'company',
  customer: 'customer',
  task: 'task',
  talk: 'talk',
}

/** Of `catalog_{id}`, the word an element is asked for by: which list. */
const listOf = (word: string): number => (word.startsWith('catalog_') ? Number(word.slice('catalog_'.length)) : NaN)

/** The types whose values the filter by exact value compares. */
const VALUED = new Set([
  'sale_field_changed',
  'name_field_changed',
  'ltv_field_changed',
  'custom_field_value_changed',
  'nps_rate_added',
])

/** What amo says of a refused filter of events: its name, and more or less of why. */
interface Refused {
  key: string
  value?: unknown
  param?: string
  limit?: number
  detail?: string
}
const refusedFilter = (sentence: string) => (errors: Refused) => problem(400, sentence, { errors })
const conflict = refusedFilter('Given filter conflict with other parameters.')
const required = refusedFilter('Required param missed. You must specify filter.')
const tooMany = refusedFilter('More params given than allowed.')
const invalid = refusedFilter('Invalid params passed to filter.')

/** Every value of a filter, a list in brackets and a string with commas alike. */
const valuesOf = (query: URLSearchParams, name: string) =>
  [...query].filter(([key]) => key === name || key.startsWith(`${name}[`)).flatMap(([, value]) => value.split(','))

/* What amo refuses among the filters of events; it names everything it can check. */
function eventRefusal(ctx: Ctx): Reply | undefined {
  const { world, query } = ctx
  const has = (name: string) => [...query.keys()].some((key) => key === name || key.startsWith(`${name}[`))
  const types = valuesOf(query, 'filter[type]')
  const entities = valuesOf(query, 'filter[entity]')
  const known = (type: string) => EVENT_TYPES.has(type) || FIELD_TYPE.test(type)
  const unknownType = types.find((type) => !known(type))
  if (has('filter[type]') && unknownType !== undefined) return invalid({ key: 'type', value: unknownType })
  if (types.length > 1 && types.some((type) => FIELD_TYPE.test(type))) {
    const detail = 'If you use custom_field_value_changed with field id, no other types can be passed.'
    return conflict({ key: 'type', value: types.join(), detail })
  }
  const entity = entities.find((one) => !Object.hasOwn(ENTITY_WORDS, one) && !world.catalogs.has(listOf(one)))
  if (entity !== undefined) return invalid({ key: 'entity', value: entity })
  if (has('filter[entity_id]')) {
    if (entities.length === 0) return required({ key: 'entity', value: null })
    if (entities.length > 1) {
      const detail = 'For entity_id filter you must specify only one entity_type.'
      return tooMany({ key: 'entity_type', limit: 1, detail })
    }
    if (valuesOf(query, 'filter[entity_id]').length > 10) return tooMany({ key: 'entity_id', limit: 10 })
  }
  const people = valuesOf(query, 'filter[created_by]')
  if (people.length > 10) return tooMany({ key: 'created_by', limit: 10 })
  const stranger = people.find((id) => id !== '0' && !world.users.has(Number(id)))
  if (stranger !== undefined)
    return invalid({ key: 'created_by', value: Number(stranger), detail: 'Invalid user_id given.' })
  // PHP prints the array where the number should be.
  if (has('filter[created_at][to]') && !has('filter[created_at][from]'))
    return invalid({ key: 'created_at', value: 'Array' })
  for (const side of ['value_before', 'value_after']) {
    const found = [...query.keys()].filter((key) => key.startsWith(`filter[${side}]`))
    if (found.length === 0) continue
    const kind = /^filter\[[a-z_]+\]\[(?<kind>[a-z_]+)\]/.exec(found[0]!)?.groups?.kind
    if (kind === 'responsible_user_id') {
      // A list in brackets breaks amo.
      if (found.some((key) => key.endsWith('[]'))) return problem(500, 'An unknown error occurred.')
    } else if (kind === 'leads_statuses') {
      for (const key of found.filter((one) => one.endsWith('[status_id]'))) {
        const pipeline_id = query.get(key.replace('[status_id]', '[pipeline_id]'))
        const status_id = query.get(key)
        if (!statusOf(world, Number(pipeline_id), Number(status_id)))
          return invalid({ key: side, param: 'status_id', value: { pipeline_id, status_id } })
      }
    } else if (kind === 'custom_field_values') {
      if (!types.every((type) => FIELD_TYPE.test(type)) || types.length === 0)
        return required({ key: 'type', detail: 'You must specify custom field id in type filter.' })
    } else if (kind === 'value') {
      if (types.length === 0) return required({ key: 'type' })
      const other = types.find((type) => !VALUED.has(type) && !FIELD_TYPE.test(type))
      if (other !== undefined) {
        const detail = `Only custom_field_value_changed, nps_rate_added, sale_field_changed, name_field_changed, ltv_field_changed types can be passed with given filter.`
        return conflict({ key: side, param: 'type', value: other, detail })
      }
    } else if (kind === 'customers_statuses') return invalid({ key: side })
    else return problem(400, 'Filter can not be empty.', { errors: { key: side } })
  }
  return undefined
}

/** What a change holds under `key`, such as the stage under `lead_status`. */
function inner(change: unknown, key: string, name: string): unknown {
  const found = isObject(change) ? change[key] : undefined
  return isObject(found) ? found[name] : undefined
}

/* Where each kind of change keeps the value the filter by exact value compares. */
const EXACT: readonly [string, string][] = [
  ['sale_field_value', 'sale'],
  ['name_field_value', 'name'],
  ['custom_field_value', 'text'],
  ['nps', 'rate'],
  ['ltv_field_value', 'ltv'],
]

/** Does one side of an event hold what a filter by it asks for? */
function holds(items: unknown[], parts: FilterPart[]): boolean {
  const [kind] = parts[0]!.keys
  if (kind === 'value') {
    const wanted = parts[0]!.value
    return items.some((item) =>
      EXACT.some(([key, name]) => {
        const own = inner(item, key, name)
        // Whatever the case of letters.
        return (typeof own === 'string' || typeof own === 'number') && `${own}`.toLowerCase() === wanted.toLowerCase()
      }),
    )
  }
  if (kind === 'leads_statuses') {
    const stages = new Map<string, Record<string, number>>()
    for (const { keys, value } of parts) {
      const [, place = '', key = ''] = keys
      stages.set(place, { ...stages.get(place), [key]: Number(value) })
    }
    return items.some((item) =>
      [...stages.values()].some(
        (stage) =>
          inner(item, 'lead_status', 'id') === stage.status_id &&
          inner(item, 'lead_status', 'pipeline_id') === stage.pipeline_id,
      ),
    )
  }
  const wanted = new Set(parts[0]!.value.split(',').map(Number))
  const own = kind === 'responsible_user_id' ? 'responsible_user' : 'custom_field_value'
  const key = kind === 'responsible_user_id' ? 'id' : 'enum_id'
  return items.some((item) => wanted.has(Number(inner(item, own, key))))
}

/* Of a second with more events than a page, amo gives one by the range of that second alone: every wider range has left
   it out. */
function aloneIn(events: readonly AmoEvent[]): Set<string> {
  const seconds = new Map<number, AmoEvent[]>()
  for (const event of events) {
    const second = seconds.get(event.created_at)
    if (second) second.push(event)
    else seconds.set(event.created_at, [event])
  }
  const alone = new Set<string>()
  for (const second of seconds.values()) {
    if (second.length <= 250) continue
    const rank = (event: AmoEvent) => moment(0, `alone ${event.id}`)
    alone.add(second.reduce((low, event) => (rank(event) < rank(low) ? event : low)).id)
  }
  return alone
}

const eventFilters = (ctx: Ctx): Record<string, Filter<AmoEvent>> => {
  const byEntity = strings<AmoEvent>((event) =>
    event.entity_type === 'catalog_element' ? `catalog_${event.catalog_id}` : event.entity_type,
  )
  return {
    /* By a list in brackets amo does not filter at all. */
    id: (parts) => {
      if (parts.some((part) => part.keys.length > 0)) return undefined
      const wanted = new Set(parts.flatMap((part) => part.value.split(',')))
      return (event) => wanted.has(event.id)
    },
    type: (parts) => {
      const wanted = new Set(parts.flatMap((part) => part.value.split(',')))
      return (event) =>
        wanted.has(event.type) || (wanted.has('custom_field_value_changed') && FIELD_TYPE.test(event.type))
    },
    entity: (parts) => {
      const words = parts.flatMap((part) =>
        part.value.split(',').map((value) => ({ ...part, value: ENTITY_WORDS[value] ?? value })),
      )
      const byWord = byEntity(words)
      // A message of a chat is found by its contact too, though the event names the deal. Not seen by ourselves.
      const ofContacts = words.some((word) => word.value === 'contact')
      return byWord && ((event) => byWord(event) || (ofContacts && event.linked_talk_contact_id !== undefined))
    },
    /* A nought is no filter. */
    entity_id: (parts) => {
      if (parts.some((part) => part.value === '0')) return undefined
      const byCard = ids<AmoEvent>((event) => event.entity_id)(parts)
      const byTalk = ids<AmoEvent>((event) => event.linked_talk_contact_id)(parts)
      return byCard && ((event) => byCard(event) || (byTalk?.(event) ?? false))
    },
    created_by: ids((event) => event.created_by),
    created_at: (parts) => {
      let from = Number.NEGATIVE_INFINITY
      let to = Number.POSITIVE_INFINITY
      for (const { keys, value } of parts) {
        if (!/^-?\d+(?:,\d+)?$/.test(value)) return undefined
        const [first, second] = value.split(',').map(Number)
        if (keys[0] === 'to') to = first!
        else from = first!
        if (second !== undefined) to = second
      }
      // amo keeps fractions of a second and compares them; some events sit on the second itself, the others after it.
      const at = ({ created_at, id }: AmoEvent) =>
        Math.round(moment(0, id) * 1000) % 6 === 0 ? created_at : moment(created_at, id)
      const alone = aloneIn(ctx.world.events)
      return (event) =>
        alone.has(event.id) ? from === to && event.created_at === from : at(event) >= from && at(event) <= to
    },
    value_before: (parts) => (ctx.noFilters ? undefined : (event) => holds(event.value_before, parts)),
    value_after: (parts) => (ctx.noFilters ? undefined : (event) => holds(event.value_after, parts)),
  }
}

const WITHS = new Set([
  'contact_name',
  'lead_name',
  'company_name',
  'customer_name',
  'catalog_name',
  'catalog_element_name',
  'note',
])

function eventView(ctx: Ctx, event: AmoEvent, asked: Set<string>) {
  const { world } = ctx
  const { catalog_id } = event
  const type = catalog_id ? `catalogs/${catalog_id}/elements` : `${event.entity_type}s`.replace('companys', 'companies')
  const collection = catalog_id
    ? world.catalogElements
    : type === 'tasks'
      ? undefined
      : (world[type as EntityType] as Map<number, Card>)
  const card = collection?.get(event.entity_id)
  const named = {
    ...(asked.has(`${event.entity_type}_name`) && { name: card?.name ?? '' }),
    /* The list of an element is always told, and is the only place that tells it. */
    ...(catalog_id && { catalog_id }),
    ...(catalog_id && asked.has('catalog_name') && { catalog_name: world.catalogs.get(catalog_id)?.name ?? '' }),
  }
  const flags =
    card && 'is_deleted' in card && (event.entity_type === 'contact' || event.entity_type === 'company')
      ? { is_deleted: card.is_deleted }
      : {}
  /* The text of a note comes only when asked, escaped for those of an ordinary note, a key action and a task result. */
  const escapes = ['common_note_added', 'key_action_completed', 'task_result_added'].includes(event.type)
  const texts = (values: unknown[]) =>
    values.map((value) => {
      if (!isObject(value) || !isObject(value.note)) return value
      const { text: own, ...note } = value.note
      const text = world.notes.get(Number(note.id))?.params.text ?? own
      if (!asked.has('note') || typeof text !== 'string') return { note }
      return { note: { ...note, text: escapes ? escaped(text) : text } }
    })
  const { linked_talk_contact_id, catalog_id: _list, ...told } = event
  return {
    ...told,
    value_after: texts(event.value_after),
    value_before: texts(event.value_before),
    _links: link(ctx, `events/${event.id}`),
    _embedded: {
      entity: {
        id: event.entity_id,
        ...flags,
        ...named,
        ...(linked_talk_contact_id !== undefined && { linked_talk_contact_id }),
        _links: link(ctx, `${type}/${event.entity_id}`),
      },
    },
  }
}

export function listEvents(ctx: Ctx): Reply {
  const asked = new Set(ctx.query.get('with')?.split(',').filter(Boolean))
  const unknown = [...asked].find((value) => !WITHS.has(value))
  if (unknown !== undefined) return invalid({ key: 'with', detail: `Invalid with - ${unknown}` })
  if (!ctx.noFilters) {
    const refusal = eventRefusal(ctx)
    if (refusal) return refusal
  }
  return list(ctx, {
    key: 'events',
    items: ctx.world.events,
    id: (event) => event.id,
    view: (event) => eventView(ctx, event, asked),
    filters: eventFilters(ctx),
    // Newest first, and no other order.
    natural: (a, b) =>
      b.created_at - a.created_at ||
      moment(0, `order ${ctx.ties ?? ''}${a.id}`) - moment(0, `order ${ctx.ties ?? ''}${b.id}`),
    params: ['with'],
  })
}

export function getEvent(ctx: Ctx): Reply {
  const asked = withs(ctx, [...WITHS])
  const event = ctx.world.events.find((one) => one.id === ctx.params[0])
  return event ? ok(eventView(ctx, event, asked)) : NO_CONTENT
}

export function listEventTypes(ctx: Ctx): Reply {
  const fields = ENTITY_TYPES.flatMap((type) => ctx.world.fields[type])
  const keys = [...EVENT_TYPES, ...fields.map((field) => `custom_field_${field.id}_value_changed`)]
  const events_types = keys.map((key, index) => ({ key, type: index + 1, lang: key }))
  return {
    status: 200,
    list: 'events_types',
    json: { _total_items: keys.length, _links: link(ctx, 'events/types'), _embedded: { events_types } },
  }
}
