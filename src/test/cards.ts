// Deals, contacts and companies.

import { customFields } from './card-pages.ts'
import { watchCard } from './changes.ts'
import { ids, list, matches, moment, range, readFilters, statuses, strings, type Filter } from './list.ts'
import {
  type Ctx,
  fail,
  type FieldError,
  isInt,
  isObject,
  type ItemErrors,
  type Kind,
  link,
  mistyped,
  NO_CONTENT,
  ok,
  problem,
  refused,
  type Reply,
  requestId,
  searchOf,
  withs,
} from './reply.ts'
import { fieldsOf } from './stock.ts'
import type { Card, Contact, EntityType, Lead, Tag, World } from './types.ts'
import { cutShort, dropped, fullName, phpTrim, tooLong, writeFields } from './values.ts'
import {
  addLink,
  addUnsorted,
  blank,
  CLOSED_STATUSES,
  dropUnsorted,
  emit,
  exists,
  firstStatus,
  isIncoming,
  linksOf,
  locate,
  nextId,
  settle,
  tagList,
  tagOf,
  unnamed,
  type Ref,
} from './world.ts'

export const ONE: Record<EntityType, string> = { leads: 'Lead', contacts: 'Contact', companies: 'Company' }

const WITH: Record<EntityType, string[]> = {
  leads: [
    'contacts',
    'only_deleted',
    'loss_reason',
    'is_price_modified_by_robot',
    'catalog_elements',
    'source_id',
    'source',
  ],
  contacts: ['leads', 'catalog_elements', 'only_deleted', 'customers'],
  companies: ['leads', 'contacts', 'catalog_elements', 'only_deleted', 'customers'],
}

/** Maps of the three kinds, seen as one. */
export const cardsOf = (ctx: Ctx, type: EntityType): Map<number, Card> => ctx.world[type]

function closestTask(ctx: Ctx, type: EntityType, id: number): number | null {
  let closest: number | null = null
  for (const task of ctx.world.tasks.values()) {
    if (task.entity_type !== type || task.entity_id !== id || task.is_completed) continue
    if (closest === null || task.complete_till < closest) closest = task.complete_till
  }
  return closest
}

export const priceOfList = (world: World, catalog: number) =>
  fieldsOf(world, catalog).find((one) => one.code === 'PRICE')?.id

/** The `_embedded` of an entity: its tags, the company, and what was asked for. */
function embedded(ctx: Ctx, type: EntityType, card: Card, asked: Set<string>): Record<string, unknown> {
  const tied = linksOf(ctx.world, { type, id: card.id }).filter((one) => exists(ctx.world, one))
  const of = (other: EntityType) => tied.filter((one) => one.type === other)
  const named = ({ type: other, id }: Ref) => ({ id, _links: link(ctx, `${other}/${id}`) })
  const result: Record<string, unknown> = {
    tags: card._embedded.tags.map((tag) => ({ ...tag, color: tag.color ?? null })),
  }
  if (type !== 'companies') result.companies = of('companies').map(named)
  if (asked.has('contacts') && type !== 'contacts')
    result.contacts = of('contacts').map((one) =>
      type === 'leads' ? { ...named(one), is_main: one.metadata?.main_contact ?? false } : named(one),
    )
  if (asked.has('leads') && type !== 'leads') {
    let leads = of('leads')
    // A company names a deal twice when the deal is tied to it and to one of its contacts.
    if (type === 'companies') {
      const throughContacts = new Set(
        of('contacts').flatMap((contact) => linksOf(ctx.world, contact).map((one) => `${one.type}:${one.id}`)),
      )
      leads = leads.flatMap((one) => (throughContacts.has(`leads:${one.id}`) ? [one, one] : [one]))
    }
    result.leads = leads.map(named)
  }
  if (asked.has('loss_reason')) {
    const reason = ctx.world.lossReasons.get((card as Lead).loss_reason_id ?? 0)
    result.loss_reason = reason ? [reason] : []
  }
  if (asked.has('catalog_elements')) {
    result.catalog_elements = ctx.world.elementLinks
      .filter((one) => one.entity_type === type && one.entity_id === card.id)
      .filter((one) => ctx.world.catalogElements.has(one.element_id))
      .map(({ element_id, catalog_id, quantity, price_id }) => ({
        id: element_id,
        /* A tie that names no price of its own goes by the price of the list. */
        metadata: { quantity, catalog_id, price_id: price_id ?? priceOfList(ctx.world, catalog_id) },
        account_id: ctx.world.account.id,
      }))
  }
  // An account without buyers still answers with their empty list.
  if (asked.has('customers') && type !== 'leads')
    result.customers = ctx.world.customerLinks
      .filter((one) => one.to_entity_type === type && one.to_entity_id === card.id)
      .map((one) => ({ id: one.customer_id }))
  const source = asked.has('source') ? ctx.world.sources.get((card as Lead).source_id ?? 0) : undefined
  if (source) result.source = { id: source.id, name: source.name }
  return result
}

