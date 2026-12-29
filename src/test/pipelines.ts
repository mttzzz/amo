// Writes of pipelines, stages and reasons of loss, as amo does them: docs/facts.md, «Pipelines and stages».

import {
  type Ctx,
  fail,
  type FieldError,
  isObject,
  type ItemErrors,
  link,
  NO_CONTENT,
  ok,
  overlong,
  problem,
  refused,
  type Reply,
  requestId,
} from './reply.ts'
import type { LossReason, Pipeline, Status, World } from './types.ts'
import { CLOSED_STATUSES, nextId } from './world.ts'

/* The colours a write takes: those of amo's own stages are not among them. */
const COLOURS = new Set(
  '#fffeb2 #fffd7f #fff000 #ffeab2 #ffdc7f #ffce5a #ffdbdb #ffc8c8 #ff8f92 #d6eaff #c1e0ff #98cbff #ebffb1 #deff81 #87f2c0 #f9deff #f3beff #ccc8f9 #eb93ff #f2f3f4 #e6e8ea'.split(
    ' ',
  ),
)
const LEVELS = new Set(['newbie', 'candidate', 'master'])

/* amo keeps of a name what stands before an emoji. */
const kept = (text: string): string => text.replace(/[\u{10000}-\u{10FFFF}].*/su, '')

const statusView = (ctx: Ctx, status: Status, descriptions: boolean) => {
  const { descriptions: own, ...rest } = status
  return {
    ...rest,
    _links: link(ctx, `leads/pipelines/${status.pipeline_id}/statuses/${status.id}`),
    ...(descriptions ? { descriptions: own ?? [] } : {}),
  }
}

export const pipelineView = (ctx: Ctx, pipeline: Pipeline) => ({
  ...pipeline,
  name: pipeline.name === '' ? null : pipeline.name,
  _links: link(ctx, `leads/pipelines/${pipeline.id}`),
  _embedded: { statuses: pipeline._embedded.statuses.map((status) => statusView(ctx, status, false)) },
})

/** What a change of a pipeline answers: the stage of incoming requests is not in it, whether the pipeline takes any or
 *  not. */
export const changedView = (ctx: Ctx, pipeline: Pipeline) => {
  const view = pipelineView(ctx, pipeline)
  const statuses = view._embedded.statuses.filter((status) => status.type !== 1)
  return { ...view, request_id: '0', _embedded: { statuses } }
}

export const wantsDescriptions = (ctx: Ctx): boolean => ctx.query.get('with') === 'descriptions'
export { statusView }

function unexpected(errors: FieldError[], item: Record<string, unknown>, known: string[], at = ''): void {
  for (const key of Object.keys(item)) {
    if (!known.includes(key))
      errors.push({ code: 'FieldNotExpected', path: `${at}${key}`, detail: 'This field was not expected.' })
  }
}

function between(errors: FieldError[], path: string, value: unknown, min: number, max: number): void {
  if (value === undefined || (Number(value) >= min && Number(value) <= max)) return
  errors.push({
    code: '04b91c99-a946-4221-afc5-e65ebac401eb',
    path,
    detail: `This value should be between ${min} and ${max}.`,
  })
}

function checkName(errors: FieldError[], path: string, name: unknown): void {
  if (typeof name === 'string' && name.length > 255) overlong(errors, path, 255)
}

/** A stage as a creation names it; the incoming one is made by amo. */
function checkStage(errors: FieldError[], stage: Record<string, unknown>, at: string): void {
  checkName(errors, `${at}name`, stage.name)
  if (stage.color !== undefined && !COLOURS.has(stage.color as string)) fail(errors, 'NotSupportedChoice', `${at}color`)
  between(errors, `${at}sort`, stage.sort, 1, 10_000)
}

function checkDescriptions(errors: FieldError[], descriptions: unknown): void {
  if (!Array.isArray(descriptions)) return
  for (const [index, one] of descriptions.entries()) {
    if (!isObject(one) || !LEVELS.has(one.level as string))
      fail(errors, one === undefined ? 'FieldMissing' : 'NotSupportedChoice', `descriptions.${index}.level`)
  }
}

