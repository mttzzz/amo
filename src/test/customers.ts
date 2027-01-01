// Buyers: their mode, purchases, bonus points, statuses, segments and ties. What amo answers while buyers are off is as
// odd as on a live account: some addresses refuse, some are silent, some even write (docs/facts.md).

import { customFields } from './card-pages.ts'
import { badBody, batch } from './cards.ts'
import { ids, list, range, readFilters, type Filter } from './list.ts'
import {
  type Ctx,
  fail,
  type FieldError,
  isInt,
  isObject,
  type ItemErrors,
  link,
  mistyped,
  NO_CONTENT,
  ok,
  overlong,
  problem,
  refused,
  type Reply,
  requestId,
  searchOf,
  withs,
} from './reply.ts'
import {
  addDefaultStatuses,
  addPaidInvoice,
  ensureSystemLists,
  fieldsOf,
  filled,
  firstStage,
  ofType,
  pointsField,
  statusOfType,
  takeId,
} from './stock.ts'
import type { Customer, CustomerStatus, CustomFieldValue, Segment, Tag, Transaction, World } from './types.ts'
import { cutShort, dropped, phpTrim, writeFields } from './values.ts'

const AT_ONCE = 250
const TOO_MANY = `Request data  should contain ${AT_ONCE} elements or less`
const MODES = new Set(['segments', 'periodicity'])

const isOn = (world: World) => MODES.has(world.account.customers_mode)
/* What amo says while buyers are off, by the address. */
const off = () => problem(400, 'Error 426.')
const disabled = () => problem(422, 'Customers disabled')
const asList = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])
const lost = (id: number | string) => ({ id, code: 404, message: 'Error 282.', request_id: id })
const invalidBody = (errors: unknown) => problem(400, 'Invalid request body', { errors })
const missingFields = (errors: FieldError[], item: Record<string, unknown>, keys: string[]) => {
  for (const key of keys) if (item[key] === undefined) fail(errors, 'FieldMissing', key)
}
/** A whole number that is not below nought. */
function whole(errors: FieldError[], value: unknown, path: string): void {
  if (!isInt(value)) mistyped(errors, path, 'int')
  else if (value < 0) errors.push({ code: 'TooLow', path, detail: 'This value should be greater than or equal to 0.' })
}

export function setMode(ctx: Ctx): Reply {
  const { world, body, now } = ctx
  if (!isObject(body)) return badBody(ctx)
  const errors: FieldError[] = []
  missingFields(errors, body, ['mode', 'is_enabled'])
  const mode = typeof body.mode === 'string' && MODES.has(body.mode) ? body.mode : undefined
  if (body.mode !== undefined && mode === undefined) fail(errors, 'NotSupportedChoice', 'mode')
  if (errors.length > 0 || mode === undefined) return refused([{ request_id: '0', errors }])
  world.account.customers_mode = body.is_enabled ? mode : 'disabled'
  if (body.is_enabled) {
    ensureSystemLists(world, now)
    addDefaultStatuses(world)
  }
  return ok({ mode, is_enabled: Boolean(body.is_enabled) })
}

/* BUYERS. */

const purchasesOf = (world: World, id: number) =>
  [...world.transactions.values()].filter((one) => one.customer_id === id)

/** The soonest task of a buyer that is not done. */
function closestTask(world: World, id: number): number | null {
  let soonest: number | null = null
  for (const task of world.tasks.values()) {
    if (task.entity_type !== 'customers' || task.entity_id !== id || task.is_completed) continue
    if (soonest === null || task.complete_till < soonest) soonest = task.complete_till
  }
  return soonest
}

const linksOfBuyer = (world: World, id: number) => world.customerLinks.filter((one) => one.customer_id === id)

function customerView(ctx: Ctx, customer: Customer, asked: ReadonlySet<string>) {
  const { world } = ctx
  const { _embedded, custom_fields_values: values, points, ...rest } = customer
  const purchases = purchasesOf(world, customer.id)
  const sum = purchases.reduce((total, one) => total + one.price, 0)
  const bought = purchases.length > 0
  const average = bought ? Math.trunc(sum / purchases.length) : null
  const kept = points === null ? values : [...(values ?? []), filled(pointsField(world), [{ value: String(points) }])]
  const ties = linksOfBuyer(world, customer.id)
  const tied = (type: string) => ties.filter((one) => one.to_entity_type === type)
  return {
    ...rest,
    next_price_with_minor_units: rest.next_price,
    closest_task_at: closestTask(world, customer.id),
    custom_fields_values: kept,
    ltv: bought ? sum : null,
    ltv_with_minor_units: bought ? sum : null,
    purchases_count: bought ? purchases.length : null,
    average_check: average,
    average_check_with_minor_units: average,
    labor_cost: 0,
    _links: link(ctx, `customers/${customer.id}`),
    _embedded: {
      segments: _embedded.segments,
      tags: _embedded.tags.map(({ id, name }) => ({ id, name, color: null })),
      ...(asked.has('catalog_elements') && {
        catalog_elements: tied('catalog_elements').map(({ to_entity_id, metadata }) => ({
          id: to_entity_id,
          metadata,
        })),
      }),
      ...(asked.has('companies') && { companies: tied('companies').map(({ to_entity_id }) => ({ id: to_entity_id })) }),
      ...(asked.has('contacts') && {
        contacts: tied('contacts').map(({ to_entity_id, metadata }) => ({
          id: to_entity_id,
          is_main: metadata?.is_main === true,
        })),
      }),
    },
  }
}

