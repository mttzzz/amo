import type { z } from '#zod'

import { readList } from './answers.ts'
import { AmoError } from './errors.ts'
import type { Parts, Transport } from './transport.ts'

const PAGE_LIMIT = 250
/** A page of at least so many of which none can be read is a changed amo, not some bad elements. Fewer of them are told as
 *  `rejected`: asked for by ids, or within minutes, one bad element is often the whole page, and would hold up the others. */
export const ALL_BAD = 10

export interface Page<T> {
  items: T[]
  /** Elements amo gave in a shape we cannot read, as they came. They do not spoil the page, and may be all there is on it. */
  rejected: unknown[]
  /** How many elements amo gave, those included that fell out of what was asked. */
  count: number
  /** `false`: this is the last one. `true`: there may be more, and the next step of the loop asks for it. */
  hasNext: boolean
}

/** The pages of several lists, as those of one. */
export async function* chained<T, Part>(
  parts: readonly Part[],
  listed: (part: Part) => AsyncGenerator<Page<T>, void, void>,
): AsyncGenerator<Page<T>, void, void> {
  for (const [index, part] of parts.entries()) {
    const isLast = index === parts.length - 1
    // oxlint-disable-next-line no-await-in-loop -- one list after another, as the caller reads
    for await (const page of listed(part)) yield isLast ? page : { ...page, hasNext: true }
  }
}

/** Ids in chunks of so many to a request. */
export const chunksOf = <T>(all: readonly T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(all.length / size) }, (_, index) => all.slice(index * size, (index + 1) * size))

export interface ListRequest<T> {
  operation: string
  /** The name of the list in `_embedded`. */
  key: string
  shape: z.ZodType<T>
  parts: Parts
  /** 250 by default. */
  limit?: number
  /** This page alone, by one request. It is given also when nothing on it is what was asked; an empty one is not. */
  page?: number
  /** Does the element answer what was asked? amo ignores a filter it does not know and returns everything. Borders of time
   *  are asked for with a second to spare (`slack` 1) and kept exactly (0). */
  fits?: (item: T, slack: 0 | 1) => boolean
}

/** The pages of a list, one at a time. */
export async function* pagesOf<T>(transport: Transport, request: ListRequest<T>): AsyncGenerator<Page<T>, void, void> {
  const { operation, key, shape, parts, fits } = request
  /* amo gives no more, and counts the pages by what it gives. */
  const limit = Math.min(request.limit ?? PAGE_LIMIT, PAGE_LIMIT)
  /* Nobody asked for is nobody found: amo would leave an empty filter out and give everything. */
  if (Object.values(parts.query ?? {}).some((value) => Array.isArray(value) && value.length === 0)) return
  const isOne = request.page !== undefined
  if (isOne && !(Number.isSafeInteger(request.page) && request.page! > 0)) {
    throw new AmoError('invalid', { operation, faults: [{ path: 'page', code: 'wrong_kind' }] })
  }
  let firstBefore = ''
  for (let page = request.page ?? 1; ; page += 1) {
    const query = { ...parts.query, limit, page }
    // oxlint-disable-next-line no-await-in-loop -- the next page is asked for when the caller has taken this one
    const answer = await transport.send(operation, { ...parts, query })
    const { elements, hasNext: isNamed } = readList(key, operation, answer)
    if (elements.length === 0) return
    /* A page may come a little short and without `next` although there is more: seen with 249 of 250. So only one that is
       at most half full is taken for the last; after a fuller one the next is asked for, until there is nothing. */
    const hasNext = isNamed || elements.length > limit / 2

    const failed = (code: string): AmoError =>
      new AmoError('unavailable', { operation, status: answer.status, faults: [{ path: `_embedded.${key}`, code }] })
    const first = JSON.stringify(elements[0])
    if (first === firstBefore) throw failed('same_page')
    firstBefore = first

    const read = elements.map((element) => ({ element, item: shape.safeParse(element).data }))
    const rejected = read.filter(({ item }) => item === undefined).map(({ element }) => element)
    const all = read.flatMap(({ item }) => (item === undefined ? [] : [item]))
    if (all.length === 0 && rejected.length >= ALL_BAD) throw failed('unreadable')
    /* A thing changed at this very moment may fall out of its filter; a page of strangers means that nobody has filtered. */
    if (fits && all.length > 0 && !all.some((item) => fits(item, 1))) throw failed('filter_ignored')
    const items = fits ? all.filter((item) => fits(item, 0)) : all
    if (items.length > 0 || rejected.length > 0 || isOne) yield { items, rejected, count: elements.length, hasNext }
    if (!hasNext || isOne) return
  }
}

export interface TimeRange {
  /** Seconds, both ends included. */
  from?: number
  to?: number
  /** Asks amo for these very ends. By default it is asked a second wider on both sides and the spare is left out here: lists
   *  lose what stands at an end, each in its own way. For whoever minds the ends himself. */
  exact?: boolean
}

/* Lists differ in what they do with the ends of a range (docs/facts.md): with a second more on both sides none loses any. */
export function rangeQuery(
  operation: string,
  name: string,
  { from, to, exact = false }: TimeRange = {},
): NonNullable<Parts['query']> {
  const spare = exact ? 0 : 1
  for (const end of [from, to]) {
    /* Milliseconds would find nothing, in silence. */
    if (end === undefined || (Number.isSafeInteger(end) && end < 100_000_000_000)) continue
    throw new AmoError('invalid', { operation, faults: [{ path: name, code: 'not_seconds' }] })
  }
  return {
    [`filter[${name}][from]`]: from === undefined ? undefined : from - spare,
    [`filter[${name}][to]`]: to === undefined ? undefined : to + spare,
  }
}
export const inRange = (at: number, { from, to }: TimeRange = {}, slack: 0 | 1 = 0): boolean =>
  at >= (from ?? at) - slack && at <= (to ?? at) + slack

/** A whole list at once, each of its elements readable. For what is known to be short. */
export async function everyOf<T>(transport: Transport, request: ListRequest<T>): Promise<T[]> {
  const found: T[] = []
  for await (const { items, rejected } of pagesOf(transport, request)) {
    if (rejected.length > 0) {
      const { operation, key } = request
      throw new AmoError('unavailable', { operation, faults: [{ path: `_embedded.${key}`, code: 'unreadable' }] })
    }
    found.push(...items)
  }
  return found
}
