import { z } from '#zod'

import { readBody } from './answers.ts'
import type { Directory, FieldEncoder } from './directory.ts'
import { AmoError, type Fault, isAmoError } from './errors.ts'
import {
  chained,
  chunksOf,
  inRange,
  type ListRequest,
  type Page,
  pagesOf,
  rangeQuery,
  type TimeRange,
} from './pages.ts'
import { checked } from './requests.ts'
import type { EntityType, FieldsOf, FilledField } from './shapes/common.ts'
import type { Field } from './shapes/setup.ts'
import { softObject } from './shapes/soft.ts'
import { keepable, trimmed } from './text.ts'
import type { Parts, Transport } from './transport.ts'

/* THE FILTERS OF THE LISTS OF CARDS. amo takes most of them from anybody; the filter by custom fields is a paid package of the
   account. With it the official list is asked; without it amo's own page, where the same filter is free, names the cards, and
   the official list reads them. Which way it went is not seen from outside, what comes back is checked here in both. */

/** Both ends included. */
export interface Range {
  from?: number
  to?: number
}

export type FieldQueryPart = string | number | { enum_id: number }

/**
 * What the value of a custom field has to be, by its type:
 * - texts, links, phones, mails: the whole value as it is kept, whatever the case; several are any of them;
 * - numbers and sums: one, several or a range;
 * - a date and a date with time: a range of seconds;
 * - a checkbox: a boolean;
 * - a list: an option by its text or `{ enum_id }`, several are any of them.
 * Fields of other types (an address by parts, a legal entity, a birthday, …) amo does not filter by.
 */
export type FieldQuery = boolean | FieldQueryPart | readonly FieldQueryPart[] | Range

/** By the id of the field or its code. All of them have to hold. */
export type FieldQueries = Readonly<Record<number | string, FieldQuery>>

export interface ListOptions {
  /** amo's search: names, phones, mails, fields. A phone goes by its digits, also by its end, not by another prefix. Three
   *  characters at least: by fewer amo finds nothing. */
  query?: string
  id?: readonly number[]
  /** The whole name, whatever the case; a part finds nothing. */
  name?: string | readonly string[]
  /** 0: nobody. The deals among the incoming requests have nobody and are left out all the same, unless `statuses` names
   *  their stage. */
  responsible_user_id?: number | readonly number[]
  /** 0: a robot, or whoever wrote with a key. */
  created_by?: number | readonly number[]
  updated_by?: number | readonly number[]
  created?: TimeRange
  updated?: TimeRange
  /** The soonest task that is not done. */
  closestTask?: TimeRange
  fields?: FieldQueries
  /** `id` by default: by `updated_at` a card changed meanwhile moves to another page. In either order a deletion shifts
   *  the rest by one, and a card at the border of two pages may be missed. amo orders only deals by `created_at`. A
   *  search (`query`) of contacts or companies in another order than from the oldest reads all it finds first. */
  order?: 'id' | 'updated_at'
  direction?: 'asc' | 'desc'
  /** 250 by default, amo gives no more. */
  limit?: number
  /** This page alone, by one request: for whoever keeps his place himself. It comes also when nothing on it is what was
   *  asked (`count` tells how many there were), an empty one does not.
   *  Refused (`not_one_request`) where the library reads more than one: `fields` without the paid filter of the account, a
   *  search of contacts or companies in another order than from the oldest. */
  page?: number
}

export interface LeadListOptions extends Omit<ListOptions, 'order'> {
  order?: 'id' | 'updated_at' | 'created_at'
  /** A sum, or a range of sums. */
  price?: number | Range
  pipeline_id?: number | readonly number[]
  /** Any of these pairs. The only way to meet the deals among the incoming requests in a list: name their stage. */
  statuses?: readonly { pipeline_id: number; status_id: number }[]
  closed?: TimeRange
}

