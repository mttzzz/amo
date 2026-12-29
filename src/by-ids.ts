import { AmoError } from './errors.ts'
import type { Page, TimeRange } from './pages.ts'
import { checkId } from './requests.ts'
import { sorted } from './sorted.ts'

/* WHAT THE LISTS OF NOTES, TASKS AND EVENTS SHARE: borders of time, and lists asked by many ids. */

/* A `to` without a `from` notes ignore, a `from` of nought finds nothing in notes and tasks, and amo is asked a second wider
   than was said: the earliest beginning is 2. */
export const bounded = ({ from, to }: TimeRange = {}): TimeRange => ({
  from: from === undefined && to === undefined ? undefined : Math.max(from ?? 2, 2),
  to,
})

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
  const chunks = Array.from({ length: Math.ceil(all.length / IDS_AT_ONCE) }, async (_, index) => {
    const chunk = all.slice(index * IDS_AT_ONCE, (index + 1) * IDS_AT_ONCE)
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
}

/**
 * A list by ids, 250 an address. The order holds across the addresses only when it is by the id itself (`isById`);
 * otherwise, and for more cards than that, it is `too_many`.
 */
export function pagesByIds<T, Options extends ByIds>(
  operation: string,
  options: Options,
  isById: boolean,
  listed: (asked: Options) => AsyncGenerator<Page<T>, void, void>,
): AsyncGenerator<Page<T>, void, void> {
  const { id, entity_id, direction = 'asc' } = options
  if (entity_id && entity_id.length > IDS_AT_ONCE) tooMany(operation, 'entity_id')
  if (!id || id.length <= IDS_AT_ONCE) return listed(options)
  if (!isById) tooMany(operation, 'id')
  const ids = sorted(new Set(id), (a, b) => (direction === 'asc' ? a - b : b - a))
  return (async function* chunks() {
    for (let at = 0; at < ids.length; at += IDS_AT_ONCE)
      yield* listed({ ...options, id: ids.slice(at, at + IDS_AT_ONCE) })
  })()
}