function view(ctx: Ctx, type: EntityType, card: Card, asked: Set<string>) {
  const { _embedded, ...record } = card
  return {
    ...record,
    ...(type === 'leads'
      ? { price_with_minor_units: (card as Lead).price, score: null, labor_cost: 0, is_price_computed: false }
      : {}),
    ...(asked.has('source_id') ? { source_id: (card as Lead).source_id ?? null } : {}),
    ...(asked.has('is_price_modified_by_robot') ? { is_price_modified_by_robot: false } : {}),
    closest_task_at: closestTask(ctx, type, card.id),
    _links: link(ctx, `${type}/${card.id}`),
    _embedded: embedded(ctx, type, card, asked),
  }
}

/** An element of the bin keeps nothing but its id; a deal also the moment of its removal and who did it. */
function binned(ctx: Ctx, type: EntityType, card: Card) {
  if (ctx.wholeBin) return { ...view(ctx, type, card, new Set()), is_deleted: false }
  const gone = {
    ...view(ctx, type, card, new Set()),
    name: null,
    responsible_user_id: null,
    group_id: null,
    created_by: null,
    created_at: null,
    closest_task_at: null,
    custom_fields_values: null,
  }
  if (type === 'leads') {
    const updated_by = ctx.world.account.current_user_id
    const money = { price: null, price_with_minor_units: null, closed_at: null }
    return { ...gone, ...money, status_id: null, pipeline_id: null, updated_by }
  }
  const person = type === 'contacts' ? { first_name: null, last_name: null, is_unsorted: false } : {}
  return { ...gone, ...person, updated_by: null, updated_at: null }
}

function filtersOf(ctx: Ctx, type: EntityType): Record<string, Filter<Card>> {
  const time = (of: (card: Card) => number | null) =>
    range<Card>((card) => {
      const value = of(card)
      return value === null ? null : moment(value, card.id)
    })
  const name = strings<Card>((card) => card.name.toLowerCase())
  const common: Record<string, Filter<Card>> = {
    id: ids((card) => card.id),
    // The whole name, whatever its case.
    name: (parts) => name(parts.map((part) => ({ ...part, value: part.value.toLowerCase() }))),
    custom_fields_values: customFields(ctx.world.fields[type]),
    created_by: ids((card) => card.created_by),
    updated_by: ids((card) => card.updated_by),
    responsible_user_id: ids((card) => card.responsible_user_id),
    created_at: time((card) => card.created_at),
    updated_at: time((card) => card.updated_at),
    closest_task_at: time((card) => closestTask(ctx, type, card.id)),
  }
  if (type !== 'leads') return common
  const lead = (card: Card) => card as Lead
  return {
    ...common,
    price: range((card) => lead(card).price),
    closed_at: time((card) => lead(card).closed_at),
    pipeline_id: ids((card) => lead(card).pipeline_id),
    statuses: statuses(lead),
  }
}