const number = z.number()
const range = z.strictObject({ from: number.optional(), to: number.optional() })
/** `TimeRange` in its shape. */
export const timeShape = z.strictObject({
  from: z.int().optional(),
  to: z.int().optional(),
  exact: z.boolean().optional(),
})
const one = z.int().positive()
const user = z.int().nonnegative()
const users = z.union([user, z.array(user).readonly()]).optional()
const text = z.string().min(1)
const fieldPart = z.union([text, number, z.strictObject({ enum_id: one })])
const fieldQuery = z.union([z.boolean(), fieldPart, z.array(fieldPart).readonly(), range])
/** `FieldQueries` in their shape, for the options of another list. */
export const fieldQueries = z.record(z.string(), fieldQuery)

const common = {
  query: z.string().min(1).optional(),
  id: z.array(one).readonly().optional(),
  name: z.union([text, z.array(text).readonly()]).optional(),
  responsible_user_id: users,
  created_by: users,
  updated_by: users,
  created: timeShape.optional(),
  updated: timeShape.optional(),
  closestTask: timeShape.optional(),
  fields: fieldQueries.optional(),
  order: z.enum(['id', 'updated_at']).optional(),
  direction: z.enum(['asc', 'desc']).optional(),
  limit: one.optional(),
  page: one.optional(),
}
export const listOptions = z.strictObject(common)
export const leadListOptions = z.strictObject({
  ...common,
  order: z.enum(['id', 'updated_at', 'created_at']).optional(),
  price: z.union([number.nonnegative(), range]).optional(),
  pipeline_id: z.union([one, z.array(one).readonly()]).optional(),
  statuses: z
    .array(z.strictObject({ pipeline_id: one, status_id: one }))
    .readonly()
    .optional(),
  closed: timeShape.optional(),
})

/** What a card has to hold to be filtered by. */
export interface Filterable {
  id: number
  name: string | null
  responsible_user_id: number
  created_by?: number | null
  updated_by?: number | null
  created_at: number
  updated_at: number
  closest_task_at?: number | null
  custom_fields_values: readonly FilledField[] | null
  price?: number | null
  pipeline_id?: number
  status_id?: number
  closed_at?: number | null
}

type Check = (card: Filterable, slack: 0 | 1) => boolean
type FieldCheck = (card: Pick<Filterable, 'custom_fields_values'>, slack: 0 | 1) => boolean
type Mutable<T> = { -readonly [K in keyof T]: T[K] }
type Query = Mutable<NonNullable<Parts['query']>>
type Form = Mutable<NonNullable<Parts['form']>>

const isList = <T>(value: T | readonly T[]): value is readonly T[] => Array.isArray(value)
const several = <T>(value: T | readonly T[]): readonly T[] => (isList(value) ? value : [value])

/* A text as amo would have kept it: written so, it is found so. */
const kept = (given: string): string => trimmed(keepable(given))
/* `{}` asks nothing: amo is told nothing, so nothing may be expected of what it gives. */
const isOpen = ({ from, to }: { from?: number | undefined; to?: number | undefined }) =>
  from === undefined && to === undefined
const LEAST_QUERY = 3

/* THE CHECKS EVERY LIST SHARES: what is refused before amo is asked, and what an item has to hold. */

export type ItemCheck<T> = (item: T, slack: 0 | 1) => boolean

/** amo's search finds nothing by fewer than three characters, and answers as if it had looked. */
export function checkQuery(operation: string, query: string | undefined): void {
  if (query === undefined || Array.from(query.trim()).length >= LEAST_QUERY) return
  throw new AmoError('invalid', { operation, faults: [{ path: 'query', code: 'too_short' }] })
}

/** The whole names to ask for, as amo would have kept them, and whether a name is one of them. */
export function namesOf(
  operation: string,
  name: string | readonly string[],
): { wanted: string[]; has: (name: string | null | undefined) => boolean } {
  const wanted = several(name).map(kept)
  if (!wanted.every(Boolean)) throw new AmoError('invalid', { operation, faults: [{ path: 'name', code: 'empty' }] })
  const set = new Set(wanted.map((given) => given.toLowerCase()))
  return { wanted, has: (held) => set.has(kept(held ?? '').toLowerCase()) }
}

/** Is it one of those asked for? `undefined` when nothing is asked. */
export function amongOf<T>(
  asked: number | readonly number[] | undefined,
  of: (item: T) => number,
): ItemCheck<T> | undefined {
  if (asked === undefined) return undefined
  const wanted = new Set(several(asked))
  return (item) => wanted.has(of(item))
}

