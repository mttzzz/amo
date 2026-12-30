// Lists: filters, search, orders and pages, as each address knows them.

import { NO_CONTENT, type Ctx, type Reply } from './reply.ts'
import type { Card } from './types.ts'

/** One `filter[name][…]=value` of the query. */
export interface FilterPart {
  keys: string[]
  value: string
  param: string
}

/** A test of the items, or `undefined` when amo would not make sense of the values and so ignores the filter. */
export type Filter<T> = (parts: FilterPart[]) => ((item: T) => boolean) | undefined

const scatter = (text: string) => {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index++) hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193)
  return hash >>> 0
}

/** amo keeps fractions of a second and shows whole ones. A record of the second T is at `T + moment` of its id. */
export const moment = (seconds: number, id: number | string) => seconds + ((scatter(String(id)) % 999) + 1) / 1000

const isPlace = (key: string) => key === '' || /^\d+$/.test(key)

export function ids<T>(of: (item: T) => number | null | undefined): Filter<T> {
  return (parts) => {
    // A nought or less is an id of nothing: it finds nothing and spoils nothing beside real ones.
    if (!parts.every((part) => part.keys.length <= 1 && isPlace(part.keys[0] ?? '') && /^-?\d+$/.test(part.value)))
      return undefined
    const wanted = new Set(parts.map((part) => Number(part.value)))
    return (item) => wanted.has(of(item) ?? Number.NaN)
  }
}

export function strings<T>(of: (item: T) => string | null | undefined): Filter<T> {
  return (parts) => {
    if (!parts.every((part) => part.keys.length <= 1 && isPlace(part.keys[0] ?? ''))) return undefined
    const wanted = new Set(parts.map((part) => part.value))
    return (item) => wanted.has(of(item) ?? '')
  }
}

/** `[from]`, `[to]` or a bare number. `strict`: both borders are outside. */
export function range<T>(of: (item: T) => number | null | undefined, strict = false): Filter<T> {
  return (parts) => {
    let from = Number.NEGATIVE_INFINITY
    let to = Number.POSITIVE_INFINITY
    let exact: number | undefined
    for (const { keys, value } of parts) {
      const number = Number(value)
      if (value === '' || Number.isNaN(number) || keys.length > 1) return undefined
      if (keys[0] === 'from') from = number
      else if (keys[0] === 'to') to = number
      else if (keys[0] === undefined) exact = number
      else return undefined
    }
    return (item) => {
      const own = of(item)
      if (own === null || own === undefined) return false
      if (exact !== undefined) return Math.floor(own) === exact
      return strict ? own > from && own < to : own >= from && own <= to
    }
  }
}

export function flag<T>(of: (item: T) => boolean): Filter<T> {
  return (parts) => {
    const value = parts.at(-1)!.value
    if (value !== '0' && value !== '1') return undefined
    return (item) => of(item) === (value === '1')
  }
}

/** `filter[statuses][0][pipeline_id]` with `filter[statuses][0][status_id]`: any of the pairs. */
export function statuses<T>(of: (item: T) => { pipeline_id: number; status_id: number }): Filter<T> {
  return (parts) => {
    const pairs = new Map<string, Record<string, number>>()
    for (const { keys, value } of parts) {
      const [place, key, more] = keys
      if (place === undefined || (key !== 'pipeline_id' && key !== 'status_id') || more !== undefined) return undefined
      pairs.set(place, { ...pairs.get(place), [key]: Number(value) })
    }
    const wanted = new Set([...pairs.values()].map((pair) => `${pair.pipeline_id}:${pair.status_id}`))
    return (item) => wanted.has(`${of(item).pipeline_id}:${of(item).status_id}`)
  }
}

/* The numbers of a phone's value: an extension or a second number does not hide the first from amo's search. */
const numbersOf = (value: string) =>
  [value, ...value.split(/[\p{L},;/|#*\n]+/u)].map((part) => part.replaceAll(/\D/g, ''))

/** A part of the name or of a value; a phone by its digits or their end, of which at most `tail` are compared. */
export function matches(card: Card, query: string, tail = Number.POSITIVE_INFINITY): boolean {
  const text = query.toLowerCase()
  const digits = /^[\d\s()+.-]+$/.test(text) ? text.replaceAll(/\D/g, '').slice(-tail) : ''
  if (card.name.toLowerCase().includes(text)) return true
  return (card.custom_fields_values ?? []).some((field) =>
    field.values.some(({ value }) =>
      field.field_code === 'PHONE'
        ? digits !== '' && numbersOf(String(value)).some((number) => number.endsWith(digits))
        : String(value).toLowerCase().includes(text),
    ),
  )
}

export function readFilters(query: URLSearchParams): Map<string, FilterPart[]> {
  const filters = new Map<string, FilterPart[]>()
  for (const [param, value] of query) {
    const found = /^filter\[(?<name>[^\]]*)\](?<rest>(?:\[[^\]]*\])*)$/.exec(param)?.groups
    if (!found) continue
    const keys = [...found.rest!.matchAll(/\[(?<key>[^\]]*)\]/g)].map((key) => key.groups!.key!)
    const parts = filters.get(found.name!) ?? []
    parts.push({ keys, value, param })
    filters.set(found.name!, parts)
  }
  return filters
}

