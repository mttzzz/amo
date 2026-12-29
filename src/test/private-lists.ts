// The lists of the old API and the calendar of tasks of amo's page.
//
// The old lists answer 500 rows at most, by `updated_at` then id, from `If-Modified-Since` on; deleted cards and deals
// among the incoming requests are not in them, and nothing to tell is 204. The calendar tells one day, 1000 tasks of it.

import { TYPE_NUMBERS } from './private-account.ts'
import { written } from './private-merge.ts'
import { answer, at, listOf } from './private-reply.ts'
import { isObject, type Ctx, type Reply } from './reply.ts'
import type { CardType, Task, World } from './types.ts'
import { isIncoming, linksOf, statusOf } from './world.ts'

const ELEMENTS: Record<CardType, number> = { contacts: 1, leads: 2, companies: 3, customers: 12 }
const NOTE_NUMBERS: Record<string, number> = { common: 4, attachment: 5, call_in: 10, call_out: 11, sms_in: 102 }
const SINGULAR = { lead: 'leads', contact: 'contacts', company: 'companies', task: 'tasks' } as const

/* amo is PHP: a list or object with nothing in it is `{}` here. */
const orEmpty = <T>(list: T[]): T[] | object => (list.length > 0 ? list : {})

interface Row {
  id: number
  updated_at: number
  [field: string]: unknown
}

function cardRow(ctx: Ctx, type: 'leads' | 'contacts' | 'companies', id: number): Row | undefined {
  const { world } = ctx
  const card = world[type].get(id)
  if (!card || card.is_deleted) return undefined
  const ties = linksOf(world, { type, id })
  const tied = (other: 'contacts' | 'leads' | 'companies') =>
    ties.filter((tie) => tie.type === other && world[other].get(tie.id)?.is_deleted === false).map((tie) => tie.id)
  const [company] = type === 'companies' ? [] : tied('companies')
  const common = {
    id,
    name: card.name,
    responsible_user_id: card.responsible_user_id,
    created_by: card.created_by,
    created_at: card.created_at,
    updated_at: card.updated_at,
    updated_by: card.updated_by,
    account_id: card.account_id,
    group_id: card.group_id,
    company: company === undefined ? {} : { id: company, name: world.companies.get(company)!.name },
    closest_task_at: 0,
    tags: orEmpty(card._embedded.tags.map((tag) => ({ id: tag.id, name: tag.name }))),
    custom_fields: orEmpty(
      (card.custom_fields_values ?? []).map((field) => ({
        id: field.field_id,
        name: field.field_name,
        ...(field.field_code !== null && { code: field.field_code }),
        type_id: TYPE_NUMBERS[field.field_type] ?? 1,
        values: field.values.map(({ value, enum_id }) => ({
          value,
          ...(enum_id !== undefined && { enum: enum_id }),
        })),
      })),
    ),
  }
  if (type === 'leads') {
    const lead = world.leads.get(id)!
    if (isIncoming(world, lead)) return undefined
    const contacts = tied('contacts')
    return {
      ...common,
      pipeline_id: lead.pipeline_id,
      status_id: lead.status_id,
      sale: lead.price,
      is_deleted: false,
      closed_at: lead.closed_at ?? 0,
      loss_reason_id: lead.loss_reason_id ?? 0,
      main_contact: contacts.length > 0 ? { id: contacts[0] } : {},
      contacts: contacts.length > 0 ? { id: contacts } : {},
    }
  }
  const leads = tied('leads')
  const person = card as { first_name?: string; last_name?: string; is_unsorted?: boolean }
  if (type === 'companies') {
    const { company: _, ...firm } = common
    const contacts = tied('contacts')
    return {
      ...firm,
      leads: leads.length > 0 ? { id: leads } : {},
      contacts: contacts.length > 0 ? { id: contacts } : {},
      is_unsorted: false,
    }
  }
  return {
    ...common,
    first_name: person.first_name ?? '',
    last_name: person.last_name ?? '',
    leads: leads.length > 0 ? { id: leads } : {},
    is_unsorted: person.is_unsorted === true,
  }
}

function taskRow(world: World, task: Task): Row {
  const { entity_id, entity_type, task_type_id, complete_till, result, text } = task
  return {
    id: task.id,
    responsible_user_id: task.responsible_user_id,
    created_by: task.created_by,
    created_at: task.created_at,
    updated_at: task.updated_at,
    updated_by: task.updated_by,
    account_id: task.account_id,
    group_id: task.group_id,
    duration: task.duration,
    element_type: entity_type ? ELEMENTS[entity_type] : 0,
    element_id: entity_id ?? 0,
    is_completed: task.is_completed,
    task_type: task_type_id,
    complete_till_at: complete_till,
    text,
    author_name: world.users.get(task.created_by)?.name ?? '',
    result: Array.isArray(result) ? {} : result,
  }
}

function rowsOf(ctx: Ctx, what: string, type: string | null): Row[] | null {
  const { world } = ctx
  if (what === 'leads' || what === 'contacts' || what === 'companies') {
    return [...world[what].keys()].flatMap((id) => cardRow(ctx, what, id) ?? [])
  }
  if (what === 'tasks') {
    const of = type === null ? undefined : SINGULAR[type as keyof typeof SINGULAR]
    return [...world.tasks.values()]
      .filter((task) => of === undefined || task.entity_type === of)
      .map((task) => taskRow(world, task))
  }
  const of = type === null ? undefined : SINGULAR[type as keyof typeof SINGULAR]
  if (of === undefined) return null
  return [...world.notes.values()]
    .filter((note) => note.entity_type === of)
    .map((note) => {
      const { text, ...params } = note.params
      return {
        id: note.id,
        responsible_user_id: note.responsible_user_id,
        created_by: note.created_by,
        created_at: note.created_at,
        updated_at: note.updated_at,
        updated_by: note.updated_by,
        account_id: note.account_id,
        group_id: note.group_id,
        is_editable: note.note_type === 'common',
        element_id: note.entity_id,
        element_type: ELEMENTS[note.entity_type],
        attachment: null,
        note_type: NOTE_NUMBERS[note.note_type] ?? 25,
        ...(text !== undefined && { text }),
        ...(Object.keys(params).length > 0 && { params }),
      }
    })
}