/** Is it within the borders? `undefined` when none is named: `{}` asks nothing. */
export function withinOf<T>(
  asked: TimeRange | undefined,
  at: (item: T) => number | null | undefined,
): ItemCheck<T> | undefined {
  if (!asked || isOpen(asked)) return undefined
  return (item, slack) => {
    const moment = at(item)
    return moment !== null && moment !== undefined && inRange(moment, asked, slack)
  }
}

/* Everything amo takes without the package: what it asks and what each card is checked against. */
function official(operation: string, options: z.infer<typeof leadListOptions>): { query: Query; checks: Check[] } {
  checkQuery(operation, options.query)
  const query: Query = {
    query: options.query,
    ...rangeQuery(operation, 'created_at', options.created),
    ...rangeQuery(operation, 'updated_at', options.updated),
    ...rangeQuery(operation, 'closest_task_at', options.closestTask),
    ...rangeQuery(operation, 'closed_at', options.closed),
    [`order[${options.order ?? 'id'}]`]: options.direction ?? 'asc',
  }
  const checks: Check[] = []

  const ofList = (name: string, asked: number | readonly number[] | undefined, value: (card: Filterable) => number) => {
    const check = amongOf(asked, value)
    if (asked === undefined || !check) return
    query[`filter[${name}][]`] = several(asked)
    checks.push(check)
  }
  ofList('id', options.id, (card) => card.id)
  ofList('responsible_user_id', options.responsible_user_id, (card) => card.responsible_user_id)
  ofList('created_by', options.created_by, (card) => card.created_by ?? -1)
  ofList('updated_by', options.updated_by, (card) => card.updated_by ?? -1)
  ofList('pipeline_id', options.pipeline_id, (card) => card.pipeline_id ?? -1)
  if (options.name !== undefined) {
    const { wanted, has } = namesOf(operation, options.name)
    query['filter[name][]'] = wanted
    checks.push((card) => has(card.name))
  }
  if (options.statuses !== undefined) {
    /* Nobody asked for is nobody found: without its pairs amo would give everything. */
    if (options.statuses.length === 0) query['filter[statuses][]'] = []
    for (const [place, { pipeline_id, status_id }] of options.statuses.entries()) {
      query[`filter[statuses][${place}][pipeline_id]`] = pipeline_id
      query[`filter[statuses][${place}][status_id]`] = status_id
    }
    const pairs = new Set(options.statuses.map(({ pipeline_id, status_id }) => `${pipeline_id}:${status_id}`))
    checks.push((card) => pairs.has(`${card.pipeline_id}:${card.status_id}`))
  }
  const { price } = options
  if (typeof price === 'number') {
    query['filter[price]'] = price
    checks.push((card) => (card.price ?? 0) === price)
  } else if (price !== undefined) {
    query['filter[price][from]'] = price.from
    query['filter[price][to]'] = price.to
    checks.push((card) => inRange(card.price ?? 0, price))
  }
  const within = (asked: TimeRange | undefined, at: (card: Filterable) => number | null | undefined): void => {
    const check = withinOf(asked, at)
    if (check) checks.push(check)
  }
  within(options.created, (card) => card.created_at)
  within(options.updated, (card) => card.updated_at)
  within(options.closestTask, (card) => card.closest_task_at)
  within(options.closed, (card) => card.closed_at)
  return { query, checks }
}

/* CUSTOM FIELDS. */

type Wanted =
  | { kind: 'text'; values: string[] }
  | { kind: 'number'; values: number[] | undefined; range: Range }
  | { kind: 'date'; range: TimeRange }
  | { kind: 'checkbox'; checked: boolean }
  | { kind: 'option'; enums: number[] }
type FieldFilter = Wanted & { id: number }
/* Options as they were asked for: their ids are yet to be looked up. */
interface Options {
  kind: 'options'
  parts: readonly FieldQueryPart[]
}