const writtenView = (ctx: Ctx, customer: Customer, request: string) => ({
  id: customer.id,
  name: customer.name,
  ...(isOn(ctx.world) && { status_id: customer.status_id }),
  created_by: customer.created_by,
  updated_by: customer.updated_by,
  created_at: customer.created_at,
  updated_at: customer.updated_at,
  account_id: ctx.world.account.id,
  request_id: request,
  _links: link(ctx, `customers/${customer.id}`),
})

const WITH = ['contacts', 'companies', 'catalog_elements']

/* amo's search finds nothing by one or two characters. */
function found(customer: Customer, query: string): boolean {
  const text = query.toLowerCase()
  if (Array.from(text).length < 3) return false
  const values = (customer.custom_fields_values ?? []).flatMap((field) =>
    field.values.map(({ value }) => String(value)),
  )
  return [customer.name, ...values].some((value) => value.toLowerCase().includes(text))
}

export function listCustomers(ctx: Ctx): Reply {
  if (!isOn(ctx.world)) return off()
  const asked = withs(ctx, WITH)
  let items = [...ctx.world.customers.values()]
  const query = searchOf(ctx)
  if (query) items = items.filter((customer) => found(customer, query))
  const fields = ctx.world.otherFields.get('customers') ?? []
  return list(ctx, {
    key: 'customers',
    items,
    id: (customer) => customer.id,
    view: (customer) => customerView(ctx, customer, asked),
    /* What amo ignores here (the responsible, the date of tasks, every order) is not in this table. */
    filters: {
      id: ids((customer) => customer.id),
      name: (parts) => {
        const wanted = new Set(parts.map(({ value }) => value.toLowerCase()))
        return (customer) => wanted.has(customer.name.toLowerCase())
      },
      status_id: ids((customer) => customer.status_id),
      /* A nought amo takes for no filter at all. */
      created_by: (parts) =>
        parts.some(({ value }) => value === '0') ? () => true : ids<Customer>((customer) => customer.created_by)(parts),
      created_at: range((customer) => customer.created_at),
      /* Told of an account with the paid filter; those without it pass it over. */
      ...(ctx.world.account.is_api_filter_enabled && {
        updated_at: range<Customer>((customer) => customer.updated_at),
      }),
      next_date: range((customer) => customer.next_date),
      next_price: range((customer) => customer.next_price),
      custom_fields_values: customFields(fields) as unknown as Filter<Customer>,
    },
    params: ['with', 'query'],
    natural: (a, b) => b.id - a.id,
  })
}

export function getCustomer(ctx: Ctx): Reply {
  if (!isOn(ctx.world)) return off()
  const customer = ctx.world.customers.get(Number(ctx.params[0]))
  return customer ? ok(customerView(ctx, customer, withs(ctx, WITH))) : NO_CONTENT
}

/** A tag of the list of buyers, by its id or its name, made when there is none. */
function tagFor(world: World, wanted: unknown): Tag | undefined {
  if (!isObject(wanted)) return undefined
  const tags = world.tags.customers
  if (typeof wanted.name !== 'string') return tags.find((one) => one.id === wanted.id)
  const name = Array.from(cutShort(wanted.name)).slice(0, 255).join('')
  let tag = tags.find((one) => one.name === name)
  if (!tag) {
    tag = { id: takeId(world), name, color: null }
    tags.push(tag)
  }
  return tag
}

const KNOWN = new Set(
  'name responsible_user_id created_by updated_by next_price next_date status_id periodicity custom_fields_values created_at _embedded tags_to_add tags_to_delete id request_id'.split(
    ' ',
  ),
)