export function listCards(ctx: Ctx): Reply {
  const type = ctx.params[0] as EntityType
  const asked = withs(ctx, WITH[type])
  const deleted = asked.has('only_deleted')
  // The one filter of a paid package: without it amo refuses, the others it takes from anybody.
  const byFields = [...ctx.query.keys()].some((key) => key.startsWith('filter[custom_fields_values]'))
  if (byFields && !ctx.world.account.is_api_filter_enabled) return problem(400, 'Invalid filter for current account')
  let items = [...cardsOf(ctx, type).values()].filter((card) => card.is_deleted === deleted)
  // A list of deals leaves the incoming requests out unless they are asked for by id or by their stage.
  const filters = ctx.noFilters ? undefined : readFilters(ctx.query)
  if (type === 'leads' && !deleted && !filters?.has('id') && !filters?.has('statuses'))
    items = items.filter((card) => !isIncoming(ctx.world, card as Lead))
  const query = searchOf(ctx)
  // Two or three characters find nothing.
  if (query) items = Array.from(query).length < 3 ? [] : items.filter((card) => matches(card, query))
  return list(ctx, {
    key: type,
    items,
    id: (card) => card.id,
    view: (card) => (deleted ? binned(ctx, type, card) : view(ctx, type, card, asked)),
    filters: filtersOf(ctx, type),
    orders: {
      id: (card) => card.id,
      updated_at: (card) => card.updated_at,
      ...(type === 'leads' ? { created_at: (card: Card) => card.created_at } : {}),
    },
    // Not asked in any order cards come by their last change, the oldest first.
    natural: (a, b) => a.updated_at - b.updated_at || a.id - b.id,
    isCutById: query !== '' && type !== 'leads',
    params: ['with', 'query'],
  })
}

export function getCard(ctx: Ctx): Reply {
  const type = ctx.params[0] as EntityType
  const asked = withs(ctx, WITH[type])
  const card = cardsOf(ctx, type).get(Number(ctx.params[1]))
  return card && !card.is_deleted ? ok(view(ctx, type, card, asked)) : NO_CONTENT
}

const EMBEDDED: Record<EntityType, string[]> = {
  leads: ['tags', 'contacts', 'companies'],
  contacts: ['tags', 'companies'],
  companies: ['tags'],
}

export interface Planned {
  /** Does the write; nothing of the world is touched before. */
  apply: () => Card
}

interface Plan {
  type: EntityType
  current?: Card
  item: Record<string, unknown>
  /** The path of the item inside the body, for errors and for what is swallowed. */
  prefix: string
  errors: FieldError[]
  /** Keys that the address reads by itself. */
  own?: string[]
}

function planTags(ctx: Ctx, { type, current, item, errors }: Plan, at: (key: string) => string): () => Tag[] {
  const inside = isObject(item._embedded) ? item._embedded.tags : undefined
  const changes: { wanted: unknown; path: string; remove: boolean }[] = []
  const collect = (input: unknown, path: string, remove: boolean) => {
    if (input === undefined || input === null) return
    if (!Array.isArray(input)) mistyped(errors, path, 'array')
    else for (const [index, wanted] of input.entries()) changes.push({ wanted, path: `${path}.${index}`, remove })
  }
  collect(inside, at('_embedded.tags'), false)
  collect(item.tags_to_add, at('tags_to_add'), false)
  collect(item.tags_to_delete, at('tags_to_delete'), true)

  const planned = changes.map(({ wanted, path, remove }) => {
    const name = isObject(wanted) && typeof wanted.name === 'string' ? dropped(wanted.name) : undefined
    const id = isObject(wanted) && isInt(wanted.id) ? wanted.id : undefined
    if (name === undefined && id === undefined) fail(errors, 'FieldMissing', `${path}.name`)
    else if (name === undefined && !ctx.world.tags[tagList(type)].some((tag) => tag.id === id))
      fail(errors, 'NotSupportedChoice', `${path}.id`)
    return { wanted: name === undefined ? { id } : { name }, remove }
  })

  return () => {
    let tags = inside === undefined ? (current?._embedded.tags ?? []) : []
    for (const { wanted, remove } of planned) {
      if (remove)
        tags = tags.filter((tag) => (wanted.name === undefined ? tag.id !== wanted.id : tag.name !== wanted.name))
      else {
        const tag = tagOf(ctx.world, type, wanted)
        if (tag && !tags.includes(tag)) tags = [...tags, tag]
      }
    }
    return tags
  }
}

/** Entities named in `_embedded` of a new one. One that does not exist is left out without a word. */
function planLinks(ctx: Ctx, { item, prefix }: Plan, other: EntityType): { ref: Ref; isMain?: boolean }[] {
  const input = isObject(item._embedded) ? item._embedded[other] : undefined
  if (!Array.isArray(input)) return []
  const found: { ref: Ref; isMain?: boolean }[] = []
  for (const [index, one] of input.entries()) {
    const ref = { type: other, id: isObject(one) && isInt(one.id) ? one.id : 0 }
    if (!exists(ctx.world, ref)) ctx.ignore(`${prefix && `${prefix}.`}_embedded.${other}.${index}`)
    else found.push({ ref, isMain: isObject(one) && typeof one.is_main === 'boolean' ? one.is_main : undefined })
  }
  return found
}