export interface ListSpec<T> {
  /** The `_embedded` key. */
  key: string
  items: T[]
  view: (item: T) => unknown
  id: (item: T) => number | string
  filters?: Record<string, Filter<T>>
  orders?: Record<string, (item: T) => number>
  /** Without `order`; by id when not told. */
  natural?: (a: T, b: T) => number
  /** The pages are cut by id, and the order holds only inside each of them. */
  isCutById?: boolean
  /** Parameters the address reads by itself. */
  params?: string[]
  max?: number
  /** amo names a next page whenever one asked by `limit` is full, and none without `limit` (elements of lists). */
  nextWhenFull?: boolean
  /** `_total_items` and `_page_count`, as dictionaries have. */
  totals?: boolean
}

/** How many elements the list a request asks holds, all its pages together. */
export const matched = new WeakMap<Ctx, number>()

export function list<T>(ctx: Ctx, spec: ListSpec<T>): Reply {
  const { key, view, id, filters = {}, orders = {}, max = 250 } = spec
  let items = spec.items

  for (const [name, parts] of readFilters(ctx.query)) {
    const test = !ctx.noFilters && Object.hasOwn(filters, name) ? filters[name]!(parts) : undefined
    if (test) items = items.filter(test)
    else for (const part of parts) ctx.ignore(part.param)
  }
  matched.set(ctx, items.length)

  const sorts: { name: string; of: (item: T) => number; sign: 1 | -1 }[] = []
  const known = new Set(['page', 'limit', ...(spec.params ?? [])])
  for (const [param, value] of ctx.query) {
    const name = /^order\[(?<name>[^\]]*)\]$/.exec(param)?.groups?.name
    if (name !== undefined && Object.hasOwn(orders, name) && (value === 'asc' || value === 'desc'))
      sorts.push({ name, of: orders[name]!, sign: value === 'asc' ? 1 : -1 })
    else if (!param.startsWith('filter[') && !known.has(param)) ctx.ignore(param)
  }

  const byId = (a: T, b: T) => {
    const [left, right] = [id(a), id(b)]
    return typeof left === 'number' && typeof right === 'number' ? left - right : String(left).localeCompare(`${right}`)
  }
  const inOrder = (a: T, b: T): number => {
    for (const { of, sign } of sorts) {
      const difference = of(a) - of(b)
      if (difference !== 0) return difference * sign
    }
    // Inside one second amo has no order at all: here it is scattered, the same every time.
    if (sorts[0]?.name === 'updated_at') return scatter(`order ${id(a)}`) - scatter(`order ${id(b)}`)
    return sorts.length === 0 && spec.natural ? spec.natural(a, b) : byId(a, b)
  }
  items = items.toSorted(spec.isCutById ? byId : inOrder)

  const positive = (name: string, otherwise: number) => {
    const raw = ctx.query.get(name)
    const number = Number(raw)
    return raw !== null && Number.isInteger(number) && number > 0 ? number : otherwise
  }
  const limit = Math.min(positive('limit', max), max)
  const page = ctx.firstPage ? 1 : positive('page', 1)
  const cut = items.slice((page - 1) * limit, page * limit)
  const slice = spec.isCutById ? cut.toSorted(inOrder) : cut
  if (slice.length === 0) return NO_CONTENT

  const href = (number: number) => {
    const query = new URLSearchParams(ctx.query)
    query.set('page', String(number))
    query.set('limit', String(limit))
    return { href: `${ctx.origin}${ctx.path}?${query}` }
  }
  const hasNext = spec.nextWhenFull ? ctx.query.has('limit') && slice.length === limit : items.length > page * limit
  const totals = spec.totals ? { _total_items: items.length, _page_count: Math.ceil(items.length / limit) } : {}
  return {
    status: 200,
    list: key,
    json: {
      ...totals,
      _page: page,
      _links: { self: href(page), next: hasNext ? href(page + 1) : undefined },
      _embedded: { [key]: slice.map(view) },
    },
  }
}