/** What is wrong in the parts of a buyer that a write names, and the write itself when nothing is. */
function customerWrite(ctx: Ctx, item: Record<string, unknown>, current: Customer | undefined, errors: FieldError[]) {
  const { world, now } = ctx
  for (const key of Object.keys(item)) if (!KNOWN.has(key)) ctx.ignore(key)
  for (const key of ['next_price', 'next_date'] as const) {
    /* In the mode of segments a `null` date is taken and becomes the moment of the change. */
    if (item[key] === null && key === 'next_date' && world.account.customers_mode !== 'periodicity') continue
    if (item[key] === null) errors.push({ code: 'NotNullable', path: key, detail: 'This value should not be null.' })
    if (item[key] !== undefined) whole(errors, item[key], key)
  }
  if (item.status_id !== undefined && !world.customerStatuses.has(Number(item.status_id)))
    fail(errors, 'NotSupportedChoice', 'status_id')
  const embedded = isObject(item._embedded) ? item._embedded : {}
  const segments = Array.isArray(embedded.segments) ? embedded.segments : []
  for (const [place, segment] of segments.entries()) {
    if (!isObject(segment) || !world.segments.has(Number(segment.id)))
      fail(errors, 'NotSupportedChoice', `_embedded.segments.${place}.id`)
  }
  const zone = world.account.datetime_settings.timezone ?? 'UTC'
  const fields = world.otherFields.get('customers') ?? []
  const values = writeFields(
    fields,
    zone,
    current?.custom_fields_values ?? null,
    item.custom_fields_values,
    'custom_fields_values',
    errors,
    world.drive,
  )
  return (customer: Customer) => {
    for (const key of [
      'name',
      'responsible_user_id',
      'created_by',
      'updated_by',
      'next_price',
      'next_date',
      'status_id',
      'periodicity',
    ] as const) {
      if (item[key] !== undefined && item[key] !== null) Object.assign(customer, { [key]: item[key] })
    }
    if (typeof item.name === 'string') customer.name = dropped(phpTrim(item.name))
    if (item.next_date === null && world.account.customers_mode === 'segments') customer.next_date = now
    customer.custom_fields_values = values
    /* An empty list amo ignores: the last segment cannot be taken off. */
    if (segments.length > 0)
      customer._embedded.segments = segments.flatMap((segment) =>
        isObject(segment) ? [{ id: Number(segment.id) }] : [],
      )
    const tags = new Map(customer._embedded.tags.map((tag) => [tag.id, tag]))
    for (const wanted of [...asList(embedded.tags), ...asList(item.tags_to_add)]) {
      const tag = tagFor(world, wanted)
      if (tag) tags.set(tag.id, tag)
    }
    for (const wanted of asList(item.tags_to_delete)) {
      const tag = tagFor(world, wanted)
      if (tag) tags.delete(tag.id)
    }
    customer._embedded.tags = [...tags.values()]
    customer.updated_at = now
  }
}

export function createCustomers(ctx: Ctx): Reply {
  const { world, now } = ctx
  /* amo takes a new buyer even while they are off. */
  const items = batch(ctx)
  if (!items) return badBody(ctx)
  if (items.length > AT_ONCE) return problem(400, TOO_MANY)
  const periodic = world.account.customers_mode === 'periodicity'
  const faults: ItemErrors[] = []
  const planned = items.map((item, place) => {
    const errors: FieldError[] = []
    if (periodic) missingFields(errors, item, ['next_date'])
    const write = customerWrite(ctx, item, undefined, errors)
    if (errors.length > 0) faults.push({ request_id: requestId(item, place), errors })
    return { item, write, request: requestId(item, place) }
  })
  if (faults.length > 0) return refused(faults)
  const made = planned.map(({ item, write, request }) => {
    const id = takeId(world)
    const customer: Customer = {
      id,
      name: '',
      next_price: null,
      next_date: null,
      responsible_user_id: world.account.current_user_id,
      status_id: isOn(world) ? firstStage(world) : null,
      periodicity: 0,
      created_by: 0,
      updated_by: 0,
      created_at: isInt(item.created_at) ? item.created_at : now,
      updated_at: now,
      is_deleted: false,
      custom_fields_values: null,
      points: null,
      account_id: world.account.id,
      _embedded: { tags: [], segments: [] },
    }
    write(customer)
    /* By the dates alone in this mode, whatever was asked. */
    if (periodic) customer.status_id = statusOfType(world, (customer.next_date ?? 0) <= now ? 1 : 4)
    world.customers.set(id, customer)
    return writtenView(ctx, customer, request)
  })
  return { status: 200, list: 'customers', json: { _links: link(ctx, 'customers'), _embedded: { customers: made } } }
}

export function updateCustomers(ctx: Ctx): Reply {
  const { world } = ctx
  const single = ctx.params[0] !== undefined
  const items = single ? (isObject(ctx.body) ? [ctx.body] : undefined) : batch(ctx)
  if (!items) return badBody(ctx)
  if (items.length > AT_ONCE) return problem(400, TOO_MANY)
  const gone: Record<string, unknown> = {}
  const faults: ItemErrors[] = []
  const planned = new Map<number, () => void>()
  for (const [place, item] of items.entries()) {
    const id = single ? Number(ctx.params[0]) : Number(item.id)
    /* While buyers are off amo does not find any. */
    const customer = isOn(world) ? world.customers.get(id) : undefined
    if (!customer) {
      gone[id] = lost(single ? String(id) : id)
      continue
    }
    const errors: FieldError[] = []
    const write = customerWrite(ctx, item, customer, errors)
    if (errors.length > 0) faults.push({ request_id: requestId(item, place), errors })
    else
      planned.set(id, () => {
        write(customer)
        customer.updated_by = world.account.current_user_id
      })
  }
  /* A wrong value writes nothing; a buyer that is not there leaves the others written. */
  if (faults.length > 0) return refused(faults)
  for (const write of planned.values()) write()
  if (Object.keys(gone).length > 0) return invalidBody(gone)
  const made = [...planned.keys()].map((id) => writtenView(ctx, world.customers.get(id)!, String(id)))
  if (single) return ok(made[0])
  return { status: 200, list: 'customers', json: { _links: link(ctx, 'customers'), _embedded: { customers: made } } }
}