/** Checks a write of one entity; amo does all of an array or nothing, so nothing is done until every plan is good. */
export function planCard(ctx: Ctx, plan: Plan): Planned {
  const { world, now } = ctx
  const { type, current, item, prefix, errors, own = [] } = plan
  const at = (key: string) => (prefix ? `${prefix}.${key}` : key)
  const lead = type === 'leads'
  const patch: Record<string, unknown> = {}

  for (const [key, value] of Object.entries(item)) {
    const take = (good: boolean, kind: Kind) => {
      if (good) patch[key] = value
      else mistyped(errors, at(key), kind)
    }
    const choose = (good: boolean) => {
      if (good) patch[key] = value
      else fail(errors, 'NotSupportedChoice', at(key))
    }
    if (key === 'name' || (type === 'contacts' && (key === 'first_name' || key === 'last_name'))) {
      if (value === null) fail(errors, 'NotNullable', at(key))
      else if (typeof value !== 'string') mistyped(errors, at(key), 'string')
      else {
        // The spaces around go first; then a deal's name and the parts of a person's end at a four-byte character, the
        // other names lose it and are trimmed once more.
        const given = phpTrim(value)
        const text = lead || key !== 'name' ? cutShort(given) : phpTrim(dropped(given))
        patch[key] = tooLong(text, 255) ? Array.from(text).slice(0, 255).join('') : text
      }
    } else if (lead && key === 'price') {
      if (value === null) fail(errors, 'NotNullable', at(key))
      if (isInt(value) && value < 0) fail(errors, 'TooLow', at(key))
      else take(isInt(value), 'int')
    } else if (key === 'responsible_user_id') {
      if (!isInt(value)) take(false, 'int')
      else choose(world.users.has(value))
    } else if (key === 'created_by' || key === 'updated_by') {
      if (!isInt(value)) take(false, 'int')
      else choose(value === 0 || world.users.has(value))
    } else if (key === 'created_at' || key === 'updated_at') take(isInt(value), 'int')
    else if (lead && key === 'closed_at') take(value === null || isInt(value), 'int')
    else if (lead && key === 'loss_reason_id') {
      if (value !== null && !isInt(value)) take(false, 'int')
      else choose(value === null || world.lossReasons.has(value))
    } else if (lead && (key === 'status_id' || key === 'pipeline_id')) take(isInt(value), 'int')
    else if (key === '_embedded') {
      if (!isObject(value)) take(false, 'array')
      else
        for (const inner of Object.keys(value)) {
          const allowed = current ? inner === 'tags' : EMBEDDED[type].includes(inner)
          if (!allowed) ctx.ignore(at(`_embedded.${inner}`))
        }
    } else if (!['custom_fields_values', 'tags_to_add', 'tags_to_delete', ...own].includes(key)) ctx.ignore(at(key))
  }

  const incoming = lead && current !== undefined && isIncoming(world, current as Lead)
  let place: { pipeline_id: number; status_id: number } | undefined
  if (lead && (!current || incoming || patch.status_id !== undefined || patch.pipeline_id !== undefined)) {
    const found = locate(
      world,
      patch.pipeline_id as number | undefined,
      patch.status_id as number | undefined,
      current as Lead | undefined,
    )
    if (typeof found === 'string') fail(errors, 'NotSupportedChoice', at(found))
    else if (patch.status_id !== undefined && found.status.type === 1)
      fail(errors, 'NotSupportedChoice', at('status_id'))
    else {
      // Any write to an incoming request accepts it: the deal leaves for the first ordinary stage.
      const status = found.status.type === 1 ? firstStatus(found.pipeline) : found.status
      place = { pipeline_id: found.pipeline.id, status_id: status.id }
    }
  }

  const fields = writeFields(
    world.fields[type],
    world.account.datetime_settings.timezone!,
    current?.custom_fields_values ?? null,
    item.custom_fields_values,
    at('custom_fields_values'),
    errors,
    world.drive,
  )
  const tags = planTags(ctx, plan, at)
  const ties = current
    ? []
    : EMBEDDED[type].filter((other) => other !== 'tags').flatMap((other) => planLinks(ctx, plan, other as EntityType))

  return {
    apply: () => {
      const user = world.account.current_user_id
      const id = current?.id ?? nextId(world, world[type])
      const tell = watchCard(world, { type, id }, now)
      const card = current ?? blank(world, type, id, (patch.created_at as number) ?? now)
      const before = current && lead ? { id: (card as Lead).status_id, pipeline_id: (card as Lead).pipeline_id } : null
      const person = current as Contact | undefined
      const whole = person && fullName(person.first_name, person.last_name)
      if (incoming) card.responsible_user_id = user
      Object.assign(card, patch, place)
      card.custom_fields_values = fields
      card._embedded.tags = tags()
      /* A deal takes no `updated_at` of the writer; a contact keeps one it is born with. */
      card.updated_at = current || lead ? now : ((patch.updated_at as number) ?? now)
      card.updated_by = (patch.updated_by as number) ?? 0
      if (lead) card.name ||= unnamed(id)
      if (type === 'contacts') {
        const contact = card as Contact
        if (current && (patch.first_name !== undefined || patch.last_name !== undefined)) {
          // One part is taken for the whole: the other is emptied, and `name` beside them is forgotten.
          contact.first_name = (patch.first_name as string | undefined) ?? ''
          contact.last_name = (patch.last_name as string | undefined) ?? ''
          contact.name = fullName(contact.first_name, contact.last_name)
        } else if (current && patch.name !== undefined && patch.name !== whole) {
          // Another name empties the parts.
          contact.first_name = ''
          contact.last_name = ''
        }
        // Made of the parts as they were sent: what cuts a part only drops a character from the name.
        contact.name ||= dropped(fullName(item.first_name, item.last_name))
        if (current) contact.is_unsorted = false
      }
      cardsOf(ctx, type).set(id, card)

      const ref = { type, id }
      if (!current) emit(world, `${ONE[type].toLowerCase()}_added`, ref, card.created_at)
      if (lead) {
        const deal = card as Lead
        const closed = CLOSED_STATUSES.includes(deal.status_id)
        if (patch.closed_at === undefined) deal.closed_at = closed ? (deal.closed_at ?? now) : null
        if (before && (before.id !== deal.status_id || before.pipeline_id !== deal.pipeline_id))
          emit(world, 'lead_status_changed', ref, now, {
            before: [{ lead_status: before }],
            after: [{ lead_status: { id: deal.status_id, pipeline_id: deal.pipeline_id } }],
          })
        if (incoming) dropUnsorted(world, id)
        settle(world, deal)
      }
      for (const { ref: other, isMain } of ties) addLink(world, ref, other, isMain)
      tell()
      return card
    },
  }
}

