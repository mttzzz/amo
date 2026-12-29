import { z } from 'zod'

import { readBody } from './answers.ts'
import type { Directory, FieldEncoder } from './directory.ts'
import type { Embedding } from './entities.ts'
import { AmoError, isAmoError } from './errors.ts'
import type { FieldInputs, WriteOptions } from './fields.ts'
import { type FieldQueries, fieldQueries, officialFieldFilter, type Range } from './filters.ts'
import { Draft, seconds, tagNames } from './inputs.ts'
import { createLinks, type Linked, type Links, type Subscriber, subscribersOf } from './links.ts'
import { createNotes, type Notes } from './notes.ts'
import { everyOf, inRange, type ListRequest, type Page, pagesOf, rangeQuery, type TimeRange } from './pages.ts'
import {
  type Changed,
  changeMany,
  checked,
  checkId,
  getOne,
  removeOne,
  saysNothing,
  writeMany,
  writeOne,
} from './requests.ts'
import { filledFieldShape } from './shapes.ts'
import { createTags, type Tags } from './tags.ts'
import { keepable } from './text.ts'
import type { Parts, Transport } from './transport.ts'

/* BUYERS («Покупатели»): cards of their own with purchases, bonus points and, by the mode of the account, statuses
   (`periodicity`) or segments (`segments`). The mode is a switch: `mode()` tells it, and what it does not allow is refused as
   `switched_off`, naming `customers` or `customers_mode`, never answered with nothing. Notes of a buyer: `notes(id)`; tasks:
   `tasks` with `entity_type: 'customers'`; fields: `directory.fields('customers' | 'segments')`. amo removes a buyer only by its
   own page: `createPrivate(amo).remove('customers', ids)`. */

const id = z.int().positive()
const links = z.array(z.looseObject({ id })).optional()

export const customerShape = z.looseObject({
  id,
  name: z.string().nullable(),
  responsible_user_id: z.int(),
  /** `null` of a buyer somebody made while buyers were off. */
  status_id: z.int().nullish(),
  /** When the next purchase is expected: amo asks for it in the mode `periodicity`. */
  next_date: z.int().nullish(),
  next_price: z.number().nullish(),
  periodicity: z.int().nullish(),
  created_at: z.int(),
  updated_at: z.int(),
  created_by: z.int().nullish(),
  updated_by: z.int().nullish(),
  closest_task_at: z.int().nullish(),
  is_deleted: z.boolean().nullish(),
  /** Of the purchases: their sum, number and mean; `null` until there is one. */
  ltv: z.number().nullish(),
  purchases_count: z.int().nullish(),
  average_check: z.number().nullish(),
  /** Bonus points stand here too, as the field with the code `POINTS`, once any have been given. */
  custom_fields_values: z.array(filledFieldShape).nullable(),
  _embedded: z.looseObject({
    tags: z.array(z.looseObject({ id, name: z.string() })).optional(),
    segments: links,
    contacts: z.array(z.looseObject({ id, is_main: z.boolean().optional() })).optional(),
    companies: links,
    catalog_elements: links,
  }),
})
export type Customer = z.infer<typeof customerShape>

export const transactionShape = z.looseObject({
  id,
  customer_id: id,
  price: z.number(),
  comment: z.string().nullish(),
  completed_at: z.int(),
  created_at: z.int(),
  updated_at: z.int(),
  created_by: z.int().nullish(),
  updated_by: z.int().nullish(),
  is_deleted: z.boolean().nullish(),
  _embedded: z
    .looseObject({
      catalog_elements: z
        .array(
          z.looseObject({
            id,
            metadata: z.looseObject({ catalog_id: z.int().optional(), quantity: z.number().optional() }).nullish(),
          }),
        )
        .optional(),
    })
    .nullish(),
})
export type Transaction = z.infer<typeof transactionShape>

export const statusShape = z.looseObject({
  id,
  name: z.string(),
  sort: z.int(),
  /** One amo has made itself: it can be neither changed nor removed. */
  is_default: z.boolean(),
  color: z.string().nullish(),
  /** 0 an ordinary one, 1 a purchase is expected, 2 no purchase, 3 closed, 4 bought lately. */
  type: z.int(),
  conditions: z.array(z.unknown()).nullish(),
})
export type CustomerStatus = z.infer<typeof statusShape>

/* amo puts the values of a segment at the top when it has some, and an empty list under `_embedded` when it has none. */
export const segmentShape = z
  .looseObject({
    id,
    name: z.string(),
    color: z.string().nullish(),
    created_at: z.int(),
    updated_at: z.int(),
    customers_count: z.int().nullish(),
    available_products_price_types: z.array(id).nullish(),
    bonus_points_conversion_rate: z.number().nullish(),
    bonus_points_max_discount: z.number().nullish(),
    custom_fields_values: z.array(filledFieldShape).nullish(),
    _embedded: z.looseObject({ custom_fields_values: z.array(filledFieldShape).nullish() }).nullish(),
  })
  .transform(({ custom_fields_values, _embedded, ...segment }) => {
    const values = custom_fields_values ?? _embedded?.custom_fields_values
    return { ...segment, custom_fields_values: values?.length ? values : null }
  })