/** What amo's page removes, with all that hangs on them: `POST /ajax/v1/customers/set/`. */
export function deleteCustomers(ctx: Ctx): Reply {
  const request = isObject(ctx.body) ? ctx.body.request : undefined
  const part = isObject(request) && isObject(request.customers) ? request.customers.delete : undefined
  const { world, now } = ctx
  const deleted: Record<string, unknown> = {}
  const errors: Record<string, unknown> = {}
  for (const id of new Set(asList(part).map(Number))) {
    const customer = world.customers.get(id)
    if (!customer) {
      errors[id] = { id: String(id), code: 404, message: 'Error 282.' }
      continue
    }
    world.customers.delete(id)
    world.customerLinks = world.customerLinks.filter((one) => one.customer_id !== id)
    for (const one of purchasesOf(world, id)) world.transactions.delete(one.id)
    deleted[id] = { id, name: customer.name }
  }
  const phpMap = (map: object) => (Object.keys(map).length > 0 ? map : [])
  const told = { customers: phpMap(deleted), errors: phpMap(errors) }
  return {
    status: 200,
    type: 'application/json',
    json: { response: { customers: { delete: told }, server_time: now } },
  }
}

/* BONUS POINTS. */

export function givePoints(ctx: Ctx): Reply {
  const { world, body } = ctx
  if (!isOn(world)) return disabled()
  const customer = world.customers.get(Number(ctx.params[0]))
  if (!customer) return problem(400, 'Customer not found')
  if (!isObject(body)) return badBody(ctx)
  /* Told both, amo earns and forgets the rest. */
  const key = body.earn === undefined ? 'redeem' : 'earn'
  const value = body[key]
  if (value !== undefined) {
    const errors: FieldError[] = []
    if (!isInt(value)) mistyped(errors, key, 'int')
    else if (value <= 0) errors.push({ code: 'TooLow', path: key, detail: 'This value should be greater than 0.' })
    if (errors.length > 0) return refused([{ request_id: '0', errors }])
    const next = (customer.points ?? 0) + (key === 'earn' ? Number(value) : -Number(value))
    if (next < 0) return problem(400, 'Not enough bonus points to be debited')
    pointsField(world)
    customer.points = next
    customer.updated_at = ctx.now
  }
  return { status: 200, type: 'application/json', json: { bonus_points: customer.points ?? 0 } }
}

/* PURCHASES. */

const transactionView = (ctx: Ctx, one: Transaction) => ({
  id: one.id,
  price: one.price,
  price_with_minor_units: one.price,
  comment: one.comment,
  completed_at: one.completed_at,
  customer_id: one.customer_id,
  created_by: one.created_by,
  updated_by: one.updated_by,
  created_at: one.created_at,
  updated_at: one.updated_at,
  is_deleted: false,
  account_id: one.account_id,
  external_id: null,
  _links: link(ctx, `customers/${one.customer_id}/transactions/${one.id}`),
  _embedded: {
    customer: { id: one.customer_id },
    catalog_elements: one.catalog_elements,
    metadata: { external_id: null, receipt_link: null },
  },
})

const noTransactions = () => problem(404, 'Transactions not found')
const noTransaction = () => problem(404, 'Transaction not found')

/** Of every buyer, or of one; newest first, whatever the order asked, filtered by `id` alone. */
export function listTransactions(ctx: Ctx): Reply {
  if (!isOn(ctx.world)) return noTransactions()
  const owner = ctx.params[0]
  let items = [...ctx.world.transactions.values()]
  if (owner !== undefined) items = items.filter((one) => one.customer_id === Number(owner))
  const reply = list(ctx, {
    key: 'transactions',
    items,
    id: (one) => one.id,
    view: (one) => transactionView(ctx, one),
    filters: { id: ids((one) => one.id) },
    natural: (a, b) => b.id - a.id,
  })
  return reply.status === 204 ? noTransactions() : reply
}

export function getTransaction(ctx: Ctx): Reply {
  if (!isOn(ctx.world)) return noTransaction()
  const [first, second] = ctx.params as [string, string | undefined]
  const one = ctx.world.transactions.get(Number(second ?? first))
  if (!one || (second !== undefined && one.customer_id !== Number(first))) return noTransaction()
  return ok(transactionView(ctx, one))
}

/* By its id alone, whosever buyer the address names. */
export function removeTransaction(ctx: Ctx): Reply {
  const id = ctx.params.at(-1)!
  if (!ctx.world.transactions.delete(Number(id)))
    return problem(400, 'Something went wrong', { errors: { id, code: 404, message: 'Error 282.' } })
  return NO_CONTENT
}

