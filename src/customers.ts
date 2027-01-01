import { z } from '#zod'

import { readBody } from './answers.ts'
import { mapByIds } from './by-ids.ts'
import { createTransactions, changePoints, type PointsChange, type Transactions } from './customers/purchases.ts'
import { createSegments, createStatuses, type CustomerStatuses, type Segments } from './customers/statuses.ts'
import { type Asked, createBuyersSwitch } from './customers/switch.ts'
import type { Directory, FieldEncoder } from './directory.ts'
import type { Embedding } from './entities.ts'
import { AmoError, isAmoError } from './errors.ts'
import type { FieldInputs, WriteOptions } from './fields.ts'
import {
  amongOf,
  checkQuery,
  type FieldQueries,
  fieldQueries,
  type ItemCheck,
  namesOf,
  officialFieldFilter,
  type Range,
  withinOf,
  timeShape,
} from './filters.ts'
import { Draft, NAME_LIMIT, seconds, tagNames } from './inputs.ts'
import { createLinks, type Linked, type Links, type Subscriber, subscribersOf } from './links.ts'
import { createNotes, type Notes } from './notes.ts'
import { inRange, type ListRequest, type Page, pagesOf, rangeQuery, type TimeRange } from './pages.ts'
import { paidTransport } from './paid.ts'
import {
  afterWrite,
  type Changed,
  changeMany,
  checked,
  checkId,
  getOne,
  saysNothing,
  writeFresh,
  writeMany,
  writeOne,
} from './requests.ts'
import { elementLinks, filledFieldShape, selfLinks } from './shapes/common.ts'
import { extra, softObject } from './shapes/soft.ts'
import { createTags, type Tags } from './tags.ts'
import type { Parts, Transport } from './transport.ts'

/* BUYERS («Покупатели»): cards of their own with purchases, bonus points and, by the mode of the account, statuses
   (`periodicity`) or segments (`segments`). The mode is a switch: `mode()` tells it, and what it does not allow is refused as
   `switched_off`, naming `customers` or `customers_mode`, never answered with nothing (customers/switch.ts). Notes of a
   buyer: `notes(id)`; tasks: `tasks` with `entity_type: 'customers'`; fields: `directory.fields('customers' | 'segments')`.
   amo removes a buyer only by its own page: `createPrivate(amo).remove('customers', ids)`. */

const id = z.int().positive()
const links = z.array(softObject({ id })).optional()

export const customerShape = softObject({
  id,
  name: z.string().nullable(),
  responsible_user_id: z.int(),
  /** `null` of a buyer somebody made while buyers were off. */
  status_id: z.int().nullish(),
  /** When the next purchase is expected: amo asks for it in the mode `periodicity`. A buyer with no date may come with
   *  a moment before the year one, which is read as `null`. */
  next_date: z
    .int()
    .nullish()
    .transform((moment) => (typeof moment === 'number' && moment < 0 ? null : moment)),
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
  next_price_with_minor_units: extra(z.number().nullable()),
  ltv_with_minor_units: extra(z.number().nullable()),
  average_check_with_minor_units: extra(z.number().nullable()),
  labor_cost: extra(z.number().nullable()),
  account_id: extra(z.int()),
  _links: selfLinks,
  /** Bonus points stand here too, as the field with the code `POINTS`, once any have been given. */
  custom_fields_values: z.array(filledFieldShape).nullable(),
  _embedded: softObject({
    tags: z.array(softObject({ id, name: z.string(), color: extra(z.string().nullable()) })).optional(),
    segments: links,
    contacts: z.array(softObject({ id, is_main: z.boolean().optional() })).optional(),
    companies: links,
    catalog_elements: elementLinks,
  }),
})
export type Customer = z.infer<typeof customerShape>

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

export type CustomerWith = 'contacts' | 'companies' | 'catalog_elements'

export interface CustomerListOptions {
  with?: readonly CustomerWith[]
  /** amo's search. Three characters at least: by fewer amo finds nothing. */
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
  /** This page alone, by one request: for whoever keeps his place himself. It comes also when nothing on it is what was
   *  asked (`count` tells how many there were), an empty one does not. */
  page?: number
}