export type Segment = z.infer<typeof segmentShape>

/** The colours amo takes for a status, and for a segment (without `#`). */
export const STATUS_COLORS = [
  '#fffeb2',
  '#fffd7f',
  '#fff000',
  '#ffeab2',
  '#ffdc7f',
  '#ffce5a',
  '#ffdbdb',
  '#ffc8c8',
  '#ff8f92',
  '#d6eaff',
  '#c1e0ff',
  '#98cbff',
  '#ebffb1',
  '#deff81',
  '#87f2c0',
  '#f9deff',
  '#f3beff',
  '#ccc8f9',
  '#eb93ff',
  '#f2f3f4',
  '#e6e8ea',
] as const
export const SEGMENT_COLORS = [
  '10599d',
  '2176ff',
  '006acc',
  '07a0c3',
  '247ba0',
  '177e89',
  '046e8f',
  '598381',
  '0c7c59',
  '495f41',
  '00a44b',
  '08605f',
  'bf2600',
  '06d6a0',
  'e14945',
  '79b473',
  'ae003f',
  'a2ad59',
  'cd0f53',
  '8e936d',
  '832161',
  '2e5339',
  'bf126f',
  '6f7c12',
  'ff5376',
  'dd1c1a',
  'bb304e',
  '631d76',
  '9d2b32',
  '4a001f',
  'b118c8',
  '6a0f49',
  '6610f2',
  'b38a58',
  '8963ba',
  '4b3666',
  '932f6d',
  '6b2d5c',
  '6461a0',
  '4f517d',
] as const

const text = z.string().min(1)
const whole = z.int().nonnegative()
const fields = z.custom<FieldInputs>((value) => typeof value === 'object' && value !== null).optional()
const common = {
  name: text.optional(),
  responsible_user_id: whole.optional(),
  created_by: whole.optional(),
  updated_by: whole.optional(),
  /** Whole units: amo refuses a fraction. It cannot be emptied, nor can `next_date`. */
  next_price: whole.optional(),
  next_date: seconds.optional(),
  status_id: id.optional(),
  /** Days between purchases. */
  periodicity: whole.optional(),
  fields,
}
const newTags = z.array(text).readonly().optional()
const customerInput = z.strictObject({
  ...common,
  created_at: seconds.optional(),
  tags: newTags,
  segments: z.array(id).readonly().optional(),
  /** The first is the main one. */
  contacts: z.array(id).readonly().optional(),
  company: id.optional(),
})
const customerChange = z.strictObject({
  ...common,
  tags: z.strictObject({ add: newTags, remove: newTags }).optional(),
  /** All the segments the buyer is to be in, instead of those it is in. amo ignores an empty list, so no buyer can be taken
   *  out of the last segment by the API. */
  segments: z.array(id).min(1).readonly().optional(),
})
export type CustomerInput = z.input<typeof customerInput>
export type CustomerChange = z.input<typeof customerChange>

const transactionInput = z.strictObject({
  price: whole,
  comment: text.optional(),
  completed_at: seconds.optional(),
  created_by: whole.optional(),
  /** What the buyer's next purchase is expected to be: amo writes them to the buyer. */
  next_price: whole.optional(),
  next_date: seconds.optional(),
  catalog_elements: z
    .array(z.strictObject({ id, catalog_id: id, quantity: z.number().positive() }))
    .readonly()
    .optional(),
})
export type TransactionInput = z.input<typeof transactionInput>

const statusInput = z.strictObject({ name: text.max(255), color: z.enum(STATUS_COLORS), sort: whole.optional() })
const statusChange = statusInput.partial()
export type StatusInput = z.input<typeof statusInput>
export type StatusChange = z.input<typeof statusChange>

const segmentParts = {
  color: z.enum(SEGMENT_COLORS).optional(),
  /** The fields of the lists of the type «price» the segment may buy at. */
  available_products_price_types: z.array(id).readonly().optional(),
  bonus_points_conversion_rate: z.number().nonnegative().optional(),
  bonus_points_max_discount: z.number().nonnegative().optional(),
  fields,
}
const segmentInput = z.strictObject({ name: text, ...segmentParts })
const segmentChange = z.strictObject({ name: text.optional(), ...segmentParts })
export type SegmentInput = z.input<typeof segmentInput>
export type SegmentChange = z.input<typeof segmentChange>

const points = z.union([z.strictObject({ earn: z.int().positive() }), z.strictObject({ redeem: z.int().positive() })])
/** Give points or take them, not both: amo would give and forget the rest. */
export type PointsChange = z.input<typeof points>

export type CustomerWith = 'contacts' | 'companies' | 'catalog_elements'

export interface CustomerListOptions {
  with?: readonly CustomerWith[]
  /** amo's search. */
  query?: string
  id?: readonly number[]
  /** The whole name, whatever the case. */
  name?: string | readonly string[]
  status_id?: number | readonly number[]
  responsible_user_id?: number | readonly number[]
  created_by?: number | readonly number[]
  updated_by?: number | readonly number[]
  created?: TimeRange
  updated?: TimeRange
  /** The soonest task that is not done. */
  closestTask?: TimeRange
  next_date?: TimeRange
  /** A sum, or a range of sums. */
  next_price?: number | Range
  fields?: FieldQueries
  /** 250 by default, amo gives no more. */
  limit?: number
}

