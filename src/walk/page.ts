// One page of one list: what a walk asks and what it makes of the answer.

import { z } from '#zod'

import { readList } from '../answers.ts'
import { AmoError } from '../errors.ts'
import type { Parts, Transport } from '../transport.ts'

/** An element in a shape nobody can read, as it came, and its id when it has one. */
export interface Rejected {
  id: number | string | null
  element: unknown
}

export interface Listing<T> {
  operation: string
  /** The name of the list in `_embedded`. */
  key: string
  shape: z.ZodType<T>
  path?: Parts['path']
  query: NonNullable<Parts['query']>
}

export interface Sheet<T> {
  items: T[]
  rejected: Rejected[]
  /** Of every element in the order of the page, `undefined` where it has none. */
  ids: (number | string | undefined)[]
  /** Elements the page holds, unreadable ones too. */
  count: number
  hasNext: boolean
}

const id = z.union([z.int(), z.string()])
/* An incoming request is known by its `uid`. */
const identified = z.looseObject({ id: id.optional().catch(undefined), uid: id.optional().catch(undefined) })

/* A page of at least so many of which none can be read is a changed amo, not some bad elements. */
const ALL_BAD = 10

export async function readSheet<T>(
  transport: Transport,
  { operation, key, shape, path, query }: Listing<T>,
  limit: number,
  page: number,
): Promise<Sheet<T>> {
  const answer = await transport.send(operation, { path, query: { ...query, limit, page } })
  const { elements, hasNext } = readList(key, operation, answer)
  const items: T[] = []
  const rejected: Rejected[] = []
  const ids: Sheet<T>['ids'] = []
  for (const element of elements) {
    const named = identified.safeParse(element).data
    ids.push(named?.id ?? named?.uid)
    const parsed = shape.safeParse(element)
    if (parsed.success) items.push(parsed.data)
    else rejected.push({ id: ids.at(-1) ?? null, element })
  }
  if (items.length === 0 && rejected.length >= ALL_BAD) {
    throw new AmoError('unavailable', {
      operation,
      status: answer.status,
      faults: [{ path: `_embedded.${key}`, code: 'unreadable' }],
    })
  }
  return { items, rejected, ids, count: elements.length, hasNext }
}

/** The ids of a kind: one of another is no id at all. */
export const idsOfKind = (ids: Sheet<unknown>['ids'], kind: 'number' | 'string'): Sheet<unknown>['ids'] =>
  ids.map((one) => (typeof one === kind ? one : undefined))

/* amo gives no more to a page. */
const MOST = 250

/**
 * Which `page` and `limit` ask for a page that begins no later than `overlap` before `offset` and reaches as far beyond
 * it as can be, two elements at least: a page one short must still show that there is more. amo takes no other way to say
 * where to begin. `start` is where the page then does.
 */
export function pageAt(offset: number, size: number, overlap: number): { page: number; limit: number; start: number } {
  const target = offset - overlap
  let best = { page: 1, limit: size, start: 0 }
  if (target <= 0) return best
  let reached = offset + 1
  const consider = (limit: number): void => {
    const before = Math.floor(target / limit)
    if ((before + 1) * limit <= reached) return
    reached = (before + 1) * limit
    best = { page: before + 1, limit, start: before * limit }
  }
  /* At least half the size, so that a short page still tells the end of the list. */
  for (let limit = size; limit > size / 2; limit -= 1) consider(limit)
  /* Of small sizes there are offsets that none of these reaches (the sizes divide them): a larger page does. */
  for (let limit = size + 1; limit <= MOST; limit += 1) {
    if (reached > offset + 1) break
    consider(limit)
  }
  return best
}

/* A page may come a little short and without `next` although there is more: seen with 249 of 250. So only one that is at
   most half full is taken for the last. */
export const isLast = ({ count, hasNext }: Sheet<unknown>, limit: number): boolean =>
  count === 0 || (!hasNext && count <= limit / 2)
