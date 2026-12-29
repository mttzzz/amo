// Notes, tasks, calls and events.

import { badBody, batch, ONE } from './cards.ts'
import { flag, ids, list, moment, range, strings, type Filter } from './list.ts'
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
  type Ctx,
  type FieldError,
  type ItemErrors,
  type Reply,
} from './reply.ts'
import type { AmoEvent, EntityType, Note, Task } from './types.ts'
import { dropped, tooLong } from './values.ts'
import { emit, ENTITY_TYPES, exists, nextId, type Ref } from './world.ts'

const NOTE_PARAMS: Record<string, string[]> = {
  common: ['text'],
  call_in: ['uniq', 'duration', 'source', 'phone'],
  call_out: ['uniq', 'duration', 'source', 'phone'],
  service_message: ['service', 'text'],
  extended_service_message: ['service', 'text'],
  message_cashier: ['status', 'text'],
  geolocation: ['text', 'address', 'longitude', 'latitude'],
  sms_in: ['text', 'phone'],
  sms_out: ['text', 'phone'],
  attachment: ['file_uuid', 'file_name'],
}

/** The numbers amo knows entity and note types by, seen in its fault about a note. */
const ELEMENT_TYPES: Record<EntityType, number> = { contacts: 1, leads: 2, companies: 3 }
const NOTE_NUMBERS: Record<string, number> = { common: 4, call_in: 10, call_out: 11 }

const NOTE_KEYS = [
  'entity_id',
  'note_type',
  'params',
  'created_by',
  'responsible_user_id',
  'request_id',
  'is_need_to_trigger_digital_pipeline',
]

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

function swallow(ctx: Ctx, item: Record<string, unknown>, known: string[], prefix: string): void {
  for (const key of Object.keys(item)) if (!known.includes(key)) ctx.ignore(`${prefix}${key}`)
}

const escaped = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

/** A note is stored as written; the text of an ordinary one comes back with `&`, `<` and `>` as entities. */
function noteView(ctx: Ctx, note: Note) {
  const { entity_type, params, ...record } = note
  const call = note.note_type === 'call_in' || note.note_type === 'call_out'
  return {
    ...record,
    params: {
      ...(call ? { call_result: null, call_status: null } : {}),
      ...params,
      ...(note.note_type === 'common' && typeof params.text === 'string' ? { text: escaped(params.text) } : {}),
    },
    _links: link(ctx, `${entity_type}/${note.entity_id}/notes/${note.id}`),
  }
}

export function listNotes(ctx: Ctx): Reply {
  const [type, entity] = ctx.params as [EntityType, string?]
  let items = [...ctx.world.notes.values()].filter((note) => note.entity_type === type)
  if (entity !== undefined) items = items.filter((note) => note.entity_id === Number(entity))
  return list(ctx, {
    key: 'notes',
    items,
    id: (note) => note.id,
    view: (note) => noteView(ctx, note),
    filters: {
      id: ids((note) => note.id),
      entity_id: ids((note) => note.entity_id),
      note_type: strings((note) => note.note_type),
      updated_at: range((note) => note.updated_at, true),
    },
    orders: { id: (note) => note.id, updated_at: (note) => note.updated_at },
    params: ['with'],
  })
}

export function getNote(ctx: Ctx): Reply {
  const [type, ...rest] = ctx.params as [EntityType, ...string[]]
  const note = ctx.world.notes.get(Number(rest.at(-1)))
  const own = note && note.entity_type === type && (rest.length === 1 || note.entity_id === Number(rest[0]))
  return own ? ok(noteView(ctx, note)) : NO_CONTENT
}