export interface Transactions {
  /** Of every buyer, newest first. amo orders and filters by nothing but `id`. */
  pages: (options?: { id?: readonly number[]; limit?: number }) => AsyncGenerator<Page<Transaction>, void, void>
  get: (id: number) => Promise<Transaction | null>
  /** `false`: there was none. */
  remove: (id: number) => Promise<boolean>
  /** Those of one buyer. */
  of: (customerId: number) => BuyerTransactions
}

export interface BuyerTransactions {
  /** **A buyer that does not exist has none**, amo does not tell the two apart. */
  pages: (options?: { limit?: number }) => AsyncGenerator<Page<Transaction>, void, void>
  get: (id: number) => Promise<Transaction | null>
  /**
   * Records a purchase. amo adds it to the buyer's `ltv` and count and, where the account has a list of invoices, makes a
   * paid invoice of it; in the mode `periodicity` it moves the buyer to those who have bought lately. `accrueBonus` asks amo to reckon the bonus points by the rules of the account.
   */
  add: (input: TransactionInput, options?: { accrueBonus?: boolean }) => Promise<{ id: number }>
  /** 250 at most, all or none. In the order given. */
  addMany: (inputs: readonly TransactionInput[], options?: { accrueBonus?: boolean }) => Promise<{ id: number }[]>
  /** `false`: the buyer has no such purchase. */
  remove: (id: number) => Promise<boolean>
}

export interface CustomerStatuses {
  /** Only in the mode `periodicity`. */
  all: () => Promise<CustomerStatus[]>
  get: (id: number) => Promise<CustomerStatus | null>
  create: (input: StatusInput) => Promise<{ id: number }>
  createMany: (inputs: readonly StatusInput[]) => Promise<{ id: number }[]>
  /** `null`: nothing was named. amo's own statuses and those that do not exist are refused alike (`invalid`, fault `id`). */
  update: (id: number, change: StatusChange) => Promise<CustomerStatus | null>
  /** `false`: there was none. amo moves the buyers of it elsewhere, in its own time. */
  remove: (id: number) => Promise<boolean>
}

export interface Segments {
  /** Only in the mode `segments`, as all of these. */
  pages: (options?: { limit?: number }) => AsyncGenerator<Page<Segment>, void, void>
  all: () => Promise<Segment[]>
  get: (id: number) => Promise<Segment | null>
  create: (input: SegmentInput, options?: WriteOptions) => Promise<Segment>
  createMany: (inputs: readonly SegmentInput[], options?: WriteOptions) => Promise<Segment[]>
  /** `null`: nothing was named. */
  update: (id: number, change: SegmentChange, options?: WriteOptions) => Promise<Segment | null>
  remove: (id: number) => Promise<boolean>
}

export interface Customers extends Links {
  /** `disabled`, `segments`, `periodicity` or `unavailable` (the plan has none), remembered for minutes. */
  mode: () => Promise<string | null>
  /**
   * Switches buyers on in one of the two modes, or off. Only an administrator may. **Switching them on for the first time
   * makes the lists of products, invoices and own legal people, and switches products on.**
   */
  setMode: (mode: 'segments' | 'periodicity', enabled?: boolean) => Promise<void>
  get: <K extends CustomerWith = never>(
    id: number,
    options?: { with?: readonly K[] },
  ) => Promise<Embedding<Customer, K> | null>
  /** By their ids; whoever is not in the map does not exist. */
  byIds: <K extends CustomerWith = never>(
    ids: readonly number[],
    options?: { with?: readonly K[] },
  ) => Promise<Map<number, Embedding<Customer, K>>>
  /**
   * A list, page by page, newest first: amo orders it by nothing else. What it filters by is asked of it; what it ignores
   * (`responsible_user_id`, `updated_by`, `updated`, `closestTask`, a `created_by` of 0) is sorted out here, of what it gives.
   */
  pages: <K extends CustomerWith = never>(
    options?: CustomerListOptions & { with?: readonly K[] },
  ) => AsyncGenerator<Page<Embedding<Customer, K>>, void, void>
  /**
   * In the mode `periodicity` `next_date` is needed, and amo places the buyer by its dates, whatever `status_id` says: the
   * status is then set by a second request. Contacts and a company are linked by another. **When one of those fails the
   * buyers are made all the same**: `unknown_outcome`, their ids in the paths of the faults.
   */
  create: (input: CustomerInput, options?: WriteOptions) => Promise<{ id: number }>
  createMany: (inputs: readonly CustomerInput[], options?: WriteOptions) => Promise<{ id: number }[]>
  /** `null`: nothing was named, and nothing was sent. */
  update: (
    id: number,
    change: CustomerChange,
    options?: WriteOptions,
  ) => Promise<{ id: number; updated_at: number } | null>
  /** 250 at most, told one by one: see `Changed`. amo writes the others when one is missing. */
  updateMany: (changes: readonly (CustomerChange & { id: number })[], options?: WriteOptions) => Promise<Changed[]>
  notes: (id: number) => Notes
  /** The tags of buyers, apart from those of the cards. */
  tags: Tags
  /** Who follows the buyer. `null`: there is none such. */
  subscribers: (id: number) => Promise<Subscriber[] | null>
  /** Gives or takes bonus points; resolves with what the buyer has then. */
  bonusPoints: (id: number, change: PointsChange) => Promise<number>
  transactions: Transactions
  statuses: CustomerStatuses
  segments: Segments
}