export interface Customers extends Links {
  /** `disabled`, `segments`, `periodicity` or `unavailable` (the plan has none), remembered for minutes. */
  mode: () => Promise<string | null>
  /**
   * Switches buyers on in one of the two modes, or off. Only an administrator may; a plan without the mode is
   * `switched_off`. **Switching them on for the first time makes the lists of products, invoices and own legal people, and
   * switches products on.**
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
   * buyers are made all the same**: `unknown_outcome`, the faults at `id` naming them.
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

const TIES_AT_ONCE = 250

const users = z.union([whole, z.array(whole).readonly()]).optional()
const time = timeShape.optional()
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
  page: id.optional(),
})

type Check = ItemCheck<Customer>
type Query = { -readonly [K in keyof NonNullable<Parts['query']>]: NonNullable<Parts['query']>[K] }

/* ASKED OF amo OR SORTED OUT HERE: one place for both, to move a filter when amo learns it. What amo obeys (seen with the
   paid filter off) it is asked, and what comes back is checked; what it ignores is sorted out of what it gives. The moment
   of change is both: an account with the paid filter obeys it, ours pass it over. */
function filtersOf(options: z.infer<typeof listOptions>): { query: Query; asked: Check[]; ours: Check[] } {
  const { id: ids, name, status_id, created_by, created, next_date, next_price } = options
  checkQuery(LIST, options.query)
  const query: Query = {
    query: options.query,
    'filter[id][]': ids,
    ...(status_id !== undefined && { 'filter[status_id][]': [status_id].flat() }),
    ...rangeQuery(LIST, 'created_at', created),
    ...rangeQuery(LIST, 'next_date', next_date),
    ...rangeQuery(LIST, 'updated_at', options.updated),
  }
  /* Not asked of amo, and read as moments all the same: milliseconds would find nothing. */
  rangeQuery(LIST, 'closest_task_at', options.closestTask)

  const asked: (Check | undefined)[] = [
    amongOf(ids, (customer) => customer.id),
    amongOf(status_id, (customer) => customer.status_id ?? -1),
    withinOf(created, (customer) => customer.created_at),
    withinOf(next_date, (customer) => customer.next_date),
  ]
  const ours: (Check | undefined)[] = [
    amongOf(options.responsible_user_id, (customer) => customer.responsible_user_id),
    amongOf(options.updated_by, (customer) => customer.updated_by ?? -1),
    withinOf(options.updated, (customer) => customer.updated_at),
    withinOf(options.closestTask, (customer) => customer.closest_task_at),
  ]

  if (name !== undefined) {
    const { wanted, has } = namesOf(LIST, name)
    query['filter[name][]'] = wanted
    asked.push((customer) => has(customer.name))
  }
  const authors = amongOf<Customer>(created_by, (customer) => customer.created_by ?? -1)
  /* A nought amo takes for no filter at all. */
  if (created_by !== undefined && ![created_by].flat().includes(0)) {
    query['filter[created_by][]'] = [created_by].flat()
    asked.push(authors)
  } else ours.push(authors)
  if (next_price !== undefined) {
    const range = typeof next_price === 'number' ? { from: next_price, to: next_price } : next_price
    if (typeof next_price === 'number') query['filter[next_price]'] = next_price
    else {
      query['filter[next_price][from]'] = next_price.from
      query['filter[next_price][to]'] = next_price.to
    }
    asked.push((customer) => inRange(customer.next_price ?? 0, range))
  }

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

/* While buyers are off amo takes a new one without a status and says nothing of it. */
const madeShape = softObject({ id, status_id: z.int().nullish() })
const changed = softObject({ id, updated_at: z.int() })

/** The faults of a request of ties with each buyer named by its place in the input, in the input's words. */
function atInput(error: unknown, at: (card: number) => string): unknown {
  if (!isAmoError(error)) return error
  const faults = error.faults.map((fault) => {
    const path = fault.path
      .replace(/(?<=^\d+\.)companies\.0$/u, 'company')
      .replace(/^(?<card>\d+)\./u, (_, card: string) => at(Number(card)))
    return { ...fault, path }
  })
  const { operation, status, reason } = error
  return new AmoError(error.kind, { operation, status, faults, reason })
}

const modeShape = softObject({ mode: z.string(), is_enabled: z.boolean() })

/** A new buyer in amo's words, and what has to be asked of it once it is there. */
interface NewBuyer {
  body: object
  linked: Linked
  status_id: number | undefined
}

/** `asked` is one for a client: see customers/switch.ts. */
export function createCustomers(
  transport: Transport,
  directory: Directory & FieldEncoder,
  asked: Asked = { at: Number.NEGATIVE_INFINITY },
): Customers {
  const gate = createBuyersSwitch(transport, directory, asked)
  const buyers = gate.transport
  const ties = createLinks(buyers, 'customers')

  async function newBody(draft: Draft, input: unknown, at: string): Promise<NewBuyer> {
    const { contacts, company, segments, ...plain } = draft.read(customerInput, input, at) ?? {}
    const body = await draft.entity(directory, 'customers', plain, at, {
      ...(segments && { segments: segments.map((segment) => ({ id: segment })) }),
    })
    /* One named twice would take the main one's place. */
    const people = [...new Set(contacts)]
    if (people.length + (company === undefined ? 0 : 1) > TIES_AT_ONCE) draft.fault(`${at}contacts`, 'too_many')
    const linked: Linked = {
      ...(people.length > 0 && { contacts: people.map((contact, place) => ({ id: contact, is_main: place === 0 })) }),
      ...(company !== undefined && { companies: [company] }),
    }
    return { body, linked, status_id: plain.status_id }
  }

  async function createMany(inputs: readonly CustomerInput[], options?: WriteOptions): Promise<{ id: number }[]> {
    let wanted: NewBuyer[] = []
    const build = async () => {
      const draft = new Draft(ADD, options)
      wanted = []
      for (const [index, input] of inputs.entries()) {
        // oxlint-disable-next-line no-await-in-loop -- the faults are noted in the order of the input
        wanted.push(await newBody(draft, input, inputs.length === 1 ? '' : `${index}.`))
      }
      draft.finish()
      return wanted.map((one) => one.body)
    }
    const made = await writeFresh(directory, build, (body) =>
      writeMany(buyers, ADD, { key: 'customers', shape: madeShape, body }),
    )
    const all = made.map((one) => one.id)
    /* amo takes a new buyer while they are off and tells no status of him: he lies hidden until they are on again, so he
       is not told as made. The next call asks the account anew. */
    if (made.some((one) => one.status_id === null || one.status_id === undefined)) {
      await directory.forget('account')
      const faults = [
        ...all.map((hidden) => ({ path: 'id', code: String(hidden) })),
        { path: 'customers', code: 'switched_off' },
      ]
      throw new AmoError('unknown_outcome', { operation: ADD, faults })
    }

    const moved = made.flatMap((one, place) => {
      const status_id = wanted[place]?.status_id
      return status_id === undefined || status_id === one.status_id ? [] : [{ id: one.id, status_id }]
    })
    if (moved.length > 0) {
      await afterWrite(
        EDIT_MANY,
        async () => {
          const told = await changeMany(buyers, EDIT_MANY, { key: 'customers', body: moved })
          const faults = told
            .filter((one) => one.outcome !== 'written')
            .map((one) => ({ path: `${one.id}.status_id`, code: one.outcome }))
          if (faults.length > 0) throw new AmoError('unknown_outcome', { operation: EDIT_MANY, faults })
        },
        all,
      )
    }

    /* 250 ties a request. */
    const requests: { cards: (Linked & { id: number })[]; places: number[] }[] = []
    let size = TIES_AT_ONCE
    for (const [place, one] of made.entries()) {
      const linked = wanted[place]?.linked ?? {}
      const count = (linked.contacts?.length ?? 0) + (linked.companies?.length ?? 0)
      if (count === 0) continue
      if (size + count > TIES_AT_ONCE) {
        requests.push({ cards: [], places: [] })
        size = 0
      }
      requests.at(-1)?.cards.push({ id: one.id, ...linked })
      requests.at(-1)?.places.push(place)
      size += count
    }
    for (const { cards, places } of requests) {
      /* The faults of the ties name a buyer by its place in the request: the caller knows the place in `inputs`. */
      const named = (error: unknown) => atInput(error, (card) => (inputs.length === 1 ? '' : `${places[card]}.`))
      const tie = () =>
        ties.linkMany(cards).catch((error: unknown) => {
          throw named(error)
        })
      // oxlint-disable-next-line no-await-in-loop -- one after another
      await afterWrite(ADD, tie, all)
    }
    return made.map((one) => ({ id: one.id }))
  }

  async function changeBody(draft: Draft, change: unknown, at: string) {
    const { tags, segments, ...plain } = draft.read(customerChange, change, at) ?? {}
    draft.renamed(plain.name, at)
    /* amo cuts a long name in silence. */
    const named = (names: readonly string[] = [], path: string) =>
      tagNames(names.map((name, place) => draft.text(name, NAME_LIMIT, `${at}${path}.${place}`)))
    const add = named(tags?.add, 'tags.add')
    const remove = named(tags?.remove, 'tags.remove')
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
    const { limit, page, fields: queried, ...filters } = checked(LIST, listOptions, rest)
    return run()

    async function* run(): AsyncGenerator<Page<Embedding<Customer, K>>, void, void> {
      const { query, asked: kept, ours } = filtersOf(filters)
      if (queried) {
        const found = await officialFieldFilter(directory, 'customers', LIST, queried)
        if (found === 'nothing') return
        Object.assign(query, found.query)
        kept.push(found.check)
      }
      const request: ListRequest<Embedding<Customer, K>> = {
        operation: LIST,
        key: 'customers',
        shape: shapeWith(keys),
        parts: { query: { ...withQuery(keys), ...query } },
        limit,
        page,
        fits: kept.length === 0 ? undefined : (customer, slack) => kept.every((check) => check(customer, slack)),
      }
      for await (const { items, rejected, ...told } of pagesOf(buyers, request)) {
        const sorted = items.filter((customer) => ours.every((check) => check(customer, 0)))
        if (sorted.length > 0 || rejected.length > 0 || page !== undefined) yield { items: sorted, rejected, ...told }
      }
    }
  }

  return {
    ...ties,

    mode: gate.mode,
    async setMode(mode, enabled = true) {
      const shape = z.strictObject({ mode: z.enum(['segments', 'periodicity']), is_enabled: z.boolean() })
      const body = checked(MODE, shape, { mode, is_enabled: enabled })
      let told: z.infer<typeof modeShape>
      try {
        told = await writeOne(paidTransport(transport, directory, 'customers'), MODE, modeShape, { body })
      } finally {
        await directory.forget('account')
      }
      if (told.is_enabled === enabled && (!enabled || told.mode === mode)) return
      throw new AmoError('unknown_outcome', { operation: MODE, faults: [{ path: 'mode', code: 'not_set' }] })
    },

    async get(customer, { with: keys = [] } = {}) {
      checkId(ONE, customer)
      return getOne(buyers, ONE, shapeWith(keys), { path: { id: customer }, query: withQuery(keys) })
    },

    byIds: (ids, { with: keys = [] } = {}) =>
      mapByIds(LIST, 'customers', ids, (chunk) => pages({ with: keys, id: chunk })),

    pages,

    async create(input, options) {
      const [made] = await createMany([input], options)
      if (!made) throw new AmoError('unknown_outcome', { operation: ADD })
      return made
    },
    createMany,

    async update(customer, change, options) {
      checkId(EDIT, customer)
      const build = async () => {
        const draft = new Draft(EDIT, options)
        const body = await changeBody(draft, change, '')
        draft.finish()
        return body
      }
      return writeFresh(directory, build, async (body) =>
        saysNothing(body) ? null : readBody(changed, EDIT, await buyers.send(EDIT, { path: { id: customer }, body })),
      )
    },

    async updateMany(changes, options) {
      const build = async () => {
        const draft = new Draft(EDIT_MANY, options)
        const body: { id: number }[] = []
        for (const [place, { id: customer, ...change }] of changes.entries()) {
          // oxlint-disable-next-line no-await-in-loop -- the faults are noted in the order of the input
          body.push({ id: customer, ...(await changeBody(draft, change, `${place}.`)) })
        }
        draft.finish()
        return body
      }
      return writeFresh(directory, build, (body) =>
        changeMany(buyers, EDIT_MANY, { key: 'customers', body, isBatch: true }),
      )
    },

    notes: (customer) => createNotes(buyers, 'customers', customer),
    get tags() {
      return createTags(buyers, 'customers')
    },
    subscribers: (customer) => subscribersOf(buyers, 'customers', customer),
    bonusPoints: (customer, change) => changePoints(buyers, customer, change),

    transactions: createTransactions(buyers),
    statuses: createStatuses(gate),
    segments: createSegments(gate, directory),
  }
}