export function createNotes(ctx: Ctx): Reply {
  const { world, now } = ctx
  const [type, entity] = ctx.params as [EntityType, string?]
  const items = batch(ctx)
  if (!items) return badBody(ctx)
  const faults: ItemErrors[] = []
  const lost: unknown[] = []

  const planned = items.map((item, index) => {
    swallow(ctx, item, NOTE_KEYS, `${index}.`)
    const errors: FieldError[] = []
    const entityId = entity === undefined ? item.entity_id : Number(entity)
    if (entityId === undefined) fail(errors, 'FieldMissing', 'entity_id')
    else if (!isInt(entityId)) mistyped(errors, 'entity_id', 'int')

    const noteType = String(item.note_type)
    const wanted = Object.hasOwn(NOTE_PARAMS, noteType) ? NOTE_PARAMS[noteType] : undefined
    if (item.note_type === undefined) fail(errors, 'FieldMissing', 'note_type')
    else if (!wanted) fail(errors, 'NotSupportedChoice', 'note_type')

    const params = isObject(item.params) ? { ...item.params } : {}
    for (const key of wanted ?? [])
      if (params[key] === undefined || params[key] === '') fail(errors, 'FieldMissing', `params.${key}`)
    if (params.text !== undefined) {
      if (typeof params.text !== 'string') mistyped(errors, 'params.text', 'string')
      else {
        const text = dropped(params.text)
        if (tooLong(text, 20_000)) overlong(errors, 'params.text', 20_000)
        params.text = text
      }
    }
    if (isInt(entityId) && !exists(world, { type, id: entityId })) {
      const source = {
        last_modified: now,
        element_id: entityId,
        element_type: ELEMENT_TYPES[type],
        note_type: NOTE_NUMBERS[noteType],
        text: params.text,
      }
      lost.push({ code: 226, message: 'Error 226.', source })
    }
    for (const key of ['created_by', 'responsible_user_id'] as const) {
      const id = item[key]
      if (id !== undefined && id !== 0 && !world.users.has(id as number)) fail(errors, 'NotSupportedChoice', key)
    }
    if (errors.length > 0) faults.push({ request_id: requestId(item, index), errors })
    return { item, entityId: entityId as number, noteType, params }
  })
  if (faults.length > 0) return refused(faults)
  if (lost.length > 0) return problem(400, 'Invalid request', { errors: lost })

  const created = planned.map(({ item, entityId, noteType, params }, index) => {
    const id = nextId(world, world.notes)
    // Without `created_by` the author is the robot.
    const author = (item.created_by as number) ?? 0
    world.notes.set(id, {
      id,
      entity_type: type,
      entity_id: entityId,
      created_by: author,
      updated_by: author,
      created_at: now,
      updated_at: now,
      responsible_user_id: (item.responsible_user_id as number) ?? world.account.current_user_id,
      group_id: 0,
      note_type: noteType,
      params,
      account_id: world.account.id,
    })
    emit(world, `${noteType}_note_added`, { type, id: entityId }, now, { after: [{ note: { id } }] })
    return {
      id,
      entity_id: entityId,
      request_id: requestId(items[index], index),
      _links: link(ctx, `${type}/${entityId}/notes/${id}`),
    }
  })
  const path = entity === undefined ? `${type}/notes` : `${type}/${entity}/notes`
  return { status: 200, list: 'notes', json: { _links: link(ctx, path), _embedded: { notes: created } } }
}

const taskView = (ctx: Ctx, task: Task) => ({ ...task, _links: link(ctx, `tasks/${task.id}`) })

export function listTasks(ctx: Ctx): Reply {
  return list(ctx, {
    key: 'tasks',
    items: [...ctx.world.tasks.values()],
    id: (task) => task.id,
    view: (task) => taskView(ctx, task),
    filters: {
      id: ids((task) => task.id),
      entity_id: ids((task) => task.entity_id),
      entity_type: strings((task) => task.entity_type),
      is_completed: flag((task) => task.is_completed),
      responsible_user_id: ids((task) => task.responsible_user_id),
      task_type: ids((task) => task.task_type_id),
      updated_at: range((task) => task.updated_at, true),
      // [INFERENCE] borders as those of the other task filters: measured only with ten seconds to spare.
      complete_till: range((task) => task.complete_till, true),
    },
    orders: {
      id: (task) => task.id,
      complete_till: (task) => task.complete_till,
      created_at: (task) => task.created_at,
    },
  })
}

export function getTask(ctx: Ctx): Reply {
  const task = ctx.world.tasks.get(Number(ctx.params[0]))
  return task ? ok(taskView(ctx, task)) : NO_CONTENT
}