const LIST = 'GET /api/v4/customers'
const ONE = 'GET /api/v4/customers/{id}'
const ADD = 'POST /api/v4/customers'
const EDIT = 'PATCH /api/v4/customers/{id}'
const EDIT_MANY = 'PATCH /api/v4/customers'
const MODE = 'PATCH /api/v4/customers/mode'
const POINTS = 'POST /api/v4/customers/{id}/bonus_points'
const SUBSCRIBERS = 'GET /api/v4/customers/{id}/subscriptions'
const TX_LIST = 'GET /api/v4/customers/transactions'
const TX = 'GET /api/v4/customers/transactions/{id}'
const TX_DROP = 'DELETE /api/v4/customers/transactions/{id}'
const TX_OF = 'GET /api/v4/customers/{customer_id}/transactions'
const TX_ONE_OF = 'GET /api/v4/customers/{customer_id}/transactions/{id}'
const TX_ADD = 'POST /api/v4/customers/{customer_id}/transactions'
const TX_DROP_OF = 'DELETE /api/v4/customers/{customer_id}/transactions/{id}'
const STATUS_LIST = 'GET /api/v4/customers/statuses'
const STATUS = 'GET /api/v4/customers/statuses/{id}'
const STATUS_ADD = 'POST /api/v4/customers/statuses'
const STATUS_EDIT = 'PATCH /api/v4/customers/statuses/{id}'
const STATUS_DROP = 'DELETE /api/v4/customers/statuses/{id}'
const SEGMENT_LIST = 'GET /api/v4/customers/segments'
const SEGMENT = 'GET /api/v4/customers/segments/{id}'
const SEGMENT_ADD = 'POST /api/v4/customers/segments'
const SEGMENT_EDIT = 'PATCH /api/v4/customers/segments/{id}'
const SEGMENT_DROP = 'DELETE /api/v4/customers/segments/{id}'

const IDS_AT_ONCE = 250
const TIES_AT_ONCE = 250

const users = z.union([whole, z.array(whole).readonly()]).optional()
const time = z.strictObject({ from: z.int().optional(), to: z.int().optional() }).optional()
const listOptions = z.strictObject({
  with: z
    .array(z.enum(['contacts', 'companies', 'catalog_elements']))
    .readonly()
    .optional(),
  query: text.optional(),
  id: z.array(id).readonly().optional(),
  name: z.union([text, z.array(text).readonly()]).optional(),
  status_id: z.union([id, z.array(id).readonly()]).optional(),
  responsible_user_id: users,
  created_by: users,
  updated_by: users,
  created: time,
  updated: time,
  closestTask: time,
  next_date: time,
  next_price: z
    .union([z.number(), z.strictObject({ from: z.number().optional(), to: z.number().optional() })])
    .optional(),
  fields: fieldQueries.optional(),
  limit: id.optional(),
})

type Check = (customer: Customer, slack: 0 | 1) => boolean
type Query = { -readonly [K in keyof NonNullable<Parts['query']>]: NonNullable<Parts['query']>[K] }

const isList = <T>(value: T | readonly T[]): value is readonly T[] => Array.isArray(value)
const several = <T>(value: T | readonly T[]): readonly T[] => (isList(value) ? value : [value])
const among = <T>(values: T | readonly T[] | undefined, of: (customer: Customer) => T): Check | undefined => {
  if (values === undefined) return undefined
  const wanted = new Set(several(values))
  return (customer) => wanted.has(of(customer))
}
const within = (range: TimeRange | undefined, at: (customer: Customer) => number | null | undefined) =>
  range &&
  ((customer: Customer, slack: 0 | 1): boolean => {
    const moment = at(customer)
    return moment !== null && moment !== undefined && inRange(moment, range, slack)
  })

/* ASKED OF amo OR SORTED OUT HERE: one place for both, to move a filter when amo learns it. What amo obeys (seen with the
   paid filter off) it is asked, and what comes back is checked; what it ignores is sorted out of what it gives. */