/** Incoming first, then the others by their sort, «won» and «lost» at the end; amo counts them anew in tens. */
function renumber(pipeline: Pipeline): void {
  const rank = (status: Status) => (status.type === 1 ? 0 : status.id === 142 ? 2 : status.id === 143 ? 3 : 1)
  const statuses = pipeline._embedded.statuses.toSorted((a, b) => rank(a) - rank(b) || a.sort - b.sort)
  let sort = 10
  for (const status of statuses) {
    if (rank(status) > 1) status.sort = status.id === 142 ? 10_000 : 11_000
    else {
      status.sort = sort
      sort += 10
    }
  }
  pipeline._embedded.statuses = statuses
}

function placePipelines(world: World): void {
  const sorted = [...world.pipelines.values()].toSorted((a, b) => a.sort - b.sort)
  for (const [index, pipeline] of sorted.entries()) pipeline.sort = index + 1
}

function setMain(world: World, main: Pipeline): void {
  for (const pipeline of world.pipelines.values()) pipeline.is_main = pipeline === main
}

function newStatus(world: World, pipeline_id: number, given: Record<string, unknown>): Status {
  const taken = new Set([...world.pipelines.values()].flatMap((one) => one._embedded.statuses.map((s) => s.id)))
  return {
    id: nextId(world, taken),
    name: kept((given.name as string | undefined) ?? ''),
    sort: Number(given.sort ?? 10_000),
    is_editable: true,
    pipeline_id,
    color: (given.color as string | undefined) ?? '#fffeb2',
    type: 0,
    account_id: world.account.id,
  }
}

/* The moments of a description are told as `2026-12-29 18:00:00`, unlike every other. */
const stamp = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 19).replace('T', ' ')

const describe = (ctx: Ctx, status: Status, level: string, text: string) => ({
  id: nextId(ctx.world, new Set()),
  account_id: ctx.world.account.id,
  created_at: stamp(ctx.now),
  updated_at: stamp(ctx.now),
  created_by: 0,
  updated_by: null,
  pipeline_id: status.pipeline_id,
  status_id: status.id,
  level,
  description: text,
})

export function createPipelines(ctx: Ctx): Reply {
  const { world } = ctx
  if (isObject(ctx.body)) {
    const errors: FieldError[] = []
    for (const path of ['name', 'sort', 'is_main', 'is_unsorted_on'])
      errors.push({ code: 'InvalidType', path, detail: 'This value should be of type array.' })
    return refused([{ request_id: '0', errors }])
  }
  if (!Array.isArray(ctx.body) || ctx.body.length === 0) return problem(400, 'Request data can not be empty')
  const items = ctx.body as Record<string, unknown>[]
  const faults: ItemErrors[] = []
  for (const [index, item] of items.entries()) {
    const errors: FieldError[] = []
    unexpected(errors, item, ['name', 'sort', 'is_main', 'is_unsorted_on', '_embedded', 'request_id'])
    for (const key of ['name', 'is_main', 'is_unsorted_on', 'sort', '_embedded']) {
      if (item[key] === undefined) fail(errors, 'FieldMissing', key)
    }
    checkName(errors, 'name', item.name)
    between(errors, 'sort', item.sort, 1, 5000)
    const statuses = isObject(item._embedded) ? item._embedded.statuses : undefined
    if (Array.isArray(statuses)) {
      if (statuses.length === 0)
        errors.push({
          code: 'TooFew',
          path: '_embedded.statuses',
          detail: 'This collection should contain 1 element or more.',
        })
      for (const [place, stage] of (statuses as Record<string, unknown>[]).entries()) {
        const at = `_embedded.statuses.${place}.`
        if (!CLOSED_STATUSES.includes(stage.id as number) && stage.name === undefined)
          fail(errors, 'FieldMissing', `${at}name`)
        checkStage(errors, stage, at)
      }
    }
    if (errors.length > 0) faults.push({ request_id: requestId(item, index), errors })
  }
  if (faults.length > 0) return refused(faults)
  /* One less than the limit the page tells. */
  if (world.limits.pipelines >= 0 && world.pipelines.size + items.length >= world.limits.pipelines)
    return problem(422, 'Pipeline limit reached')

  const made = items.map((item, index) => {
    const id = nextId(world, world.pipelines)
    const embedded = item._embedded
    const statuses: Record<string, unknown>[] =
      isObject(embedded) && Array.isArray(embedded.statuses) ? embedded.statuses : []
    const nameOf = (closed: number) => statuses.find((stage) => stage.id === closed)?.name as string | undefined
    const built = (status: number, title: string, color: string, type: number, sort: number): Status => ({
      id: status,
      name: title,
      sort,
      is_editable: false,
      pipeline_id: id,
      color,
      type,
      account_id: world.account.id,
    })
    const pipeline: Pipeline = {
      id,
      name: kept(item.name as string),
      sort: Number(item.sort),
      is_main: false,
      is_unsorted_on: item.is_unsorted_on === true,
      is_archive: false,
      account_id: world.account.id,
      _embedded: { statuses: [] },
    }
    world.pipelines.set(id, pipeline)
    const incoming = built(nextId(world, new Set()), 'Incoming leads', '#c1c1c1', 1, 10)
    /* A creation keeps no description of a stage. */
    const own = statuses
      .filter((stage) => !CLOSED_STATUSES.includes(stage.id as number))
      .map((stage, place) => newStatus(world, id, { ...stage, sort: stage.sort ?? (place + 1) * 10 }))
    pipeline._embedded.statuses = [
      incoming,
      ...own,
      built(142, kept(nameOf(142) ?? 'Closed - won'), '#CCFF66', 0, 10_000),
      built(143, kept(nameOf(143) ?? 'Closed - lost'), '#D5D8DB', 0, 11_000),
    ]
    renumber(pipeline)
    if (item.is_main === true) setMain(world, pipeline)
    placePipelines(world)
    return { ...pipelineView(ctx, pipeline), request_id: requestId(item, index) }
  })
  return ok({ _total_items: made.length, _links: link(ctx, 'leads/pipelines'), _embedded: { pipelines: made } })
}

