// The page's ways to do a thing to many at once: the background jobs with their filter, the incoming requests in batches,
// the closing of tasks. A job is «done» also when nothing was changed, and its values are read in one shape for each kind
// of field and in no other.

import { pageList } from './card-pages.ts'
import { planCard } from './cards.ts'
import { answer, at, listOf } from './private-reply.ts'
import { htmlPage, isObject, type Ctx, type Reply } from './reply.ts'
import type { Card, CustomField, EntityType, Lead, World } from './types.ts'
import { zoneOffset } from './values.ts'
import { CLOSED_STATUSES, dropUnsorted, firstStatus, isIncoming, settle, statusOf, tagList, tagOf } from './world.ts'

export interface Outcome {
  status: 3 | 4
  total: number
  processed: number
  refused?: number
  /** The reasons amo counts a refused card under. */
  reasons?: readonly string[]
}

/* A move counts a card that is not there twice over, a removal not at all. */
const REASONS: Readonly<Record<number, readonly string[]>> = { 3: ['not_enough_rights', 'not_found'], 4: [] }

interface Job {
  polls: number
  run: () => Outcome
  outcome?: Outcome
}

const jobs = new WeakMap<World, Map<number, Job>>()

/** A job that is queued at the first question about it and over at the next one: the work is done only then. */
export function startJob(world: World, run: () => Outcome): number {
  const known = jobs.get(world) ?? new Map<number, Job>()
  jobs.set(world, known)
  world.lastId += 1
  known.set(world.lastId, { polls: 0, run })
  return world.lastId
}

/** What `set`, a merge and its undoing answer: the job, or the number of a refusal. */
export function started(ctx: Ctx, result: { job: number } | { code: number }, status = 200): Reply {
  const set =
    'job' in result
      ? { errors: [], data: [{ job_id: String(result.job), request_id: 0 }] }
      : { errors: [{ request_id: 0, code: result.code }], data: [] }
  return answer({ response: { multiactions: { set }, server_time: ctx.now } }, status)
}

export function jobState(ctx: Ctx): Reply {
  const id = Number(ctx.query.get('request[multiactions][status][0][job_id]'))
  const job = jobs.get(ctx.world)?.get(id)
  const told = (status: object) => answer({ response: { multiactions: { status }, server_time: ctx.now } })
  if (!job) return told({ errors: [{ request_id: 0, code: 204, job_id: String(id), message: 'Error 204.' }] })
  job.polls += 1
  if (job.polls > 1) job.outcome ??= job.run()
  const { status = 1, total = 0, processed = 0, refused: lost = 0, reasons = [] } = job.outcome ?? {}
  const data = { request_id: 0, job_id: String(id), status, total, processed_count: processed, result: null }
  const every = ['not_enough_rights', 'required_fields', 'not_found', 'manager_change_loop']
  const errors = every.map((type) => ({ type, count: reasons.includes(type) ? lost : 0 }))
  return told({ errors: [], data: [lost > 0 ? { ...data, errors } : data] })
}

const numbers = (value: unknown): number[] => listOf(value).map(Number)

/** The deals amo's filter of the list takes: stages (without them the open ones), people and tags; what it does not know
 *  it passes over. */
function filtered(world: World, filter: unknown): Lead[] {
  const pipes = at(filter, 'pipe')
  const stages = new Set(
    Object.entries(isObject(pipes) ? pipes : {}).flatMap(([pipeline, ids]) =>
      numbers(ids).map((id) => `${pipeline}:${id}`),
    ),
  )
  /* A person 0 amo passes over, like a filter it does not know. */
  const people = numbers(at(filter, 'main_user')).filter((id) => id > 0)
  const tags = numbers(at(filter, 'tags'))
  return [...world.leads.values()].filter(
    (lead) =>
      !lead.is_deleted &&
      (stages.size > 0
        ? stages.has(`${lead.pipeline_id}:${lead.status_id}`)
        : !CLOSED_STATUSES.includes(lead.status_id)) &&
      (people.length === 0 || people.includes(lead.responsible_user_id)) &&
      (tags.length === 0 || lead._embedded.tags.some((tag) => tags.includes(tag.id))),
  )
}

/** The list of deals of the page, and only its count when asked so. */
export function leadsList(ctx: Ctx): Reply {
  if (ctx.query.get('only_count') !== 'Y') return pageList(ctx)
  const body = isObject(ctx.body) ? ctx.body : {}
  const found = filtered(ctx.world, body.useFilter === 'y' ? body.filter : {})
  const price = found.reduce((sum, lead) => sum + lead.price, 0)
  return answer({ count: found.length, price_sum: price, count_block_by_limits: 0 })
}

/* A deal that is moved or given away leaves the incoming requests. */
function accept(world: World, lead: Lead): void {
  if (!isIncoming(world, lead)) return
  lead.status_id = firstStatus(world.pipelines.get(lead.pipeline_id)!).id
  lead.responsible_user_id = world.account.current_user_id
  dropUnsorted(world, lead.id)
}