const TRANSACTION_KEYS = new Set(
  'price comment completed_at created_by next_price next_date _embedded request_id'.split(' '),
)

export function createTransactions(ctx: Ctx): Reply {
  const { world, now } = ctx
  const items = batch(ctx)
  if (!items) return badBody(ctx)
  if (items.length > AT_ONCE) return problem(400, TOO_MANY)
  const customer = world.customers.get(Number(ctx.params[0]))
  if (!customer)
    return problem(400, 'Something went wrong', { '0': { id: 0, code: 400, message: 'Error 282.', request_id: 0 } })
  if (!isOn(world)) return problem(400, 'Error 298.')
  const faults: ItemErrors[] = []
  for (const [place, item] of items.entries()) {
    const errors: FieldError[] = []
    missingFields(errors, item, ['price'])
    for (const key of ['price', 'completed_at', 'next_price', 'next_date'] as const)
      if (item[key] !== undefined) whole(errors, item[key], key)
    for (const key of Object.keys(item).filter((one) => !TRANSACTION_KEYS.has(one)))
      errors.push({ code: 'FieldNotExpected', path: key, detail: 'This field was not expected.' })
    if (errors.length > 0) faults.push({ request_id: requestId(item, place), errors })
  }
  if (faults.length > 0) return refused(faults)
  /* The points that `accrue_bonus` asks for are reckoned by rules this server does not know: none are given. */
  const made = items.map((item, place) => {
    const id = takeId(world)
    const embedded = isObject(item._embedded) ? item._embedded : {}
    const price = Number(item.price)
    world.transactions.set(id, {
      id,
      customer_id: customer.id,
      price,
      comment: typeof item.comment === 'string' ? cutShort(item.comment) : null,
      completed_at: isInt(item.completed_at) ? item.completed_at : now,
      created_by: isInt(item.created_by) ? item.created_by : 0,
      updated_by: 0,
      created_at: now,
      updated_at: now,
      account_id: world.account.id,
      catalog_elements: asList(embedded.catalog_elements) as Transaction['catalog_elements'],
    })
    if (isInt(item.next_price)) customer.next_price = item.next_price
    if (isInt(item.next_date)) customer.next_date = item.next_date
    customer.updated_at = now
    addPaidInvoice(world, price, now)
    /* In this mode a purchase moves the buyer to those who have bought lately. */
    if (world.account.customers_mode === 'periodicity') customer.status_id = statusOfType(world, 4)
    return {
      id,
      customer_id: customer.id,
      request_id: requestId(item, place),
      _embedded: { customer: { id: customer.id } },
    }
  })
  return {
    status: 200,
    list: 'transactions',
    json: { _total_items: made.length, _embedded: { transactions: made } },
  }
}

/* STATUSES, of the mode `periodicity`. */

const STATUS_COLORS = new Set(
  '#fffeb2 #fffd7f #fff000 #ffeab2 #ffdc7f #ffce5a #ffdbdb #ffc8c8 #ff8f92 #d6eaff #c1e0ff #98cbff #ebffb1 #deff81 #87f2c0 #f9deff #f3beff #ccc8f9 #eb93ff #f2f3f4 #e6e8ea'.split(
    ' ',
  ),
)
const noStatus = () => problem(404, 'Status not found')
const statusView = (ctx: Ctx, status: CustomerStatus) => ({
  ...status,
  _links: link(ctx, `customers/statuses/${status.id}`),
})
const inOrder = (world: World) =>
  [...world.customerStatuses.values()].toSorted((a, b) => a.sort - b.sort || a.id - b.id)

export function listStatuses(ctx: Ctx): Reply {
  if (ctx.world.account.customers_mode === 'segments') return problem(422, 'Statuses not available in segments mode')
  if (!isOn(ctx.world) || (Number(ctx.query.get('page')) || 1) > 1) return NO_CONTENT
  const statuses = inOrder(ctx.world).map((status) => statusView(ctx, status))
  return { status: 200, list: 'statuses', json: { _total_items: statuses.length, _embedded: { statuses } } }
}

export function getStatus(ctx: Ctx): Reply {
  const status = ctx.world.customerStatuses.get(Number(ctx.params[0]))
  if (!status || !isOn(ctx.world)) return noStatus()
  /* Read alone, a status without conditions has `null` of them. */
  const view = statusView(ctx, status)
  return ok(status.is_default || status.conditions?.length ? view : { ...view, conditions: null })
}

function statusErrors(item: Record<string, unknown>, errors: FieldError[]): void {
  if (item.color !== undefined && !(typeof item.color === 'string' && STATUS_COLORS.has(item.color)))
    fail(errors, 'NotSupportedChoice', 'color')
  if (typeof item.name === 'string' && Array.from(item.name).length > 255) overlong(errors, 'name', 255)
}