const notSupported = () => {
  const errors: FieldError[] = []
  fail(errors, 'NotSupportedChoice', 'id')
  return refused([{ request_id: '0', errors }])
}

export function updatePipeline(ctx: Ctx): Reply {
  const pipeline = ctx.world.pipelines.get(Number(ctx.params[0]))
  if (!pipeline) return notSupported()
  const body = isObject(ctx.body) ? ctx.body : {}
  if (Object.keys(body).length === 0) return problem(400, 'Empty body')
  const errors: FieldError[] = []
  checkName(errors, 'name', body.name)
  between(errors, 'sort', body.sort, 1, 5000)
  if (errors.length > 0) return refused([{ request_id: '0', errors }])
  if (body.is_main === false && pipeline.is_main) return problem(400, 'Impossible to unset main pipeline')
  /* What it does not know (`is_archive`, `_embedded`) is passed over. */
  for (const key of Object.keys(body)) if (!['name', 'sort', 'is_main', 'is_unsorted_on'].includes(key)) ctx.ignore(key)
  if (typeof body.name === 'string') pipeline.name = kept(body.name)
  if (body.sort !== undefined) pipeline.sort = Number(body.sort)
  if (typeof body.is_unsorted_on === 'boolean') pipeline.is_unsorted_on = body.is_unsorted_on
  if (body.is_main === true) setMain(ctx.world, pipeline)
  return ok(changedView(ctx, pipeline))
}

const alive = (world: World, pipeline: Pipeline, status?: number) =>
  [...world.leads.values()].filter(
    (lead) =>
      !lead.is_deleted && lead.pipeline_id === pipeline.id && (status === undefined || lead.status_id === status),
  )

export function removePipeline(ctx: Ctx): Reply {
  const { world } = ctx
  const pipeline = world.pipelines.get(Number(ctx.params[0]))
  if (!pipeline) return notSupported()
  if (world.pipelines.size === 1) return problem(400, 'The last pipeline can not be deleted')
  if (alive(world, pipeline).length > 0) return problem(422, 'Only pipelines without leads can be deleted')
  world.pipelines.delete(pipeline.id)
  if (pipeline.is_main) setMain(world, [...world.pipelines.values()].toSorted((a, b) => a.sort - b.sort)[0]!)
  placePipelines(world)
  return NO_CONTENT
}