/** A value of a job in the shape of the official API; `undefined`: amo passes it over, `null`: it clears the field. */
function officialValues(ctx: Ctx, field: CustomField, values: unknown): unknown[] | null | undefined {
  if (values === undefined) return null
  const zone = ctx.world.account.datetime_settings.timezone!
  if (field.type === 'multiselect') {
    if (values === '') return null
    const ids = listOf(values).filter((value) => typeof value === 'string')
    const known = ids.map(Number).filter((id) => field.enums?.some((one) => one.id === id))
    return known.length > 0 ? known.map((enum_id) => ({ enum_id })) : undefined
  }
  const first = listOf(values)[0]
  /* Only the multiselect takes a list of bare values, or an empty text in its place. */
  if (!isObject(first)) return undefined
  const value = typeof first.value === 'string' ? first.value : ''
  if (value === '') return null
  if (field.type === 'checkbox') return value === '1' || value === 'true' ? [{ value: true }] : null
  if (field.type === 'select' || field.type === 'radiobutton') {
    return field.enums?.some((one) => one.id === Number(value)) ? [{ enum_id: Number(value) }] : undefined
  }
  if (field.type === 'numeric' || field.type === 'monetary' || field.type === 'price') {
    return Number.isFinite(Number(value)) ? [{ value }] : null
  }
  if (field.type === 'date' || field.type === 'birthday' || field.type === 'date_time') {
    const written = /^(?<d>\d\d)\.(?<m>\d\d)\.(?<y>\d{4})(?: (?<time>\d\d:\d\d))?$/u.exec(value)?.groups
    if (!written) return [{ value: Number(value) }]
    const wall = Date.parse(`${written.y}-${written.m}-${written.d}T${written.time ?? '10:00'}:00Z`)
    return [{ value: (wall - zoneOffset(wall, zone)) / 1000 }]
  }
  return [{ value }]
}

interface Order {
  type: EntityType | 'tasks'
  action: number
  data: unknown
}

/** One card of a job; `false`: amo does not take it. */
function work(ctx: Ctx, { type, action, data }: Order, id: number): boolean {
  const { world, now } = ctx
  if (type === 'tasks') {
    const task = world.tasks.get(id)
    if (!task) return false
    if (action === 4) world.tasks.delete(id)
    else if (action === 1) task.responsible_user_id = Number(at(data, 'responsible_user_id'))
    task.updated_at = now
    return true
  }
  const card: Card | undefined = world[type].get(id)
  if (!card || card.is_deleted) return false
  card.updated_at = now
  if (action === 1) {
    if (type === 'leads') accept(world, card as Lead)
    card.responsible_user_id = Number(at(data, 'responsible_user_id'))
    if (type === 'leads') settle(world, card as Lead)
  } else if (action === 3) {
    const lead = card as Lead
    accept(world, lead)
    const status = Number(at(data, 'STATUS_ID'))
    const named = Number(at(data, 'PIPELINE_ID'))
    const pipeline = statusOf(world, named, status)
      ? named
      : [...world.pipelines.keys()].find((one) => statusOf(world, one, status))!
    const closed = CLOSED_STATUSES.includes(status)
    Object.assign(lead, { status_id: status, pipeline_id: pipeline, closed_at: closed ? now : null })
    const reason = Number(at(data, 'LOSS_REASON_ID'))
    if (world.lossReasons.has(reason)) lead.loss_reason_id = reason
    if (at(data, 'close_tasks') === '1') {
      for (const task of world.tasks.values())
        if (task.entity_type === 'leads' && task.entity_id === id) task.is_completed = true
    }
    settle(world, lead)
  } else if (action === 4) {
    if (type === 'leads') dropUnsorted(world, id)
    card.is_deleted = true
  } else if (action === 7) {
    for (const tag of listOf(at(data, 'tags'))) {
      const given = at(tag, 'name')
      const name = typeof given === 'string' ? given : ''
      if (at(tag, 'deleted') !== undefined) {
        card._embedded.tags = card._embedded.tags.filter((one) => one.name !== name)
      } else if (!card._embedded.tags.some((one) => one.name === name)) {
        const known = world.tags[tagList(type)].find((one) => one.name === name)
        card._embedded.tags.push({ ...(known ?? tagOf(world, type, { name })!) })
      }
    }
  } else if (action === 15) {
    const written = listOf(at(data, 'custom_fields_values')).flatMap((entry) => {
      const field = world.fields[type].find((one) => one.id === Number(at(entry, 'id')))
      const values = field && officialValues(ctx, field, at(entry, 'values'))
      return field && values !== undefined ? [{ field_id: field.id, values }] : []
    })
    planCard(ctx, { type, current: card, item: { custom_fields_values: written }, prefix: '', errors: [] }).apply()
  }
  return true
}