function filtersOf(options: z.infer<typeof listOptions>): { query: Query; asked: Check[]; ours: Check[] } {
  const query: Query = {}
  const asked: (Check | undefined)[] = []
  const ours: (Check | undefined)[] = []
  const { id: ids, name, status_id, created_by, created, next_date, next_price } = options

  query.query = options.query
  query['filter[id][]'] = ids
  asked.push(among(ids, (customer) => customer.id))
  if (name !== undefined) {
    query['filter[name][]'] = several(name)
    const wanted = new Set(several(name).map((one) => one.toLowerCase()))
    asked.push((customer) => wanted.has((customer.name ?? '').toLowerCase()))
  }
  if (status_id !== undefined) query['filter[status_id][]'] = several(status_id)
  asked.push(among(status_id, (customer) => customer.status_id))
  const authors = among(created_by, (customer) => customer.created_by ?? -1)
  /* A nought amo takes for no filter at all. */
  if (created_by !== undefined && !several(created_by).includes(0)) {
    query['filter[created_by][]'] = several(created_by)
    asked.push(authors)
  } else ours.push(authors)
  Object.assign(query, rangeQuery(LIST, 'created_at', created), rangeQuery(LIST, 'next_date', next_date))
  asked.push(
    within(created, (customer) => customer.created_at),
    within(next_date, (customer) => customer.next_date),
  )
  if (typeof next_price === 'number') query['filter[next_price]'] = next_price
  else if (next_price !== undefined) {
    query['filter[next_price][from]'] = next_price.from
    query['filter[next_price][to]'] = next_price.to
  }
  if (next_price !== undefined) {
    const range = typeof next_price === 'number' ? { from: next_price, to: next_price } : next_price
    asked.push((customer) => inRange(customer.next_price ?? 0, range))
  }

  ours.push(
    among(options.responsible_user_id, (customer) => customer.responsible_user_id),
    among(options.updated_by, (customer) => customer.updated_by ?? -1),
    within(options.updated, (customer) => customer.updated_at),
    within(options.closestTask, (customer) => customer.closest_task_at),
  )
  return {
    query,
    asked: asked.filter((check) => check !== undefined),
    ours: ours.filter((check) => check !== undefined),
  }
}

function embeds<K extends CustomerWith>(customer: Customer, keys: readonly K[]): customer is Embedding<Customer, K> {
  return keys.every((key) => customer._embedded[key] !== undefined)
}
/* amo ignores a word of `with` it does not know: what was asked for has to be there. */
const shapeWith = <K extends CustomerWith>(keys: readonly K[]): z.ZodType<Embedding<Customer, K>> =>
  customerShape.transform((customer, context) => {
    if (embeds(customer, keys)) return customer
    context.addIssue({ code: 'custom', path: ['_embedded'], message: 'not all that was asked for' })
    return z.NEVER
  })
const withQuery = (keys: readonly string[]) => ({ with: keys.length === 0 ? undefined : keys.join(',') })

/** A page past the end and a list with nothing are a 404 here. */
async function* orNone<T>(pages: AsyncGenerator<Page<T>, void, void>): AsyncGenerator<Page<T>, void, void> {
  try {
    yield* pages
  } catch (error) {
    if (!isAmoError(error, 'not_found')) throw error
  }
}

/** The buyers are made, what hangs on them is not. */
async function finishing(operation: string, ids: readonly number[], work: () => Promise<unknown>): Promise<void> {
  try {
    await work()
  } catch (error) {
    if (!isAmoError(error)) throw error
    const faults = ids.map((made) => ({ path: String(made), code: 'made_unfinished' }))
    throw new AmoError('unknown_outcome', { operation, status: error.status, faults })
  }
}

const madeShape = z.looseObject({ id, status_id: z.int() })
const created = z.looseObject({ id })
const changed = z.looseObject({ id, updated_at: z.int() })
const modeShape = z.looseObject({ mode: z.string(), is_enabled: z.boolean() })
const pointsShape = z.looseObject({ bonus_points: z.int() })

/** A new buyer in amo's words, and what has to be asked of it once it is there. */
interface NewBuyer {
  body: object
  linked: Linked
  status_id: number | undefined
}

const segmentList = (limit?: number) => ({
  operation: SEGMENT_LIST,
  key: 'segments',
  shape: segmentShape,
  parts: {},
  limit,
})