const TEXTS: ReadonlySet<string> = new Set(['text', 'url', 'textarea', 'streetaddress', 'tracking_data', 'multitext'])
const NUMBERS: ReadonlySet<string> = new Set(['numeric', 'monetary'])
const OPTIONS: ReadonlySet<string> = new Set(['select', 'radiobutton', 'multiselect', 'category'])
/* Longer than any sum or number amo keeps. A border left out is not read by the page, nor a bare 0. */
const ENDLESS = 999_999_999_999_999

const isRange = (input: z.infer<typeof fieldQuery>): input is z.infer<typeof range> =>
  typeof input === 'object' && !Array.isArray(input) && !('enum_id' in input)

/* Milliseconds would find nothing, in silence. */
const isMoment = (end: number | undefined) => end === undefined || (Number.isSafeInteger(end) && end < 100_000_000_000)

/* As a write takes a number: `Number` would read a blank as 0 and `0x10` as 16. */
const numberOf = (part: FieldQueryPart): number =>
  typeof part === 'number' || (typeof part === 'string' && /^-?\d+(?:\.\d+)?$/u.test(part)) ? Number(part) : Number.NaN

/** What is asked of one field, or what is wrong with it. */
function wantedOf(field: Field, input: z.infer<typeof fieldQuery>): Wanted | Options | string {
  if (field.type === 'checkbox') return typeof input === 'boolean' ? { kind: 'checkbox', checked: input } : 'wrong_kind'
  if (typeof input === 'boolean') return 'wrong_kind'
  if (isRange(input) && isOpen(input)) return 'empty'
  if (field.type === 'date' || field.type === 'date_time') {
    if (!isRange(input)) return 'wrong_kind'
    const { from, to } = input
    return isMoment(from) && isMoment(to) ? { kind: 'date', range: input } : 'not_seconds'
  }
  if (NUMBERS.has(field.type)) {
    if (isRange(input)) return { kind: 'number', values: undefined, range: input }
    const values = several(input).map(numberOf)
    return values.every(Number.isFinite) ? { kind: 'number', values, range: {} } : 'wrong_kind'
  }
  if (isRange(input)) return 'wrong_kind'
  if (TEXTS.has(field.type)) {
    const parts = several(input)
    if (!parts.every((part) => typeof part !== 'object')) return 'wrong_kind'
    const values = parts.map((part) => kept(String(part)))
    return values.every(Boolean) ? { kind: 'text', values } : 'empty'
  }
  return OPTIONS.has(field.type) ? { kind: 'options', parts: several(input) } : 'not_filterable'
}

/** The ids of the options asked for, or what is wrong: looked up as for a write, a category among its branches and an
 *  option younger than the memory asked for anew. */
async function enumsOf(
  directory: FieldEncoder,
  of: FieldsOf,
  field: Field,
  parts: readonly FieldQueryPart[],
): Promise<number[] | string> {
  const enums: number[] = []
  for (const part of parts) {
    const given = typeof part === 'object' ? part : String(part)
    const input = field.type === 'multiselect' ? [given] : given
    // oxlint-disable-next-line no-await-in-loop -- the dictionary is asked once and then answers from memory
    const { encoded, problems } = await directory.encode(of, { [field.id]: input })
    const [problem] = problems
    if (problem) return problem.code
    const found = encoded[0]?.values?.[0]?.enum_id
    if (found !== undefined) enums.push(found)
  }
  return enums
}

async function fieldFilters(
  directory: Directory & FieldEncoder,
  type: FieldsOf,
  operation: string,
  fields: FieldQueries,
): Promise<FieldFilter[]> {
  const faults: Fault[] = []
  const found: FieldFilter[] = []
  for (const [key, input] of Object.entries(fields)) {
    // oxlint-disable-next-line no-await-in-loop -- the dictionary is asked once and then answers from memory
    const field = await directory.field(type, key)
    if (!field) {
      faults.push({ path: `fields.${key}`, code: 'unknown_field' })
      continue
    }
    let wanted = wantedOf(field, checked(operation, fieldQuery, input))
    if (typeof wanted !== 'string' && wanted.kind === 'options') {
      // oxlint-disable-next-line no-await-in-loop -- the dictionary is asked once and then answers from memory
      const enums = await enumsOf(directory, type, field, wanted.parts)
      wanted = typeof enums === 'string' ? enums : { kind: 'option', enums }
    }
    if (typeof wanted === 'string') faults.push({ path: `fields.${key}`, code: wanted })
    else found.push({ id: field.id, ...wanted })
  }
  if (faults.length > 0) throw new AmoError('invalid', { operation, faults })
  return found
}