/** What amo says of a list longer than it takes, two spaces and all. */
const tooMany = (most: number) => problem(400, `Request data  should contain ${most} elements or less`)

/** A batch is an array of objects; anything else is not a request at all. */
export function batch(ctx: Ctx): Record<string, unknown>[] | undefined {
  return Array.isArray(ctx.body) && ctx.body.length > 0 && ctx.body.every(isObject) ? ctx.body : undefined
}

/** What amo says about a body that is not what the address takes. */
export function badBody({ body }: Ctx): Reply {
  if (body === undefined || (Array.isArray(body) && body.length === 0))
    return problem(400, 'Request data can not be empty')
  if (Array.isArray(body)) return problem(400, 'Invalid request data')
  const errors: FieldError[] = []
  mistyped(errors, isObject(body) ? (Object.keys(body)[0] ?? '') : '', 'array')
  return refused([{ request_id: '0', errors }])
}

export function createCards(ctx: Ctx): Reply {
  const type = ctx.params[0] as EntityType
  const items = batch(ctx)
  if (!items) return badBody(ctx)
  if (items.length > 250) return tooMany(250)
  const faults: ItemErrors[] = []
  const planned = items.map((item, index) => {
    const errors: FieldError[] = []
    const plan = planCard(ctx, { type, item, prefix: '', errors, own: ['request_id'] })
    if (errors.length > 0) faults.push({ request_id: requestId(item, index), errors })
    return plan
  })
  if (faults.length > 0) return refused(faults)
  const created = planned.map((plan, index) => {
    const { id } = plan.apply()
    return {
      id,
      ...(type === 'leads' ? {} : { is_deleted: false }),
      ...(type === 'contacts' ? { is_unsorted: false } : {}),
      request_id: requestId(items[index], index),
      _links: link(ctx, `${type}/${id}`),
    }
  })
  return { status: 200, list: type, json: { _links: link(ctx, type), _embedded: { [type]: created } } }
}