/** The faults of a task as written; `current` is the one a PATCH changes. */
function taskFaults(ctx: Ctx, item: Record<string, unknown>, current?: Task): FieldError[] {
  const { world } = ctx
  const errors: FieldError[] = []
  if (!current)
    for (const key of ['text', 'complete_till'])
      if (item[key] === undefined || item[key] === '') fail(errors, 'FieldMissing', key)
  for (const key of ['complete_till', 'duration', 'entity_id', 'created_at', 'updated_at'])
    if (item[key] !== undefined && !isInt(item[key])) mistyped(errors, key, 'int')
  if (item.text !== undefined && typeof item.text !== 'string') mistyped(errors, 'text', 'string')
  else if (typeof item.text === 'string' && tooLong(dropped(item.text), 4000)) overlong(errors, 'text', 4000)
  if (item.is_completed !== undefined && typeof item.is_completed !== 'boolean')
    mistyped(errors, 'is_completed', 'bool')
  if (item.result !== undefined && !(isObject(item.result) && typeof item.result.text === 'string'))
    mistyped(errors, 'result', 'array')
  if (item.task_type_id !== undefined && !world.account.task_types.some((type) => type.id === item.task_type_id))
    fail(errors, 'NotSupportedChoice', 'task_type_id')
  if (item.responsible_user_id !== undefined && !world.users.has(item.responsible_user_id as number))
    fail(errors, 'NotSupportedChoice', 'responsible_user_id')
  if (item.entity_type !== undefined && !ENTITY_TYPES.includes(item.entity_type as EntityType))
    fail(errors, 'NotSupportedChoice', 'entity_type')
  if (item.entity_id !== undefined && item.entity_type === undefined && !current?.entity_type)
    fail(errors, 'FieldMissing', 'entity_type')
  return errors
}

/** The entity a task is written to, if it names one that amo does not have. */
function lostTarget(ctx: Ctx, item: Record<string, unknown>, current?: Task): boolean {
  if (item.entity_id === undefined) return false
  const type = (item.entity_type ?? current?.entity_type) as EntityType
  return !exists(ctx.world, { type, id: item.entity_id as number })
}

function writeTask(ctx: Ctx, item: Record<string, unknown>, current?: Task): Task {
  const { world, now } = ctx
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
  const completes = item.is_completed === true && !task.is_completed
  for (const key of TASK_KEYS) if (item[key] !== undefined) Object.assign(task, { [key]: item[key] })
  task.text = dropped(task.text)
  task.updated_at = (item.updated_at as number) ?? now
  task.updated_by = (item.updated_by as number) ?? 0
  world.tasks.set(task.id, task)
  if (task.entity_id !== null) {
    const ref: Ref = { type: task.entity_type!, id: task.entity_id }
    if (!current) emit(world, 'task_added', ref, now)
    if (completes) emit(world, 'task_completed', ref, now)
  }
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
  if (items.some((item) => lostTarget(ctx, item))) return problem(400, numbered(237))
  const created = items.map((item, index) => {
    const { id } = writeTask(ctx, item)
    return { id, request_id: requestId(item, index), _links: link(ctx, `tasks/${id}`) }
  })
  return { status: 200, list: 'tasks', json: { _links: link(ctx, 'tasks'), _embedded: { tasks: created } } }
}

export function updateTasks(ctx: Ctx): Reply {
  const single = ctx.params[0] !== undefined
  const items = single ? (isObject(ctx.body) ? [ctx.body] : undefined) : batch(ctx)
  if (!items) return badBody(ctx)
  const wanted = items.map((item) => (single ? Number(ctx.params[0]) : item.id))
  const tasks = wanted.map((id) => ctx.world.tasks.get(id as number))
  if (tasks.includes(undefined)) return problem(400, 'Error 282.')

  const faults: ItemErrors[] = []
  for (const [index, item] of items.entries()) {
    swallow(ctx, item, [...TASK_KEYS, 'id', 'request_id'], single ? '' : `${index}.`)
    const errors = taskFaults(ctx, item, tasks[index])
    if (errors.length > 0) faults.push({ request_id: requestId(item, index), errors })
  }
  if (faults.length > 0) return refused(faults)
  if (items.some((item, index) => lostTarget(ctx, item, tasks[index]))) return problem(400, numbered(237))
  const updated = items.map((item, index) => {
    const { id, updated_at } = writeTask(ctx, item, tasks[index])
    return { id, updated_at, request_id: requestId(item, index), _links: link(ctx, `tasks/${id}`) }
  })
  if (single) return ok(updated[0])
  return { status: 200, list: 'tasks', json: { _links: link(ctx, 'tasks'), _embedded: { tasks: updated } } }
}

