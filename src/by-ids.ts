import { AmoError } from './errors.ts'
import { chained, chunksOf, type Page, type TimeRange } from './pages.ts'
import { checkId } from './requests.ts'
import { sorted } from './sorted.ts'

/* WHAT THE LISTS OF NOTES, TASKS AND EVENTS SHARE: borders of time, and lists asked by many ids. */

/* A `to` without a `from` notes ignore, a `from` of nought finds nothing in notes and tasks: amo is asked from 1 at the
   earliest, which is a second wider than 2. */
export function bounded({ from, to, exact }: TimeRange = {}): TimeRange {
  const earliest = exact ? 1 : 2
  return { from: from === undefined && to === undefined ? undefined : Math.max(from ?? earliest, earliest), to, exact }
}

/* amo takes every id in one address: a long one nothing on the way reads, and it would pass for amo's silence. */
export const IDS_AT_ONCE = 250

export function tooMany(operation: string, path: string): never {
  throw new AmoError('invalid', { operation, faults: [{ path, code: 'too_many', max: IDS_AT_ONCE }] })
}

/**
 * Everything asked for by its ids, 250 an address; whoever is not in the map does not exist. One that amo gives in a shape
 * we cannot read is a failure: left out, it would pass for one that does not exist.
 */
export async function mapByIds<T extends { id: number }>(
  operation: string,
  key: string,
  ids: readonly number[],
  listed: (chunk: readonly number[]) => AsyncGenerator<Page<T>, void, void>,
): Promise<Map<number, T>> {
  const all = [...new Set(ids)]
  for (const id of all) checkId(operation, id)
  const found = new Map<number, T>()
  const chunks = chunksOf(all, IDS_AT_ONCE).map(async (chunk) => {
    let left = chunk.length
    for await (const { items, rejected } of listed(chunk)) {
      if (rejected.length > 0) {
        throw new AmoError('unavailable', { operation, faults: [{ path: `_embedded.${key}`, code: 'unreadable' }] })
      }
      for (const item of items) found.set(item.id, item)
      left -= items.length
      if (left <= 0) break
    }
  })
  await Promise.all(chunks)
  return found
}

interface ByIds {
  id?: readonly number[]
  entity_id?: readonly number[]
  direction?: 'asc' | 'desc'
  page?: number
}

/**
 * A list by ids, 250 an address. The order holds across the addresses only when it is by the id itself (`isById`);
 * otherwise, for one page alone, and for more cards than that, it is `too_many`.
 */
export function pagesByIds<T, Options extends ByIds>(
  operation: string,
  options: Options,
  isById: boolean,
  listed: (asked: Options) => AsyncGenerator<Page<T>, void, void>,
): AsyncGenerator<Page<T>, void, void> {
  const { id, entity_id, direction = 'asc', page } = options
  if (entity_id && entity_id.length > IDS_AT_ONCE) tooMany(operation, 'entity_id')
  if (!id || id.length <= IDS_AT_ONCE) return listed(options)
  if (!isById || page !== undefined) tooMany(operation, 'id')
  const ids = sorted(new Set(id), (a, b) => (direction === 'asc' ? a - b : b - a))
  return chained(chunksOf(ids, IDS_AT_ONCE), (some) => listed({ ...options, id: some }))
}