const numbers = (query: URLSearchParams, key: string): number[] => query.getAll(key).map(Number)

function matches(world: World, row: Row, query: URLSearchParams): boolean {
  const only = numbers(query, 'id[]')
  const statuses = numbers(query, 'status[]')
  const elements = numbers(query, 'element_id[]')
  const responsible = numbers(query, 'responsible_user_id[]')
  const completed = query.get('filter[status][]')
  const words = query.get('query')?.toLowerCase()
  const phones = () => (world.contacts.get(row.id)?.custom_fields_values ?? []).flatMap((field) => field.values)
  return (
    (only.length === 0 || only.includes(row.id)) &&
    (statuses.length === 0 || statuses.includes(Number(row.status_id))) &&
    (elements.length === 0 || elements.includes(Number(row.element_id))) &&
    (responsible.length === 0 || responsible.includes(Number(row.responsible_user_id))) &&
    (completed === null || row.is_completed === (completed === '1')) &&
    (words === undefined ||
      String(row.name).toLowerCase().includes(words) ||
      phones().some(({ value }) => String(value).toLowerCase().includes(words)))
  )
}

export function oldList(ctx: Ctx): Reply {
  const { world, query, path, modifiedSince } = ctx
  const what = path.slice('/api/v2/'.length)
  const rows = rowsOf(ctx, what, query.get('type'))
  if (!rows) return { status: 400, type: 'application/json', json: { title: 'Error', detail: 'type is required' } }
  const limit = Math.min(Number(query.get('limit_rows') ?? 500) || 500, 500)
  const offset = Number(query.get('limit_offset') ?? 0)
  /* Cards from this second on, tasks and notes from the next one; contacts and companies by ids pass it over. */
  const isDeaf = (what === 'contacts' || what === 'companies') && query.has('id[]')
  const first = what === 'tasks' || what === 'notes' ? 1 : 0
  const isNewer = (row: Row) => modifiedSince === undefined || isDeaf || row.updated_at >= modifiedSince + first
  const items = rows
    .filter((row) => matches(world, row, query) && isNewer(row))
    .toSorted((a, b) => a.updated_at - b.updated_at || a.id - b.id)
    .slice(offset, offset + limit)
  if (items.length === 0) return { status: 204 }
  const self = { href: `${path}?${query.toString()}`, method: 'get' }
  return answer({ _links: { self }, _embedded: { items } })
}

/* The page writes these names as HTML, but for `&`. */
const escaped = (text: string): string => text.replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

const texts = (value: unknown): string[] => listOf(value).map(String)

function linkedOf(world: World, task: Task): object | never[] {
  const { entity_type: type, entity_id: id } = task
  if (!type || id === null) return []
  const card = type === 'customers' ? world.customers.get(id) : world[type].get(id)
  return card ? { id, name: escaped(card.name), element_type: ELEMENTS[type] } : []
}

/** The tasks of the day the request begins with; more days come as the first one. */
export function calendarDay(ctx: Ctx): Reply {
  const { world, body } = ctx
  const from = at(body, 'filter_date_from')
  const day = typeof from === 'string' ? from.split('-').toReversed().join('.') : ''
  const filter = at(body, 'useFilter') === 'y' ? at(body, 'filter') : undefined
  const state = texts(at(filter, 'status'))
  const users = texts(at(filter, 'main_user')).map(Number)
  const kinds = texts(at(filter, 'task_type')).map(Number)
  const pipes = at(filter, 'pipe')
  const stages = Object.entries(isObject(pipes) ? pipes : {}).flatMap(([pipeline, ids]) =>
    texts(ids).map((id) => ({ pipeline: Number(pipeline), status: Number(id) })),
  )
  const standsIn = (task: Task) => {
    const lead = task.entity_type === 'leads' && task.entity_id !== null ? world.leads.get(task.entity_id) : undefined
    return (
      lead !== undefined &&
      stages.some(({ pipeline, status }) => {
        return statusOf(world, pipeline, status) && lead.pipeline_id === pipeline && lead.status_id === status
      })
    )
  }
  const found = [...world.tasks.values()]
    .filter(
      (task) =>
        written(world, task.complete_till).day === day &&
        (state.length === 0 || state.includes(task.is_completed ? 'compl' : 'uncompl')) &&
        (users.length === 0 || users.includes(task.responsible_user_id)) &&
        (kinds.length === 0 || kinds.includes(task.task_type_id)) &&
        (stages.length === 0 || standsIn(task)),
    )
    .toSorted((a, b) => a.complete_till - b.complete_till || a.id - b.id)
  const items = found.slice(0, 1000).map((task) => ({
    id: task.id,
    date: written(world, task.complete_till).minute,
    duration: task.duration,
    params: {
      type: task.task_type_id,
      text: task.text,
      complate: task.is_completed,
      main_user: {
        id: task.responsible_user_id,
        name: escaped(world.users.get(task.responsible_user_id)?.name ?? ''),
      },
    },
    linked: linkedOf(world, task),
  }))
  const count_by_days = found.length > 0 ? { [day.replaceAll('.', '-')]: found.length } : []
  return answer({ response: { items, count_by_days } })
}
