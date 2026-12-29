import { AmoError } from './errors.ts'
import type { Page, TimeRange } from './pages.ts'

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
  const sorted = [...new Set(id)].toSorted((a, b) => (direction === 'asc' ? a - b : b - a))
  return (async function* chunks() {
    for (let at = 0; at < sorted.length; at += IDS_AT_ONCE)
      yield* listed({ ...options, id: sorted.slice(at, at + IDS_AT_ONCE) })
  })()
}