/* Writes are taken while buyers are off, or in the mode of segments, all the same. */
export function createStatuses(ctx: Ctx): Reply {
  const { world } = ctx
  const items = batch(ctx)
  if (!items) return badBody(ctx)
  /* The account has amo's own stages before buyers were ever on. */
  addDefaultStatuses(world)
  const faults: ItemErrors[] = []
  for (const [place, item] of items.entries()) {
    const errors: FieldError[] = []
    missingFields(errors, item, ['name', 'color'])
    statusErrors(item, errors)
    if (errors.length > 0) faults.push({ request_id: requestId(item, place), errors })
  }
  if (faults.length > 0) return refused(faults)
  const made = items.map((item, place) => {
    const id = takeId(world)
    /* While buyers are off amo counts no stages: the new one goes after the first of them. */
    const last = isOn(world)
      ? Math.max(
          0,
          ...inOrder(world)
            .filter((one) => !one.is_default)
            .map((one) => one.sort),
        )
      : 0
    const sort = isInt(item.sort) ? item.sort : last + 1
    const name = cutShort(String(item.name))
    const status = {
      id,
      name,
      sort,
      is_default: false,
      color: String(item.color),
      type: 0,
      conditions: [],
      account_id: world.account.id,
    }
    world.customerStatuses.set(id, status)
    return { id, request_id: requestId(item, place) }
  })
  return { status: 200, list: 'statuses', json: { _total_items: made.length, _embedded: { statuses: made } } }
}

/* amo refuses one of its own and one that is gone with the same words. */
const ownStatus = () =>
  refused([
    {
      request_id: '0',
      errors: [{ code: 'NotSupportedChoice', path: 'id', detail: 'The value you selected is not a valid choice.' }],
    },
  ])

export function updateStatus(ctx: Ctx): Reply {
  const { world, body } = ctx
  if (!isObject(body) || Object.keys(body).length === 0) return problem(400, 'Empty body')
  const status = world.customerStatuses.get(Number(ctx.params[0]))
  if (!status || status.is_default) return ownStatus()
  const errors: FieldError[] = []
  statusErrors(body, errors)
  if (errors.length > 0) return refused([{ request_id: '0', errors }])
  if (typeof body.name === 'string') status.name = cutShort(body.name)
  if (typeof body.color === 'string') status.color = body.color
  if (isInt(body.sort)) status.sort = body.sort
  return ok({ ...statusView(ctx, status), request_id: '0' })
}

export function removeStatus(ctx: Ctx): Reply {
  const { world } = ctx
  const status = world.customerStatuses.get(Number(ctx.params[0]))
  if (!status && !isOn(world)) return problem(500, 'An unknown error occurred.')
  if (!status || status.is_default) return ownStatus()
  world.customerStatuses.delete(status.id)
  for (const customer of world.customers.values())
    if (customer.status_id === status.id) customer.status_id = statusOfType(world, 4)
  return NO_CONTENT
}

/* SEGMENTS, of the mode `segments`. */

const noSegment = () => problem(404, 'Segment not found')
const wrongMode = (world: World) => {
  if (world.account.customers_mode === 'segments') return undefined
  return isOn(world) ? problem(422, 'Wrong customers mode') : disabled()
}
const SEGMENT_COLORS = new Set(
  '10599d 2176ff 006acc 07a0c3 247ba0 177e89 046e8f 598381 0c7c59 495f41 00a44b 08605f bf2600 06d6a0 e14945 79b473 ae003f a2ad59 cd0f53 8e936d 832161 2e5339 bf126f 6f7c12 ff5376 dd1c1a bb304e 631d76 9d2b32 4a001f b118c8 6a0f49 6610f2 b38a58 8963ba 4b3666 932f6d 6b2d5c 6461a0 4f517d'.split(
    ' ',
  ),
)

function segmentView(ctx: Ctx, segment: Segment) {
  const { custom_fields_values: values, ...rest } = segment
  const count = [...ctx.world.customers.values()].filter((one) =>
    one._embedded.segments.some((it) => it.id === segment.id),
  )
  return {
    ...rest,
    customers_count: count.length,
    /* At the top when there are some, an empty list under `_embedded` when there are none. */
    ...(values?.length ? { custom_fields_values: values } : { _embedded: { custom_fields_values: [] } }),
    _links: link(ctx, `customers/segments/${segment.id}`),
  }
}

export function listSegments(ctx: Ctx): Reply {
  const closed = wrongMode(ctx.world)
  if (closed) return closed
  const items = [...ctx.world.segments.values()]
  if (items.length === 0) return ok({ _total_items: 0, _embedded: { segments: [] } })
  return list(ctx, {
    key: 'segments',
    items,
    id: (segment) => segment.id,
    view: (segment) => segmentView(ctx, segment),
    natural: (a, b) => b.id - a.id,
    totals: true,
  })
}

export function getSegment(ctx: Ctx): Reply {
  /* Unlike the list, one segment is just not there while buyers are off. */
  if (!isOn(ctx.world)) return noSegment()
  const closed = wrongMode(ctx.world)
  if (closed) return closed
  const segment = ctx.world.segments.get(Number(ctx.params[0]))
  return segment ? ok(segmentView(ctx, segment)) : noSegment()
}