const noPipeline = () => problem(404, 'Pipeline not found')

export function createStatuses(ctx: Ctx): Reply {
  const pipeline = ctx.world.pipelines.get(Number(ctx.params[0]))
  if (!pipeline) return noPipeline()
  if (isObject(ctx.body)) {
    const errors: FieldError[] = []
    for (const path of ['name', 'sort'])
      errors.push({ code: 'InvalidType', path, detail: 'This value should be of type array.' })
    return refused([{ request_id: '0', errors }])
  }
  if (!Array.isArray(ctx.body) || ctx.body.length === 0) return problem(400, 'Request data can not be empty')
  const items = ctx.body as Record<string, unknown>[]
  const faults: ItemErrors[] = []
  for (const [index, item] of items.entries()) {
    const errors: FieldError[] = []
    for (const key of ['name', 'sort']) if (item[key] === undefined) fail(errors, 'FieldMissing', key)
    checkStage(errors, item, '')
    checkDescriptions(errors, item.descriptions)
    if (errors.length > 0) faults.push({ request_id: requestId(item, index), errors })
  }
  if (faults.length > 0) return refused(faults)
  const made = items.map((item) => {
    /* A type and an id are passed over, as is any key it does not know. */
    const status = newStatus(ctx.world, pipeline.id, item)
    const given = (item.descriptions ?? []) as { level: string; description: string }[]
    status.descriptions = given.map((one) => describe(ctx, status, one.level, one.description))
    pipeline._embedded.statuses.push(status)
    return status
  })
  renumber(pipeline)
  return ok({
    _total_items: made.length,
    _links: link(ctx, `leads/pipelines/${pipeline.id}/statuses`),
    _embedded: {
      statuses: made.map((status, index) => ({
        ...statusView(ctx, status, true),
        request_id: requestId(items[index], index),
      })),
    },
  })
}

type Writable = { pipeline: Pipeline; status: Status; refusal?: never } | { refusal: Reply }

/** The stage a write may change: not the incoming one, not a closed one. */
function writable(ctx: Ctx): Writable {
  const pipeline = ctx.world.pipelines.get(Number(ctx.params[0]))
  if (!pipeline) return { refusal: noPipeline() }
  const status = pipeline._embedded.statuses.find((one) => one.id === Number(ctx.params[1]))
  if (!status || status.type === 1 || CLOSED_STATUSES.includes(status.id)) return { refusal: notSupported() }
  return { pipeline, status }
}

/** A change of a stage is the whole of it: a name or a colour that is not named is lost. */
export function updateStatus(ctx: Ctx): Reply {
  const found = writable(ctx)
  if (found.refusal) return found.refusal
  const { pipeline, status } = found
  const body = isObject(ctx.body) ? ctx.body : {}
  if (Object.keys(body).length === 0) return problem(400, 'Empty body')
  const errors: FieldError[] = []
  for (const key of ['name', 'sort', 'color']) if (body[key] === null) fail(errors, 'NotNullable', key)
  checkStage(errors, { ...body, color: body.color ?? undefined }, '')
  checkDescriptions(errors, body.descriptions)
  if (errors.length > 0) return refused([{ request_id: '0', errors }])
  const descriptions = [...(status.descriptions ?? [])]
  for (const one of (body.descriptions ?? []) as Record<string, unknown>[]) {
    const text = one.description as string
    const old = descriptions.findIndex((known) => known.id === one.id)
    if (one.id !== undefined && old < 0) return problem(400, 'Request validation failed')
    const taken = descriptions.some((known) => known.level === one.level && known.id !== one.id)
    if (taken || text.length > 1000 || (one.id === undefined && text === ''))
      return problem(400, 'Request validation failed')
    if (old < 0) descriptions.push(describe(ctx, status, one.level as string, text))
    else if (text === '') descriptions.splice(old, 1)
    else descriptions[old] = { ...descriptions[old]!, description: text, level: one.level as string }
  }
  status.name = kept((body.name as string | undefined) ?? '')
  status.color = (body.color as string | undefined) ?? '#fffeb2'
  status.sort = body.sort === undefined ? status.sort : Number(body.sort)
  status.descriptions = descriptions
  renumber(pipeline)
  return ok({ ...statusView(ctx, status, descriptions.length > 0), request_id: '0' })
}