/** What a PATCH answers about one entity. */
function patched(ctx: Ctx, type: EntityType, card: Card) {
  const { id, name, updated_at } = card
  const _links = link(ctx, `${type}/${id}`)
  if (type === 'leads') return { id, updated_at, _links }
  const person = type === 'contacts' ? { is_unsorted: (card as Contact).is_unsorted } : {}
  return { id, name, updated_at, is_deleted: false, ...person, _links }
}

/** amo answers a write to an entity it does not have with its own shape, not with 404. */
function missing(what: string, lost: unknown[]): Reply {
  return problem(400, 'Invalid request body', {
    errors: Object.fromEntries(lost.map((id) => [String(id), `${what} not found`])),
  })
}

export function updateCards(ctx: Ctx): Reply {
  const type = ctx.params[0] as EntityType
  const single = ctx.params[1] !== undefined
  const items = single ? (isObject(ctx.body) ? [ctx.body] : undefined) : batch(ctx)
  if (!items) return badBody(ctx)
  if (items.length > 250) return tooMany(250)
  const wanted = items.map((item) => (single ? Number(ctx.params[1]) : item.id))
  const cards = wanted.map((id) => cardsOf(ctx, type).get(id as number))
  const lost = wanted.filter((_, index) => !cards[index] || cards[index].is_deleted)

  const faults: ItemErrors[] = []
  const planned = items.flatMap((item, index) => {
    const errors: FieldError[] = []
    const current = cards[index]
    if (!current || current.is_deleted) return []
    const plan = planCard(ctx, { type, current, item, prefix: '', errors, own: ['id', 'request_id'] })
    if (errors.length > 0) faults.push({ request_id: requestId(item, index), errors })
    return [plan]
  })
  // A wrong value writes nothing. One that is not there refuses the whole request, **and the others are written**.
  if (faults.length > 0) return refused(faults)
  // One card named twice is written twice and answered once.
  const updated = new Map(planned.map((plan) => plan.apply()).map((card) => [card.id, patched(ctx, type, card)]))
  // amo calls a company that is not there a contact.
  if (lost.length > 0) return missing(type === 'leads' ? 'Lead' : 'Contact', lost)
  const answers = [...updated.values()]
  if (single) return ok(answers[0])
  return { status: 200, list: type, json: { _links: link(ctx, type), _embedded: { [type]: answers } } }
}

const REQUIRED_METADATA: Record<string, string[]> = {
  forms: ['form_id', 'form_name', 'form_page', 'form_sent_at'],
  sip: ['uniq', 'link'],
}
const FIELDS_AT_ONCE = 40

/** What makes a complex creation an incoming request. */
function planMetadata(input: unknown, errors: FieldError[]) {
  if (input === undefined) return undefined
  const path = '_embedded.metadata'
  const metadata = isObject(input) ? input : {}
  const { category, ...rest } = metadata
  if (category === 'forms' || category === 'sip') {
    for (const key of REQUIRED_METADATA[category]!)
      if (metadata[key] === undefined) fail(errors, 'FieldMissing', `${path}.${key}`)
    return { category: category === 'forms' ? ('forms' as const) : ('sip' as const), metadata: rest }
  }
  fail(errors, category === undefined ? 'FieldMissing' : 'NotSupportedChoice', `${path}.category`)
  return undefined
}

/** The source of this integration that a request names; one amo does not know is left out without a word. */
function planSource(ctx: Ctx, input: unknown, errors: FieldError[]): number | undefined {
  if (!isObject(input)) return undefined
  if (input.type !== undefined && input.type !== 'widget') fail(errors, 'NotSupportedChoice', '_embedded.source.type')
  const known = [...ctx.world.sources.values()].find(({ external_id }) => external_id === String(input.external_id))
  if (!known) ctx.ignore('_embedded.source')
  return known?.id
}

function tooManyFields(item: Record<string, unknown>, path: string, errors: FieldError[]): void {
  const { custom_fields_values: values } = item
  if (!Array.isArray(values) || values.length <= FIELDS_AT_ONCE) return
  const detail = `This collection should contain ${FIELDS_AT_ONCE} elements or less.`
  errors.push({ code: 'TooMany', path: `${path}custom_fields_values`, detail })
}