/** A call is a note on whoever has the phone. */
function ownerOfPhone(ctx: Ctx, phone: unknown): Ref | undefined {
  const digits = String(phone).replaceAll(/\D/g, '')
  if (digits.length < 4) return undefined
  for (const type of ['contacts', 'companies', 'leads'] as const) {
    for (const card of ctx.world[type].values()) {
      const has = card.custom_fields_values?.some(
        (field) =>
          field.field_code === 'PHONE' &&
          field.values.some(({ value }) => String(value).replaceAll(/\D/g, '').endsWith(digits)),
      )
      if (has && !card.is_deleted) return { type, id: card.id }
    }
  }
  return undefined
}

export function createCalls(ctx: Ctx): Reply {
  const { world, now } = ctx
  const items = batch(ctx)
  if (!items) return badBody(ctx)
  const faults: ItemErrors[] = []
  for (const [index, item] of items.entries()) {
    const errors: FieldError[] = []
    for (const key of ['direction', 'duration', 'source', 'phone'])
      if (item[key] === undefined) fail(errors, 'FieldMissing', key)
    if (item.direction !== undefined && item.direction !== 'inbound' && item.direction !== 'outbound')
      fail(errors, 'NotSupportedChoice', 'direction')
    if (errors.length > 0) faults.push({ request_id: requestId(item, index), errors })
  }
  if (faults.length > 0) return refused(faults)

  const unknown: { status: number; detail: string; request_id: string }[] = []
  const calls = items.flatMap((item, index) => {
    const owner = ownerOfPhone(ctx, item.phone)
    if (!owner) {
      unknown.push({ status: 263, detail: 'Entity not found', request_id: requestId(item, index) })
      return []
    }
    const id = nextId(world, world.notes)
    const { direction, request_id: _, created_by, created_at, ...params } = item
    const author = (created_by as number) ?? 0
    const time = (created_at as number) ?? now
    world.notes.set(id, {
      id,
      entity_type: owner.type,
      entity_id: owner.id,
      created_by: author,
      updated_by: author,
      created_at: time,
      updated_at: time,
      responsible_user_id: world.account.current_user_id,
      group_id: 0,
      note_type: direction === 'inbound' ? 'call_in' : 'call_out',
      params,
      account_id: world.account.id,
    })
    return [
      {
        id,
        entity_id: owner.id,
        entity_type: ONE[owner.type].toLowerCase(),
        account_id: world.account.id,
        request_id: requestId(item, index),
        _embedded: { entity: { id: owner.id, _links: link(ctx, `${owner.type}/${owner.id}`) } },
      },
    ]
  })
  if (calls.length === 0) return problem(400, 'Entity not found', { errors: unknown })
  return { status: 200, list: 'calls', json: { _total_items: calls.length, errors: unknown, _embedded: { calls } } }
}

export function listEvents(ctx: Ctx): Reply {
  const at = (event: AmoEvent) => moment(event.created_at, event.id)
  const entity: Filter<AmoEvent> = strings((event) => event.entity_type)
  return list(ctx, {
    key: 'events',
    items: ctx.world.events,
    id: (event) => event.id,
    view: (event) => ({
      ...event,
      _links: link(ctx, `events/${event.id}`),
      _embedded: { entity: { id: event.entity_id, _links: link(ctx, `${event.entity_type}s/${event.entity_id}`) } },
    }),
    filters: {
      id: strings((event) => event.id),
      type: strings((event) => event.type),
      entity,
      entity_id: ids((event) => event.entity_id),
      created_by: ids((event) => event.created_by),
      created_at: range(at),
    },
    // Newest first, and no other order.
    natural: (a, b) => b.created_at - a.created_at || moment(0, `order ${a.id}`) - moment(0, `order ${b.id}`),
    params: ['with'],
    max: 100,
  })
}