const isEmpty = (filter: FieldFilter): boolean =>
  (filter.kind === 'text' && filter.values.length === 0) ||
  (filter.kind === 'option' && filter.enums.length === 0) ||
  (filter.kind === 'number' && filter.values?.length === 0)

function checkOf(filter: FieldFilter): FieldCheck {
  const valuesOf = (card: Pick<Filterable, 'custom_fields_values'>) =>
    card.custom_fields_values?.find(({ field_id }) => field_id === filter.id)?.values ?? []
  if (filter.kind === 'text') {
    const set = new Set(filter.values.map((value) => value.toLowerCase()))
    return (card) => valuesOf(card).some(({ value }) => set.has(String(value).toLowerCase()))
  }
  if (filter.kind === 'number') {
    const set = filter.values && new Set(filter.values)
    return (card) =>
      valuesOf(card).some(({ value }) => (set ? set.has(Number(value)) : inRange(Number(value), filter.range)))
  }
  if (filter.kind === 'date')
    return (card, slack) => valuesOf(card).some(({ value }) => inRange(Number(value), filter.range, slack))
  if (filter.kind === 'checkbox') return (card) => filter.checked === valuesOf(card).some(({ value }) => value === true)
  const set = new Set(filter.enums)
  return (card) => valuesOf(card).some(({ enum_id }) => enum_id != null && set.has(enum_id))
}

/** For the official list of an account with the package. A switched-off checkbox it has not been seen to find. */
function officialFields(filters: readonly FieldFilter[]): Query {
  const query: Query = {}
  for (const filter of filters) {
    const key = `filter[custom_fields_values][${filter.id}]`
    if (filter.kind === 'text') query[`${key}[]`] = filter.values
    else if (filter.kind === 'option') query[`${key}[]`] = filter.enums
    else if (filter.kind === 'checkbox') query[`${key}[]`] = [1]
    else if (filter.kind === 'number' && filter.values) query[`${key}[]`] = filter.values
    else {
      /* A second to spare, as with every border of time. */
      const spare = filter.kind === 'date' ? 1 : 0
      const { from, to } = filter.range
      query[`${key}[from]`] = from === undefined ? undefined : from - spare
      query[`${key}[to]`] = to === undefined ? undefined : to + spare
    }
  }
  return query
}

/**
 * The filter by custom fields for an official list that takes it from any account: what to ask and what each card has to
 * hold. `'nothing'`: an empty list of values was asked for, so nothing is there. An unchecked box cannot be asked there.
 */
export async function officialFieldFilter(
  directory: Directory & FieldEncoder,
  of: FieldsOf,
  operation: string,
  fields: FieldQueries,
): Promise<{ query: Query; check: FieldCheck } | 'nothing'> {
  const filters = await fieldFilters(directory, of, operation, fields)
  if (filters.some(isEmpty)) return 'nothing'
  const unchecked = filters.filter((filter) => filter.kind === 'checkbox' && !filter.checked)
  if (unchecked.length > 0) {
    const faults = unchecked.map(({ id }) => ({ path: `fields.${id}`, code: 'not_filterable' }))
    throw new AmoError('invalid', { operation, faults })
  }
  const checks = filters.map(checkOf)
  return { query: officialFields(filters), check: (card, slack) => checks.every((check) => check(card, slack)) }
}

/* The day of a moment with two to spare: whatever the zone of the account and whatever amo takes the last day for. */
const day = (seconds: number, spare: number): string =>
  new Date((seconds + spare * 86_400) * 1000).toISOString().slice(0, 10)