const TYPES: Record<string, Order['type']> = { 1: 'contacts', 2: 'leads', 3: 'companies', 4: 'tasks' }

/** `multiactions/set`, one job of one action. */
export function setJob(ctx: Ctx): Reply {
  const { world } = ctx
  const order = listOf(at(ctx.body, 'request', 'multiactions', 'add'))[0]
  const type = TYPES[String(at(order, 'entity_type'))]
  const action = Number(at(order, 'multiaction_type'))
  if (!type) return htmlPage(500)
  const data = at(order, 'data')
  const filter = at(order, 'filter')
  const ids = numbers(at(order, 'ids'))
  if (!filter && ids.length === 0) return started(ctx, { code: 400 })
  const run = (): Outcome => {
    /* A job amo calls failed tells of no card at all. */
    const failed = (): Outcome => ({ status: 4, total: 0, processed: 0 })
    if (action === 1 && !world.users.has(Number(at(data, 'responsible_user_id')))) return failed()
    if (action === 3) {
      const status = Number(at(data, 'STATUS_ID'))
      if (![...world.pipelines.keys()].some((one) => statusOf(world, one, status))) return failed()
    }
    if (action === 7 && listOf(at(data, 'tags')).length === 0) return failed()
    if (action === 15) {
      const named = new Set(listOf(at(data, 'custom_fields_values')).map((entry) => Number(at(entry, 'id'))))
      if (type === 'tasks' || !world.fields[type].some((field) => named.has(field.id))) {
        return { status: 3, total: 0, processed: 0 }
      }
    }
    const taken = filter ? filtered(world, at(filter, 'filter')).map((lead) => lead.id) : [...new Set(ids)]
    if (filter && taken.length === 0) {
      return at(filter, 'filter', 'main_user') ? failed() : { status: 3, total: 0, processed: 0 }
    }
    const done = taken.filter((id) => work(ctx, { type, action, data }, id)).length
    /* A move that could move nobody is failed too, with every card counted and no reason told. */
    if (action === 3 && done === 0) return { status: 4, total: taken.length, processed: taken.length }
    const reasons = REASONS[action] ?? ['not_enough_rights']
    return { status: 3, total: taken.length, processed: taken.length, refused: taken.length - done, reasons }
  }
  return started(ctx, { job: startJob(world, run) })
}

/** `unsorted/accept` and `unsorted/decline`, by the deals of the requests. A stage or a person amo does not know it
 *  passes over. */
function incoming(ctx: Ctx, kind: 'accept' | 'decline'): Reply {
  const { world, now } = ctx
  const ids = numbers(at(ctx.body, 'request', 'unsorted', kind))
  const respond = (status: string, data: object, code: number) =>
    answer({ response: { unsorted: { [kind]: { status, ...(status === 'success' && { data }) } } } }, code)
  if (ids.length === 0) return respond('fail', {}, 400)
  const done: Record<string, unknown> = {}
  for (const record of world.unsorted.values()) {
    const [first] = record._embedded.leads
    const lead = first && ids.includes(first.id) ? world.leads.get(first.id) : undefined
    if (!lead) continue
    const contacts = record._embedded.contacts.map((contact) => contact.id)
    if (kind === 'accept') {
      const user = Number(at(ctx.body, 'request', 'unsorted', 'user_id'))
      const wanted = Number(at(ctx.body, 'request', 'unsorted', 'status_id'))
      const pipeline = [...world.pipelines.keys()].find((one) => statusOf(world, one, wanted))
      const status = pipeline
        ? statusOf(world, pipeline, wanted)!
        : firstStatus(world.pipelines.get(record.pipeline_id)!)
      lead.pipeline_id = pipeline ?? record.pipeline_id
      lead.status_id = status.id
      lead.responsible_user_id = world.users.has(user) ? user : world.account.current_user_id
    } else lead.is_deleted = true
    lead.updated_at = now
    dropUnsorted(world, lead.id)
    settle(world, lead)
    done[record.uid] = {
      companies: record._embedded.companies.map((company) => company.id),
      contacts,
      leads: [lead.id],
      pipeline_id: record.pipeline_id,
      category: record.category,
      created_at: record.created_at,
    }
  }
  return respond('success', Object.keys(done).length > 0 ? done : [], kind === 'accept' ? 201 : 200)
}

export const acceptMany = (ctx: Ctx): Reply => incoming(ctx, 'accept')
export const declineMany = (ctx: Ctx): Reply => incoming(ctx, 'decline')

export function closeTasks(ctx: Ctx): Reply {
  let done = false
  for (const id of numbers(at(ctx.body, 'ID'))) {
    const task = ctx.world.tasks.get(id)
    if (!task || task.is_completed) continue
    Object.assign(task, { is_completed: true, updated_at: ctx.now })
    done = true
  }
  const message = done ? 'Действие выполнено успешно' : 'Действие не выполнено'
  return answer({ response: [], status: done ? 'success' : 'fail', message })
}