/** Deals that lie in a removed stage are moved to another one without a word. */
export function removeStatus(ctx: Ctx): Reply {
  const found = writable(ctx)
  if (found.refusal) return found.refusal
  const { pipeline, status } = found
  /* To the first ordinary stage, wherever the removed one stood. */
  const next =
    pipeline._embedded.statuses.find(
      (one) => one.type !== 1 && !CLOSED_STATUSES.includes(one.id) && one.id !== status.id,
    ) ?? pipeline._embedded.statuses[0]!
  for (const lead of alive(ctx.world, pipeline, status.id)) lead.status_id = next.id
  pipeline._embedded.statuses = pipeline._embedded.statuses.filter((one) => one !== status)
  return NO_CONTENT
}

/* REASONS OF LOSS. */

const reasons = (world: World) => [...world.lossReasons.values()].toSorted((a, b) => a.sort - b.sort || a.id - b.id)

const reasonView = (ctx: Ctx, reason: LossReason) => ({
  ...reason,
  _links: link(ctx, `leads/loss_reasons/${reason.id}`),
})

export function createReasons(ctx: Ctx): Reply {
  if (isObject(ctx.body)) {
    const errors = [{ code: 'InvalidType', path: 'name', detail: 'This value should be of type array.' }]
    return refused([{ request_id: '0', errors }])
  }
  if (!Array.isArray(ctx.body) || ctx.body.length === 0) return problem(400, 'Request data can not be empty')
  const items = ctx.body as Record<string, unknown>[]
  const faults: ItemErrors[] = []
  for (const [index, item] of items.entries()) {
    const errors: FieldError[] = []
    unexpected(errors, item, ['name', 'sort', 'request_id'])
    if (item.name === undefined) fail(errors, 'FieldMissing', 'name')
    else if (item.name === '')
      errors.push({ code: 'NotBlank', path: 'name', detail: 'This value should not be blank.' })
    checkName(errors, 'name', item.name)
    between(errors, 'sort', item.sort, 1, 100_000)
    if (errors.length > 0) faults.push({ request_id: requestId(item, index), errors })
  }
  if (faults.length > 0) return refused(faults)
  const order = reasons(ctx.world)
  const made = items.map((item) => {
    const id = nextId(ctx.world, ctx.world.lossReasons)
    const reason = { id, name: kept(item.name as string), sort: 0, created_at: ctx.now, updated_at: ctx.now }
    order.splice(item.sort === undefined ? order.length : Math.min(Number(item.sort), order.length), 0, reason)
    ctx.world.lossReasons.set(id, reason)
    return reason
  })
  /* A new one has all of them numbered anew. */
  for (const [index, reason] of order.entries()) reason.sort = index
  return ok({
    _total_items: made.length,
    _links: link(ctx, 'leads/loss_reasons'),
    _embedded: {
      loss_reasons: made.map((reason, index) => ({
        ...reasonView(ctx, reason),
        request_id: requestId(items[index], index),
      })),
    },
  })
}

export function updateReason(ctx: Ctx): Reply {
  const reason = ctx.world.lossReasons.get(Number(ctx.params[0]))
  if (!reason) return notSupported()
  const body = isObject(ctx.body) ? ctx.body : {}
  const errors: FieldError[] = []
  if (body.name === undefined) fail(errors, 'FieldMissing', 'name')
  if (body.name === null) fail(errors, 'NotNullable', 'name')
  checkName(errors, 'name', body.name)
  between(errors, 'sort', body.sort, 1, 100_000)
  if (errors.length > 0) return refused([{ request_id: '0', errors }])
  reason.name = kept(body.name as string)
  if (body.sort !== undefined) reason.sort = Number(body.sort)
  reason.updated_at = ctx.now
  return ok(reasonView(ctx, reason))
}

export function removeReason(ctx: Ctx): Reply {
  return ctx.world.lossReasons.delete(Number(ctx.params[0])) ? NO_CONTENT : problem(404, 'Loss reason not found')
}