/** A deal with its contact and its company at once. */
export function createComplex(ctx: Ctx): Reply {
  const items = batch(ctx)
  if (!items) return badBody(ctx)
  if (items.length > 50) return tooMany(50)
  const faults: ItemErrors[] = []
  const planned = items.map((item, index) => {
    const errors: FieldError[] = []
    const inside = isObject(item._embedded) ? item._embedded : {}
    const { contacts, companies, metadata, source, ...rest } = inside
    const incoming = planMetadata(metadata, errors)
    const sourceId = planSource(ctx, source, errors)
    tooManyFields(item, '', errors)
    const tied = (['contacts', 'companies'] as const).map((type) => {
      const input = type === 'contacts' ? contacts : companies
      if (input === undefined) return undefined
      const path = `_embedded.${type}`
      if (!Array.isArray(input) || input.length > 1 || !input.every(isObject)) {
        if (Array.isArray(input) && input.length > 1)
          errors.push({ code: 'TooMany', path, detail: 'This collection should contain 1 element or less.' })
        else mistyped(errors, path, 'array')
        return undefined
      }
      const one = input[0]
      if (!one) return undefined
      if (one.id !== undefined) {
        const ref = { type, id: Number(one.id) }
        if (exists(ctx.world, ref)) return { type, named: ref.id, apply: () => ref.id }
        ctx.ignore(`${path}.0`)
        return { type, named: ref.id, apply: () => undefined }
      }
      tooManyFields(one, `${path}.0.`, errors)
      const plan = planCard(ctx, { type, item: one, prefix: `${path}.0`, errors, own: ['request_id'] })
      return { type, named: undefined, apply: () => plan.apply().id }
    })
    // Where the request goes among the incoming ones, the stage it names is not looked at.
    const { status_id, ...own } = item
    const deal = incoming ? own : { ...own, ...(status_id !== undefined && { status_id }) }
    const lead = planCard(ctx, {
      type: 'leads',
      item: { ...deal, _embedded: rest },
      prefix: '',
      errors,
      own: ['request_id'],
    })
    if (errors.length > 0) faults.push({ request_id: requestId(item, index), errors })
    return { lead, tied, incoming, sourceId }
  })
  if (faults.length > 0) return refused(faults)

  /* The contact amo names for a deal is that of the last new one up to it; before the first new one it is the one the
     last element of the request names by id, if it does. A company it names only when it has made it. */
  let named = planned.at(-1)?.tied[0]?.named ?? null
  const answer = planned.map(({ lead, tied, incoming, sourceId }, index) => {
    const [contact, company] = tied.map((one) => {
      const id = one?.apply()
      return id === undefined ? undefined : { type: one!.type, id }
    })
    const { id } = lead.apply()
    const deal = ctx.world.leads.get(id)!
    if (sourceId !== undefined) deal.source_id = sourceId
    if (contact) addLink(ctx.world, { type: 'leads', id }, contact, true)
    if (company) addLink(ctx.world, { type: 'leads', id }, company)
    if (contact && company) addLink(ctx.world, contact, company)
    if (incoming) {
      const stage = ctx.world.pipelines.get(deal.pipeline_id)!._embedded.statuses.find(({ type }) => type === 1)!
      deal.status_id = stage.id
      settle(ctx.world, deal)
      if (contact && tied[0]?.named === undefined) ctx.world.contacts.get(contact.id)!.is_unsorted = true
      addUnsorted(
        ctx.world,
        {
          category: incoming.category,
          source_name: null,
          source_uid: null,
          pipeline_id: deal.pipeline_id,
          metadata: incoming.metadata,
          _embedded: {
            leads: [{ id }],
            contacts: contact ? [{ id: contact.id }] : [],
            companies: company ? [{ id: company.id }] : [],
          },
        },
        ctx.now,
      )
    }
    if (tied[0] && tied[0].named === undefined) named = contact!.id
    return {
      id,
      contact_id: named,
      company_id: tied[1] && tied[1].named === undefined ? company!.id : null,
      request_id: [requestId(items[index], index)],
      merged: false,
    }
  })
  return { status: 200, type: 'application/json', raw: JSON.stringify(answer) }
}