export function createCustomers(transport: Transport, directory: Directory & FieldEncoder): Customers {
  const mode = async (): Promise<string | null> => (await directory.account()).customers_mode ?? null

  /* For what amo answers with nothing, or with «no such card», while buyers are off. */
  async function requireOn(operation: string): Promise<void> {
    const now = await mode()
    if (now !== 'disabled' && now !== 'unavailable') return
    throw new AmoError('switched_off', { operation, faults: [{ path: 'customers', code: 'switched_off' }] })
  }

  const ties = createLinks(transport, 'customers')

  async function newBody(draft: Draft, input: unknown, at: string): Promise<NewBuyer> {
    const { contacts, company, segments, ...plain } = draft.read(customerInput, input, at) ?? {}
    const body = await draft.entity(directory, 'customers', plain, at, {
      ...(segments && { segments: segments.map((segment) => ({ id: segment })) }),
    })
    const linked: Linked = {
      ...(contacts?.length && { contacts: contacts.map((contact, place) => ({ id: contact, is_main: place === 0 })) }),
      ...(company !== undefined && { companies: [company] }),
    }
    return { body, linked, status_id: plain.status_id }
  }

  async function createMany(inputs: readonly CustomerInput[], options?: WriteOptions): Promise<{ id: number }[]> {
    const draft = new Draft(ADD, options)
    if (inputs.length === 0) return []
    const wanted: NewBuyer[] = []
    for (const [index, input] of inputs.entries()) {
      // oxlint-disable-next-line no-await-in-loop -- the faults are noted in the order of the input
      wanted.push(await newBody(draft, input, inputs.length === 1 ? '' : `${index}.`))
    }
    draft.finish()
    /* amo takes a buyer while they are off and tells nothing of it. */
    await requireOn(ADD)
    const body = wanted.map((one) => one.body)
    const made = await writeMany(transport, ADD, { key: 'customers', shape: madeShape, body })
    const all = made.map((one) => one.id)

    const moved = made.flatMap((one, place) => {
      const status_id = wanted[place]?.status_id
      return status_id === undefined || status_id === one.status_id ? [] : [{ id: one.id, status_id }]
    })
    if (moved.length > 0) {
      await finishing(EDIT_MANY, all, () => changeMany(transport, EDIT_MANY, { key: 'customers', body: moved }))
    }

    /* 250 ties a request. */
    const requests: (Linked & { id: number })[][] = []
    let size = TIES_AT_ONCE
    for (const [place, one] of made.entries()) {
      const linked = wanted[place]?.linked ?? {}
      const count = (linked.contacts?.length ?? 0) + (linked.companies?.length ?? 0)
      if (count === 0) continue
      if (size + count > TIES_AT_ONCE) {
        requests.push([])
        size = 0
      }
      requests.at(-1)?.push({ id: one.id, ...linked })
      size += count
    }
    for (const request of requests) {
      // oxlint-disable-next-line no-await-in-loop -- one after another
      await finishing(ADD, all, () => ties.linkMany(request))
    }
    return made.map((one) => ({ id: one.id }))
  }

  async function changeBody(draft: Draft, change: unknown, at: string) {
    const { tags, segments, ...plain } = draft.read(customerChange, change, at) ?? {}
    const add = tagNames(tags?.add ?? [])
    const remove = tagNames(tags?.remove ?? [])
    return {
      ...(await draft.entity(directory, 'customers', plain, at, {
        ...(segments && { segments: segments.map((segment) => ({ id: segment })) }),
      })),
      ...(add.length > 0 && { tags_to_add: add }),
      ...(remove.length > 0 && { tags_to_delete: remove }),
    }
  }

  function pages<K extends CustomerWith>(options: CustomerListOptions & { with?: readonly K[] } = {}) {
    const { with: keys = [], ...rest }: { with?: readonly K[] } = options
    const { limit, fields: queried, ...filters } = checked(LIST, listOptions, rest)
    return run()

    async function* run(): AsyncGenerator<Page<Embedding<Customer, K>>, void, void> {
      const { query, asked, ours } = filtersOf(filters)
      if (queried) {
        const found = await officialFieldFilter(directory, 'customers', LIST, queried)
        if (found === 'nothing') return
        Object.assign(query, found.query)
        asked.push(found.check)
      }
      const request: ListRequest<Embedding<Customer, K>> = {
        operation: LIST,
        key: 'customers',
        shape: shapeWith(keys),
        parts: { query: { ...withQuery(keys), ...query } },
        limit,
        fits: asked.length === 0 ? undefined : (customer, slack) => asked.every((check) => check(customer, slack)),
      }
      for await (const { items, rejected } of pagesOf(transport, request)) {
        const kept = items.filter((customer) => ours.every((check) => check(customer, 0)))
        if (kept.length > 0 || rejected.length > 0) yield { items: kept, rejected }
      }
    }
  }

  const transactionList = (parts: Parts, limit?: number, ids?: readonly number[]) => {
    const asked = ids && new Set(ids)
    return orNone(
      pagesOf(transport, {
        operation: parts.path ? TX_OF : TX_LIST,
        key: 'transactions',
        shape: transactionShape,
        parts,
        limit,
        fits: asked && ((one: Transaction) => asked.has(one.id)),
      }),
    )
  }
  const limitShape = z.strictObject({ limit: id.optional() })

  function transactionsOf(customer_id: number): BuyerTransactions {
    checkId(TX_OF, customer_id, 'customer_id')

    async function get(transaction: number): Promise<Transaction | null> {
      checkId(TX_ONE_OF, transaction)
      await requireOn(TX_ONE_OF)
      return getOne(transport, TX_ONE_OF, transactionShape, { path: { customer_id, id: transaction } })
    }

    async function addMany(
      inputs: readonly TransactionInput[],
      { accrueBonus }: { accrueBonus?: boolean } = {},
    ): Promise<{ id: number }[]> {
      const body = inputs.map((input, place) => {
        const at = inputs.length === 1 ? '' : `${place}.`
        const draft = new Draft(TX_ADD)
        const { catalog_elements, comment, ...rest } = draft.read(transactionInput, input, at) ?? {}
        draft.finish()
        return {
          ...rest,
          ...(comment !== undefined && { comment: keepable(comment) }),
          ...(catalog_elements && {
            _embedded: {
              catalog_elements: catalog_elements.map(({ id: element, ...metadata }) => ({ id: element, metadata })),
            },
          }),
        }
      })
      await requireOn(TX_ADD)
      return writeMany(transport, TX_ADD, {
        key: 'transactions',
        shape: created,
        path: { customer_id },
        query: { accrue_bonus: accrueBonus === true ? true : undefined },
        body,
      })
    }

    return {
      async *pages(options = {}) {
        const { limit } = checked(TX_OF, limitShape, options)
        await requireOn(TX_OF)
        yield* transactionList({ path: { customer_id } }, limit)
      },
      get,
      addMany,
      async add(input, options) {
        const [made] = await addMany([input], options)
        if (!made) throw new AmoError('unknown_outcome', { operation: TX_ADD })
        return made
      },
      async remove(transaction) {
        /* amo takes a purchase away by this address whosever buyer it names. */
        if ((await get(transaction)) === null) return false
        return removeOne(transport, TX_DROP_OF, { path: { customer_id, id: transaction } })
      },
    }
  }

  const transactions: Transactions = {
    async *pages(options = {}) {
      const shape = z.strictObject({ id: z.array(id).readonly().optional(), limit: id.optional() })
      const { id: ids, limit } = checked(TX_LIST, shape, options)
      await requireOn(TX_LIST)
      yield* transactionList({ query: { 'filter[id][]': ids } }, limit, ids)
    },
    async get(transaction) {
      checkId(TX, transaction)
      await requireOn(TX)
      return getOne(transport, TX, transactionShape, { path: { id: transaction } })
    },
    async remove(transaction) {
      checkId(TX_DROP, transaction)
      await requireOn(TX_DROP)
      return removeOne(transport, TX_DROP, { path: { id: transaction } })
    },
    of: transactionsOf,
  }

  async function createStatuses(inputs: readonly StatusInput[]): Promise<{ id: number }[]> {
    const draft = new Draft(STATUS_ADD)
    const body = inputs.map((input, place) => draft.read(statusInput, input, inputs.length === 1 ? '' : `${place}.`))
    draft.finish()
    /* amo takes a status while buyers are off. */
    await requireOn(STATUS_ADD)
    const given = body.filter((one) => one !== undefined).map((one) => ({ ...one, name: keepable(one.name) }))
    return writeMany(transport, STATUS_ADD, { key: 'statuses', shape: created, body: given })
  }

  const statuses: CustomerStatuses = {
    async all() {
      await requireOn(STATUS_LIST)
      return everyOf(transport, { operation: STATUS_LIST, key: 'statuses', shape: statusShape, parts: {} })
    },
    async get(status) {
      checkId(STATUS, status)
      await requireOn(STATUS)
      return getOne(transport, STATUS, statusShape, { path: { id: status } })
    },
    async create(input) {
      const [made] = await createStatuses([input])
      if (!made) throw new AmoError('unknown_outcome', { operation: STATUS_ADD })
      return made
    },
    createMany: createStatuses,
    async update(status, change) {
      checkId(STATUS_EDIT, status)
      const draft = new Draft(STATUS_EDIT)
      const { name, ...rest } = draft.read(statusChange, change) ?? {}
      const body = { ...rest, ...(name !== undefined && { name: draft.text(name, 255, 'name') }) }
      draft.finish()
      if (saysNothing(body)) return null
      await requireOn(STATUS_EDIT)
      return writeOne(transport, STATUS_EDIT, statusShape, { path: { id: status }, body })
    },
    async remove(status) {
      checkId(STATUS_DROP, status)
      await requireOn(STATUS_DROP)
      try {
        return await removeOne(transport, STATUS_DROP, { path: { id: status } })
      } catch (error) {
        /* amo refuses one of its own and one that is gone with the same words. */
        const isId = isAmoError(error, 'invalid') && error.faults.some(({ path }) => path === 'id')
        if (isId && (await statuses.get(status)) === null) return false
        throw error
      }
    },
  }

  async function segmentBody(draft: Draft, shape: z.ZodType<SegmentChange>, input: unknown, at: string) {
    const { name, fields: values, ...rest } = draft.read(shape, input, at) ?? {}
    const { custom_fields_values } = await draft.entity(directory, 'segments', { fields: values }, at)
    return {
      ...rest,
      ...(name !== undefined && { name: draft.text(name, 255, `${at}name`) }),
      ...(custom_fields_values !== undefined && { custom_fields_values }),
    }
  }

  async function createSegments(inputs: readonly SegmentInput[], options?: WriteOptions): Promise<Segment[]> {
    const draft = new Draft(SEGMENT_ADD, options)
    const body: object[] = []
    for (const [place, input] of inputs.entries()) {
      // oxlint-disable-next-line no-await-in-loop -- the faults are noted in the order of the input
      body.push(await segmentBody(draft, segmentInput, input, inputs.length === 1 ? '' : `${place}.`))
    }
    draft.finish()
    return writeMany(transport, SEGMENT_ADD, { key: 'segments', shape: segmentShape, body })
  }

  const segments: Segments = {
    pages: ({ limit } = {}) => pagesOf(transport, segmentList(limit)),
    all: () => everyOf(transport, segmentList()),
    async get(segment) {
      checkId(SEGMENT, segment)
      /* While buyers are off amo says that there is none. */
      await requireOn(SEGMENT)
      return getOne(transport, SEGMENT, segmentShape, { path: { id: segment } })
    },
    async create(input, options) {
      const [made] = await createSegments([input], options)
      if (!made) throw new AmoError('unknown_outcome', { operation: SEGMENT_ADD })
      return made
    },
    createMany: createSegments,
    async update(segment, change, options) {
      checkId(SEGMENT_EDIT, segment)
      const draft = new Draft(SEGMENT_EDIT, options)
      const body = await segmentBody(draft, segmentChange, change, '')
      draft.finish()
      if (saysNothing(body)) return null
      await requireOn(SEGMENT_EDIT)
      return writeOne(transport, SEGMENT_EDIT, segmentShape, { path: { id: segment }, body })
    },
    async remove(segment) {
      checkId(SEGMENT_DROP, segment)
      await requireOn(SEGMENT_DROP)
      return removeOne(transport, SEGMENT_DROP, { path: { id: segment } })
    },
  }

  return {
    async link(customer, to) {
      await requireOn(ADD)
      return ties.link(customer, to)
    },
    async unlink(customer, from) {
      await requireOn(EDIT)
      return ties.unlink(customer, from)
    },
    async links(customer, filter) {
      await requireOn(LIST)
      return ties.links(customer, filter)
    },
    async linksOf(ids, filter) {
      await requireOn(LIST)
      return ties.linksOf(ids, filter)
    },
    async linkMany(all) {
      await requireOn(ADD)
      return ties.linkMany(all)
    },
    async unlinkMany(all) {
      await requireOn(EDIT)
      return ties.unlinkMany(all)
    },

    mode,
    async setMode(wanted, enabled = true) {
      const shape = z.strictObject({ mode: z.enum(['segments', 'periodicity']), is_enabled: z.boolean() })
      const body = checked(MODE, shape, { mode: wanted, is_enabled: enabled })
      try {
        await writeOne(transport, MODE, modeShape, { body })
      } finally {
        await directory.forget('account')
      }
    },

    async get(customer, { with: keys = [] } = {}) {
      checkId(ONE, customer)
      return getOne(transport, ONE, shapeWith(keys), { path: { id: customer }, query: withQuery(keys) })
    },

    async byIds(ids, { with: keys = [] } = {}) {
      const all = [...new Set(ids)]
      for (const one of all) checkId(LIST, one)
      const found = new Map<number, Embedding<Customer, (typeof keys)[number]>>()
      const chunks = Array.from({ length: Math.ceil(all.length / IDS_AT_ONCE) }, async (_, index) => {
        const chunk = all.slice(index * IDS_AT_ONCE, (index + 1) * IDS_AT_ONCE)
        for await (const { items, rejected } of pages({ with: keys, id: chunk })) {
          /* Left out, it would pass for one that does not exist. */
          if (rejected.length > 0) {
            const faults = [{ path: '_embedded.customers', code: 'unreadable' }]
            throw new AmoError('unavailable', { operation: LIST, faults })
          }
          for (const item of items) found.set(item.id, item)
        }
      })
      await Promise.all(chunks)
      return found
    },

    pages,

    async create(input, options) {
      const [made] = await createMany([input], options)
      if (!made) throw new AmoError('unknown_outcome', { operation: ADD })
      return made
    },
    createMany,

    async update(customer, change, options) {
      checkId(EDIT, customer)
      const draft = new Draft(EDIT, options)
      const body = await changeBody(draft, change, '')
      draft.finish()
      if (saysNothing(body)) return null
      await requireOn(EDIT)
      return readBody(changed, EDIT, await transport.send(EDIT, { path: { id: customer }, body }))
    },

    async updateMany(changes, options) {
      const draft = new Draft(EDIT_MANY, options)
      const body: { id: number }[] = []
      for (const [place, { id: customer, ...change }] of changes.entries()) {
        // oxlint-disable-next-line no-await-in-loop -- the faults are noted in the order of the input
        body.push({ id: customer, ...(await changeBody(draft, change, `${place}.`)) })
      }
      draft.finish()
      if (body.length > 0) await requireOn(EDIT_MANY)
      return changeMany(transport, EDIT_MANY, { key: 'customers', body })
    },

    /* The notes and tags of buyers are read as nothing while buyers are off. */
    notes(customer) {
      const notes = createNotes(transport, 'customers', customer)
      return {
        ...notes,
        async get(noteId, options) {
          await requireOn(LIST)
          return notes.get(noteId, options)
        },
        async *pages(options) {
          await requireOn(LIST)
          yield* notes.pages(options)
        },
      }
    },
    get tags() {
      const tags = createTags(transport, 'customers')
      return {
        ...tags,
        async *pages(options?: Parameters<Tags['pages']>[0]) {
          await requireOn(LIST)
          yield* tags.pages(options)
        },
      }
    },

    async subscribers(customer) {
      await requireOn(SUBSCRIBERS)
      return subscribersOf(transport, 'customers', customer)
    },

    async bonusPoints(customer, change) {
      checkId(POINTS, customer)
      const body = checked(POINTS, points, change)
      return (await writeOne(transport, POINTS, pointsShape, { path: { id: customer }, body })).bonus_points
    },

    transactions,
    statuses,
    segments,
  }
}