/** For amo's own page. It may say more than was asked (days for seconds, a range for several numbers), never less. */
function pageFields(filters: readonly FieldFilter[]): Form {
  const form: Form = {}
  for (const filter of filters) {
    const key = `filter[cf][${filter.id}]`
    if (filter.kind === 'text') {
      const [only, ...more] = filter.values
      if (more.length === 0) form[key] = only ?? ''
      else form[`${key}[]`] = filter.values
    } else if (filter.kind === 'option') form[`${key}[]`] = filter.enums
    else if (filter.kind === 'checkbox') form[key] = filter.checked ? 'Y' : 'N'
    else if (filter.kind === 'date') {
      const { from, to } = filter.range
      form[`${key}[from]`] = from === undefined ? '1900-01-01' : day(from, -2)
      form[`${key}[to]`] = to === undefined ? '2100-12-31' : day(to, 2)
    } else {
      const { from, to } = filter.values
        ? { from: Math.min(...filter.values), to: Math.max(...filter.values) }
        : filter.range
      form[`${key}[from]`] = from ?? -ENDLESS
      form[`${key}[to]`] = to ?? ENDLESS
    }
  }
  return form
}

const AT_ONCE = 250

const PAGE_OF: Readonly<Record<EntityType, string>> = {
  leads: 'POST /ajax/leads/list/',
  contacts: 'POST /ajax/contacts/list/contacts/',
  companies: 'POST /ajax/contacts/list/companies/',
}
/* Its own count of pages amo leaves at 1 when nothing but stages is filtered, so it is not read. */
const pageShape = z.object({
  response: softObject({ items: z.array(softObject({ id: z.int().positive() })) }),
})

/** The page of deals shows the open ones of every stage named to it; unnamed, neither the closed nor anything else is sure. */
async function stagesOf(directory: Directory, options: z.infer<typeof leadListOptions>): Promise<Form> {
  const { statuses, pipeline_id } = options
  /* A stage younger than the memory would leave its deals out without a word. */
  if (!statuses) await directory.forget('pipelines')
  const pipelines = statuses ? [] : await directory.pipelines()
  const pairs =
    statuses ??
    pipelines
      .filter(({ id }) => pipeline_id === undefined || several(pipeline_id).includes(id))
      .flatMap(({ _embedded }) =>
        _embedded.statuses
          /* 1: the incoming requests, which the official list leaves out unless asked by their stage. */
          .filter(({ type }) => type !== 1)
          .map(({ id, pipeline_id: pipeline }) => ({ pipeline_id: pipeline, status_id: id })),
      )
  const stages: Record<string, number[]> = {}
  for (const { pipeline_id: pipeline, status_id } of pairs)
    (stages[`filter[pipe][${pipeline}][]`] ??= []).push(status_id)
  return stages
}

async function namedByPage(transport: Transport, type: EntityType, form: Form): Promise<number[]> {
  const operation = PAGE_OF[type]
  const named = new Set<number>()
  for (let page = 1; ; page += 1) {
    // oxlint-disable-next-line no-await-in-loop -- the next page is known to be there only from this one
    const answer = await transport.send(operation, { form: { ...form, PAGEN_1: page }, isRead: true })
    const { items } = readBody(pageShape, operation, answer).response
    const before = named.size
    for (const { id } of items) named.add(id)
    /* As with the official lists: only a page at most half full is surely the last. */
    if (items.length <= AT_ONCE / 2) return [...named]
    if (named.size === before) {
      const faults = [{ path: 'response.items', code: 'same_page' }]
      throw new AmoError('unavailable', { operation, status: answer.status, faults })
    }
  }
}

export interface CardList<T> {
  operation: string
  type: EntityType
  shape: z.ZodType<T>
  /** What `with` asks for. */
  query: Query
}

/** All that the pages hold, in the order asked: made here where amo cannot make it. */
async function* inOrder<T extends Filterable>(
  pages: AsyncIterable<Page<T>>,
  { order = 'id', direction, limit = AT_ONCE }: z.infer<typeof leadListOptions>,
): AsyncGenerator<Page<T>, void, void> {
  const items: T[] = []
  const rejected: unknown[] = []
  for await (const page of pages) {
    items.push(...page.items)
    rejected.push(...page.rejected)
  }
  const sign = direction === 'desc' ? -1 : 1
  items.sort((a, b) => (a[order] - b[order] || a.id - b.id) * sign)
  const size = Math.min(limit, AT_ONCE)
  for (let from = 0; from < Math.max(items.length, rejected.length > 0 ? 1 : 0); from += size) {
    yield {
      items: items.slice(from, from + size),
      rejected: from === 0 ? rejected : [],
      count: Math.min(size, items.length - from) + (from === 0 ? rejected.length : 0),
      hasNext: from + size < items.length,
    }
  }
}