function basePrice(world: World): number[] {
  const products = ofType(world, 'products')
  return (products ? fieldsOf(world, products.id) : []).flatMap((one) => (one.code === 'PRICE' ? [one.id] : []))
}

function segmentErrors(
  world: World,
  item: Record<string, unknown>,
  current: Segment | undefined,
  errors: FieldError[],
) {
  if (item.color !== undefined && !(typeof item.color === 'string' && SEGMENT_COLORS.has(item.color)))
    fail(errors, 'NotSupportedChoice', 'color')
  const products = ofType(world, 'products')
  const prices = new Set(
    (products ? fieldsOf(world, products.id) : []).filter((one) => one.type === 'price').map((one) => one.id),
  )
  for (const [place, id] of asList(item.available_products_price_types).entries())
    if (!prices.has(Number(id))) fail(errors, 'NotSupportedChoice', `available_products_price_types.${place}`)
  for (const key of ['bonus_points_conversion_rate', 'bonus_points_max_discount'] as const)
    if (item[key] !== undefined && typeof item[key] !== 'number') mistyped(errors, key, 'numeric')
  const zone = world.account.datetime_settings.timezone ?? 'UTC'
  const values = writeFields(
    world.otherFields.get('segments') ?? [],
    zone,
    current?.custom_fields_values ?? null,
    item.custom_fields_values,
    'custom_fields_values',
    errors,
    world.drive,
  )
  return values
}

const SEGMENT_KEYS = [
  'name',
  'color',
  'available_products_price_types',
  'bonus_points_conversion_rate',
  'bonus_points_max_discount',
] as const

function writeSegment(segment: Segment, item: Record<string, unknown>, values: CustomFieldValue[] | null, now: number) {
  for (const key of SEGMENT_KEYS) if (item[key] !== undefined) Object.assign(segment, { [key]: item[key] })
  segment.custom_fields_values = values
  if (Object.keys(item).length > 0) segment.updated_at = now
}

export function createSegments(ctx: Ctx): Reply {
  const { world, now } = ctx
  const closed = wrongMode(world)
  if (closed) return closed
  const single = !Array.isArray(ctx.body)
  const items = single ? (isObject(ctx.body) ? [ctx.body] : undefined) : batch(ctx)
  if (!items) return badBody(ctx)
  const nameless = items.flatMap((item, place) => (typeof item.name !== 'string' || item.name === '' ? [place] : []))
  if (nameless.length > 0 && single) return problem(400, 'This value should not be blank.')
  if (nameless.length > 0) {
    const detail = 'This value should not be blank.'
    return refused([
      { request_id: '0', errors: nameless.map((place) => ({ code: 'NotBlank', path: `${place}`, detail })) },
    ])
  }
  const faults: ItemErrors[] = []
  const planned = items.map((item, place) => {
    const errors: FieldError[] = []
    const values = segmentErrors(world, item, undefined, errors)
    if (errors.length > 0) faults.push({ request_id: requestId(item, place), errors })
    return { item, values }
  })
  if (faults.length > 0) return refused(faults)
  const made = planned.map(({ item, values }, place) => {
    const id = takeId(world)
    const segment: Segment = {
      id,
      name: '',
      color: '10599d',
      created_at: now,
      updated_at: now,
      /* A new segment buys at the price of the list of products. */
      available_products_price_types: basePrice(world),
      bonus_points_conversion_rate: 0,
      bonus_points_max_discount: 0,
      custom_fields_values: null,
      account_id: world.account.id,
    }
    writeSegment(segment, item, values, now)
    world.segments.set(id, segment)
    return { ...segmentView(ctx, segment), request_id: requestId(item, place) }
  })
  if (single) return { status: 201, json: made[0] }
  return { status: 200, list: 'segments', json: { _total_items: made.length, _embedded: { segments: made } } }
}

export function updateSegment(ctx: Ctx): Reply {
  const { world, body, now } = ctx
  if (!isOn(world)) return noSegment()
  const closed = wrongMode(world)
  if (closed) return closed
  const segment = world.segments.get(Number(ctx.params[0]))
  if (!segment) return noSegment()
  if (!isObject(body)) return badBody(ctx)
  const errors: FieldError[] = []
  const values = segmentErrors(world, body, segment, errors)
  if (errors.length > 0) return refused([{ request_id: '0', errors }])
  writeSegment(segment, body, values, now)
  return ok({ ...segmentView(ctx, segment), request_id: '0' })
}

export function removeSegment(ctx: Ctx): Reply {
  if (!isOn(ctx.world)) return noSegment()
  const closed = wrongMode(ctx.world)
  if (closed) return closed
  const id = Number(ctx.params[0])
  if (!ctx.world.segments.delete(id)) return noSegment()
  for (const customer of ctx.world.customers.values())
    customer._embedded.segments = customer._embedded.segments.filter((one) => one.id !== id)
  return NO_CONTENT
}

/* TIES. A buyer is tied to contacts, companies and elements of lists. */

