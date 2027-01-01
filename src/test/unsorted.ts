// Incoming requests («Неразобранное»).

import { createHash } from 'node:crypto'
import { isIP } from 'node:net'

import { badBody, batch, planCard } from './cards.ts'
import { ids, list, strings } from './list.ts'
import {
  fail,
  isInt,
  isObject,
  link,
  mistyped,
  NO_CONTENT,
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
import type { EntityType, Unsorted, World } from './types.ts'
import { fullName, tooLong } from './values.ts'
import {
  addLink,
  addUnsorted,
  dropUnsorted,
  emit,
  exists,
  firstStatus,
  mainPipeline,
  settle,
  statusOf,
} from './world.ts'

const REQUIRED_METADATA = { forms: ['form_id', 'form_name'], sip: ['uniq', 'link'] }
/** `source_uid`, `source_name` and the id of a form; the other texts of a request take more. */
const NAME_LIMIT = 255

/** The one object amo reads from a list of `_embedded`. */
function first(input: unknown): Record<string, unknown> {
  return Array.isArray(input) && isObject(input[0]) ? input[0] : {}
}

/**
 * The uid of a request: a hash of the few things amo compares. A second one with the same is «Duplicated data» while
 * the first lies among the incoming. `source_uid`, phones of contacts, tags and the rest of `metadata` are not looked at.
 */
function uidOf(world: World, category: 'forms' | 'sip', item: Record<string, unknown>, createdAt: unknown): string {
  const metadata = isObject(item.metadata) ? item.metadata : {}
  const inside = isObject(item._embedded) ? item._embedded : {}
  /* Of a card that is there already, its own name. */
  const nameOf = (input: unknown, type: 'contacts' | 'companies' | 'leads' = 'leads') => {
    const { id, name, first_name, last_name } = first(input)
    if (type !== 'leads' && isInt(id)) return world[type].get(id)?.name
    return name ?? fullName(first_name, last_name)
  }
  const identity =
    category === 'sip'
      ? [metadata.phone, metadata.from, metadata.called_at, metadata.service_code]
      : [
          nameOf(inside.leads),
          nameOf(inside.contacts, 'contacts'),
          nameOf(inside.companies, 'companies'),
          first(inside.leads).price ?? 0,
          createdAt,
          metadata.form_id,
          metadata.form_page,
        ]
  return createHash('sha256')
    .update(JSON.stringify([category, ...identity]))
    .digest('hex')
}

export function createUnsorted(ctx: Ctx, category: 'forms' | 'sip'): Reply {
  const { world, now } = ctx
  const items = batch(ctx)
  if (!items) return badBody(ctx)
  const faults: ItemErrors[] = []
  const seen = new Set<string>()
  let duplicated = false
  let hasStranger = false

  const planned = items.map((item, index) => {
    const errors: FieldError[] = []
    for (const key of ['source_uid', 'source_name'] as const) {
      const value = item[key]
      if (value === undefined) fail(errors, 'FieldMissing', key)
      else if (typeof value !== 'string') mistyped(errors, key, 'string')
      else if (tooLong(value, NAME_LIMIT)) overlong(errors, key, NAME_LIMIT)
    }
    const metadata = isObject(item.metadata) ? item.metadata : {}
    for (const key of REQUIRED_METADATA[category])
      if (metadata[key] === undefined) fail(errors, 'FieldMissing', `metadata.${key}`)
    if (category === 'forms') {
      const { form_id: form, ip } = metadata
      if (typeof form === 'string' && tooLong(form, NAME_LIMIT)) overlong(errors, 'metadata.form_id', NAME_LIMIT)
      if (ip && !(typeof ip === 'string' && isIP(ip))) {
        const code = 'b1b427ae-9f6f-41b0-aa9b-84511fbb3c5b'
        errors.push({ code, path: 'metadata.ip', detail: 'This is not a valid IP address.' })
      }
    }
    const pipelineId = item.pipeline_id ?? mainPipeline(world).id
    const pipeline = world.pipelines.get(pipelineId as number)
    const incoming = pipeline?._embedded.statuses.find((status) => status.type === 1)
    if (!incoming) fail(errors, 'NotSupportedChoice', 'pipeline_id')
    if (item.created_at !== undefined && !isInt(item.created_at)) mistyped(errors, 'created_at', 'int')

    const createdAt = (item.created_at as number) ?? now
    const uid = uidOf(world, category, item, createdAt)
    duplicated ||= world.unsorted.has(uid) || seen.has(uid)
    seen.add(uid)

    const inside = isObject(item._embedded) ? item._embedded : {}
    const plan = (type: EntityType, input: Record<string, unknown>) =>
      planCard(ctx, { type, item: input, prefix: `_embedded.${type}.0`, errors, own: ['request_id'] })
    // The stage is amo's business here.
    const { status_id: _status, pipeline_id: _pipeline, ...lead } = first(inside.leads)
    const deal = plan('leads', { ...lead, pipeline_id: pipeline?.id })
    const tied = (['contacts', 'companies'] as const).map((type) => {
      const input = first(inside[type])
      if (Object.keys(input).length === 0) return undefined
      if ((inside[type] as unknown[]).length > 1) fail(errors, 'TooMany', `_embedded.${type}`)
      const ref = { type, id: Number(input.id) }
      if (input.id !== undefined) {
        hasStranger ||= !exists(world, ref)
        return { type, apply: () => ref.id, made: false }
      }
      const card = plan(type, input)
      return { type, apply: () => card.apply().id, made: true }
    })
    if (errors.length > 0) faults.push({ request_id: requestId(item, index), errors })
    return { item, index, deal, tied, uid, createdAt, pipeline, incoming, metadata }
  })
  if (faults.length > 0) return refused(faults)
  if (duplicated) return problem(400, 'Duplicated data')
  if (hasStranger) return problem(400, 'Can not found linked entities by id')

  const made = planned.map(({ item, index, deal, tied, uid, createdAt, pipeline, incoming, metadata }) => {
    const { id: leadId } = deal.apply()
    const lead = world.leads.get(leadId)!
    lead.status_id = incoming!.id
    settle(world, lead)
    const refs = tied.flatMap((one) => (one ? [{ type: one.type, id: one.apply(), made: one.made }] : []))
    for (const ref of refs) {
      addLink(world, { type: 'leads', id: lead.id }, ref)
      const contact = ref.type === 'contacts' ? world.contacts.get(ref.id) : undefined
      if (contact && ref.made) contact.is_unsorted = true
    }
    const of = (type: EntityType) => refs.filter((ref) => ref.type === type).map(({ id }) => ({ id }))
    addUnsorted(
      world,
      {
        uid,
        category,
        source_uid: String(item.source_uid),
        source_name: String(item.source_name),
        pipeline_id: pipeline!.id,
        metadata: category === 'forms' ? { visitor_uid: null, ...metadata } : metadata,
        _embedded: { leads: [{ id: lead.id }], contacts: of('contacts'), companies: of('companies') },
      },
      createdAt,
    )
    return {
      uid,
      account_id: world.account.id,
      request_id: requestId(item, index),
      // amo names no company here even when it has made one.
      _embedded: { contacts: of('contacts'), leads: [{ id: lead.id }], companies: [] },
    }
  })
  return { status: 200, list: 'unsorted', json: { _total_items: made.length, _embedded: { unsorted: made } } }
}

function view(ctx: Ctx, record: Unsorted) {
  const named = (type: EntityType) =>
    record._embedded[type].map(({ id }) => ({ id, _links: link(ctx, `${type}/${id}`) }))
  return {
    ...record,
    _links: link(ctx, `leads/unsorted/${record.uid}`),
    _embedded: { contacts: named('contacts'), leads: named('leads'), companies: named('companies') },
  }
}

export function listUnsorted(ctx: Ctx): Reply {
  return list(ctx, {
    key: 'unsorted',
    items: [...ctx.world.unsorted.values()],
    id: (record) => record.uid,
    view: (record) => view(ctx, record),
    filters: {
      uid: strings((record) => record.uid),
      category: strings((record) => record.category),
      pipeline_id: ids((record) => record.pipeline_id),
    },
    orders: { created_at: (record) => record.created_at },
    natural: () => 0,
  })
}

export function getUnsorted(ctx: Ctx): Reply {
  const record = ctx.world.unsorted.get(ctx.params[0]!)
  return record ? ok(view(ctx, record)) : NO_CONTENT
}

const notFound = () => problem(404, 'Unsorted not found')

/** `user_id` of the body: a person of the account, the key's own when not told. */
function chosenUser(ctx: Ctx, body: Record<string, unknown>, errors: FieldError[]): number {
  const id = body.user_id ?? ctx.world.account.current_user_id
  if (!isInt(id) || !ctx.world.users.has(id)) {
    fail(errors, 'NotSupportedChoice', 'user_id')
    return 0
  }
  return id
}

function handled(ctx: Ctx, record: Unsorted) {
  const contacts = record._embedded.contacts.map(({ id }) => ({ id, is_deleted: false, is_unsorted: false }))
  return ok({
    uid: record.uid,
    pipeline_id: record.pipeline_id,
    category: record.category,
    created_at: record.created_at,
    _embedded: {
      leads: record._embedded.leads,
      contacts,
      companies: record._embedded.companies.map(({ id }) => ({ id, is_deleted: false })),
    },
  })
}

export function acceptUnsorted(ctx: Ctx): Reply {
  const { world, now } = ctx
  const record = world.unsorted.get(ctx.params[0]!)
  if (!record) return notFound()
  const lead = world.leads.get(record._embedded.leads[0]!.id)!
  const body = isObject(ctx.body) ? ctx.body : {}
  const errors: FieldError[] = []
  const user = chosenUser(ctx, body, errors)
  const statusId = Number(body.status_id ?? firstStatus(world.pipelines.get(record.pipeline_id)!).id)
  /* A stage of another pipeline takes the deal there. 142 and 143 are in each: the request's own goes first. */
  const pipeline_id = [record.pipeline_id, ...world.pipelines.keys()].find((id) => statusOf(world, id, statusId))
  const status = pipeline_id === undefined ? undefined : statusOf(world, pipeline_id, statusId)
  if (!status || status.type === 1) fail(errors, 'NotSupportedChoice', 'status_id')
  if (errors.length > 0) return refused([{ request_id: '0', errors }])

  const before = { id: lead.status_id, pipeline_id: lead.pipeline_id }
  Object.assign(lead, {
    status_id: status!.id,
    pipeline_id,
    responsible_user_id: user,
    updated_at: now,
    updated_by: 0,
  })
  settle(world, lead)
  dropUnsorted(world, lead.id)
  emit(world, 'lead_status_changed', { type: 'leads', id: lead.id }, now, {
    before: [{ lead_status: before }],
    after: [{ lead_status: { id: lead.status_id, pipeline_id: lead.pipeline_id } }],
  })
  return handled(ctx, record)
}

export function declineUnsorted(ctx: Ctx): Reply {
  const { world, now } = ctx
  const record = world.unsorted.get(ctx.params[0]!)
  if (!record) return notFound()
  const errors: FieldError[] = []
  chosenUser(ctx, isObject(ctx.body) ? ctx.body : {}, errors)
  if (errors.length > 0) return refused([{ request_id: '0', errors }])
  const lead = world.leads.get(record._embedded.leads[0]!.id)!
  Object.assign(lead, { is_deleted: true, updated_at: now, updated_by: 0 })
  dropUnsorted(world, lead.id)
  emit(world, 'lead_deleted', { type: 'leads', id: lead.id }, now)
  return handled(ctx, record)
}

/** Only a request from a chat can be tied to a deal that is already there. */
export function linkUnsorted(ctx: Ctx): Reply {
  const { world, now } = ctx
  const record = world.unsorted.get(ctx.params[0]!)
  if (!record) return notFound()
  if (record.category !== 'chats') return problem(400, 'Unable to link an unsorted lead of this category')
  const body = isObject(ctx.body) ? ctx.body : {}
  const target = isObject(body.link) ? body.link : {}
  const errors: FieldError[] = []
  chosenUser(ctx, body, errors)
  if (target.entity_type !== 'leads') fail(errors, 'NotSupportedChoice', 'link.entity_type')
  if (!isInt(target.entity_id) || !exists(world, { type: 'leads', id: target.entity_id }))
    mistyped(errors, 'link.entity_id', 'int')
  if (errors.length > 0) return refused([{ request_id: '0', errors }])

  const own = world.leads.get(record._embedded.leads[0]!.id)!
  const id = target.entity_id as number
  for (const contact of record._embedded.contacts)
    addLink(world, { type: 'leads', id }, { type: 'contacts', id: contact.id })
  own.is_deleted = true
  dropUnsorted(world, own.id)
  return ok({
    uid: record.uid,
    _embedded: {
      leads: [{ id }],
      contacts: record._embedded.contacts.map((contact) => ({
        id: contact.id,
        updated_at: now,
        is_deleted: false,
        is_unsorted: false,
      })),
    },
  })
}