/** The pages of a list of cards as filtered by `options`, which are in the shape of `listOptions` or `leadListOptions`. */
export async function* cardPages<T extends Filterable>(
  transport: Transport,
  directory: Directory & FieldEncoder,
  list: CardList<T>,
  options: z.infer<typeof leadListOptions>,
): AsyncGenerator<Page<T>, void, void> {
  const { operation, type, shape } = list
  /* The pages of a search among contacts or companies go from the oldest whatever order is asked, which amo then keeps
     inside a page only. */
  const isFromOldest = (options.order ?? 'id') === 'id' && options.direction !== 'desc'
  const mustBeOne = (): void => {
    if (options.page === undefined) return
    throw new AmoError('invalid', { operation, faults: [{ path: 'page', code: 'not_one_request' }] })
  }
  if (options.query !== undefined && type !== 'leads' && !isFromOldest) {
    mustBeOne()
    const found = { ...options, order: undefined, direction: undefined, limit: undefined }
    yield* inOrder(cardPages(transport, directory, list, found), options)
    return
  }
  const { query, checks } = official(operation, options)
  const fields = await fieldFilters(directory, type, operation, options.fields ?? {})
  if (fields.some(isEmpty)) return
  const request = (more: Query, all: readonly Check[]): ListRequest<T> => ({
    operation,
    key: type,
    shape,
    parts: { query: { ...list.query, ...query, ...more } },
    limit: options.limit,
    page: options.page,
    fits: all.length === 0 ? undefined : (card, slack) => all.every((check) => check(card, slack)),
  })
  if (fields.length === 0) {
    yield* pagesOf(transport, request({}, checks))
    return
  }

  const fieldChecks = fields.map(checkOf)
  const account = await directory.account()
  const unpaidOnly = fields.some((filter) => filter.kind === 'checkbox' && !filter.checked)
  if (account.is_api_filter_enabled === true && !unpaidOnly) {
    let isGiven = false
    try {
      for await (const page of pagesOf(transport, request(officialFields(fields), [...checks, ...fieldChecks]))) {
        isGiven = true
        yield page
      }
      return
    } catch (error) {
      /* The package has run out since the account was asked. */
      const isUnpaid = isAmoError(error, 'switched_off') && error.faults[0]?.path === 'api_filter'
      if (!isUnpaid) throw error
      await directory.forget('account')
      /* The other way would begin anew and give the same cards twice. */
      if (isGiven) throw error
    }
  }

  mustBeOne()
  /* Cards named by their ids need no page: the official list reads them, the incoming ones too, and the checks follow. */
  const stages = type === 'leads' && !options.id ? await stagesOf(directory, options) : {}
  /* No stage is no deal; without them the page would give every open one. */
  if (type === 'leads' && !options.id && Object.keys(stages).length === 0) return
  const form = { useFilter: 'y', ELEMENT_COUNT: AT_ONCE, ...stages, ...pageFields(fields) }
  const named = options.id ? [...new Set(options.id)] : await namedByPage(transport, type, form)
  const sign = options.direction === 'desc' ? -1 : 1
  named.sort((a, b) => (a - b) * sign)

  const listed = (some: number[]) => pagesOf(transport, request({ 'filter[id][]': some }, checks))
  /* The page may have said more than was asked; an empty page of the official list is no sign of anything here. */
  async function* read(): AsyncGenerator<Page<T>, void, void> {
    for await (const { items, rejected, ...rest } of chained(chunksOf(named, AT_ONCE), listed)) {
      const fitting = items.filter((card) => fieldChecks.every((check) => check(card, 0)))
      if (fitting.length > 0 || rejected.length > 0) yield { items: fitting, rejected, ...rest }
    }
  }
  /* The named cards come 250 a request, so any other order than by id is ours to make, of all of them. */
  if ((options.order ?? 'id') === 'id') yield* read()
  else yield* inOrder(read(), options)
}