const tieView = ({ to_entity_id, to_entity_type, metadata }: World['customerLinks'][number]) => ({
  to_entity_id,
  to_entity_type,
  metadata:
    to_entity_type === 'catalog_elements'
      ? metadata
      : to_entity_type === 'contacts'
        ? { main_contact: metadata?.is_main === true }
        : null,
})

export function getCustomerLinks(ctx: Ctx): Reply {
  const id = ctx.params[0]
  let owners: number[]
  if (id === undefined) {
    owners = (readFilters(ctx.query).get('entity_id') ?? []).map((part) => Number(part.value))
    if (owners.length === 0) return problem(400, 'Entity id filter not specified')
    /* One id that amo does not know empties the whole answer. */
    if (!owners.every((owner) => ctx.world.customers.has(owner))) owners = []
  } else owners = [Number(id)]
  const links = owners.flatMap((owner) =>
    linksOfBuyer(ctx.world, owner).map((tie) =>
      id === undefined ? { entity_id: owner, entity_type: 'customers', ...tieView(tie) } : tieView(tie),
    ),
  )
  const path = id === undefined ? 'customers/links' : `customers/${id}/links`
  return { status: 200, list: 'links', json: { _links: link(ctx, path), _embedded: { links } } }
}

interface CustomerTie {
  customer: number
  to: 'contacts' | 'companies' | 'catalog_elements'
  id: number
  metadata: Record<string, unknown>
}

const isKind = (value: unknown): value is CustomerTie['to'] =>
  value === 'contacts' || value === 'companies' || value === 'catalog_elements'

/** The ties of a `link` or `unlink`, in the body of one buyer or of many; a `Reply` when amo refuses the whole. */
function readTies(ctx: Ctx): { ties: CustomerTie[]; isLost: boolean } | Reply {
  const own = ctx.params[0]
  const items = batch(ctx)
  if (!items) return badBody(ctx)
  if (items.length > AT_ONCE) return problem(400, TOO_MANY)
  const ties: CustomerTie[] = []
  /* As with deals: what can be done is done, and the rest is told of the whole. */
  let isLost = false
  for (const item of items) {
    const customer = Number(own ?? item.entity_id)
    const id = Number(item.to_entity_id)
    const to = item.to_entity_type
    const metadata = isObject(item.metadata) ? item.metadata : {}
    const exists =
      to === 'catalog_elements'
        ? ctx.world.catalogElements.get(id)?.catalog_id === metadata.catalog_id
        : (to === 'contacts' || to === 'companies') && ctx.world[to].get(id)?.is_deleted === false
    if (!ctx.world.customers.has(customer) || !isKind(to) || !exists) isLost = true
    else ties.push({ customer, to, id, metadata })
  }
  return { ties, isLost }
}

const findTie = (world: World, { customer, to, id }: CustomerTie) =>
  world.customerLinks.find(
    (one) => one.customer_id === customer && one.to_entity_type === to && one.to_entity_id === id,
  )

export function createCustomerLinks(ctx: Ctx): Reply {
  const wanted = readTies(ctx)
  if ('status' in wanted) return wanted
  const { world } = ctx
  const made = wanted.ties.map((tie) => {
    const { customer, to, id, metadata } = tie
    const existing = findTie(world, tie)
    /* A buyer without a main contact makes one of the first tied, even when told it is not. */
    const others = world.customerLinks.filter(
      (one) => one !== existing && one.customer_id === customer && one.to_entity_type === 'contacts',
    )
    if (to === 'contacts' && metadata.is_main === true) for (const other of others) other.metadata = { is_main: false }
    const kept =
      to === 'companies'
        ? null
        : to === 'contacts'
          ? { is_main: metadata.is_main === true || !others.some((one) => one.metadata?.is_main === true) }
          : { quantity: 1, ...metadata }
    if (existing) existing.metadata = kept
    else world.customerLinks.push({ customer_id: customer, to_entity_type: to, to_entity_id: id, metadata: kept })
    const listed = tieView({ customer_id: customer, to_entity_type: to, to_entity_id: id, metadata: kept })
    /* The answer to a link tells nothing of a card. */
    const shown = to === 'catalog_elements' ? listed : { ...listed, metadata: null }
    return ctx.params[0] === undefined ? { entity_id: customer, entity_type: 'customers', ...shown } : shown
  })
  if (wanted.isLost) return problem(400, 'Invalid request')
  return { status: 200, list: 'links', json: { _embedded: { links: made } } }
}

export function removeCustomerLinks(ctx: Ctx): Reply {
  const wanted = readTies(ctx)
  if ('status' in wanted) return wanted
  /* What is not there, or not tied, is passed over without a word. */
  const gone = new Set(wanted.ties.map((tie) => findTie(ctx.world, tie)))
  ctx.world.customerLinks = ctx.world.customerLinks.filter((one) => !gone.has(one))
  return NO_CONTENT
}

/** Nobody follows a buyer of this server. */
export function getCustomerSubscriptions(ctx: Ctx): Reply {
  if (!ctx.world.customers.has(Number(ctx.params[0]))) return problem(404, 'Entity not found')
  return NO_CONTENT
}
