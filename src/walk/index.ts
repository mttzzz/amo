// `@mttzzz/amo/walk`: reading a whole large account and keeping up with it, without a database. A walk gives items and a
// cursor; whoever stores every cursor he is given, in the order given, loses nothing, wherever he is stopped.

import { z } from '#zod'

import type { Priority } from '../budget.ts'
import type { Amo } from '../client.ts'
import { AmoError } from '../errors.ts'
import type { EventEntity } from '../events.ts'
import { rangeQuery } from '../pages.ts'
import { checked } from '../requests.ts'
import { type Cursor, type Feed, FOLLOWED, type Followed, OPERATION, readCursor } from './cursor.ts'
import { familyOf, firstWidth, idsListing, type ItemOf, type WalkWith } from './feeds.ts'
import { FOLLOW_UP_TYPES, IDS_AT_ONCE } from './follow.ts'
import { idsOfKind, readSheet, type Rejected } from './page.ts'
import { advance, type Context, type Outcome, type Step } from './step.ts'

export type { Cursor, Feed, Followed } from './cursor.ts'
export type { ItemOf, WalkWith } from './feeds.ts'
export { FOLLOW_UP_TYPES, type Gone, type LetGo } from './follow.ts'
export type { Rejected } from './page.ts'
export type { Step } from './step.ts'

/** A step of `run`: `feed` tells what its items are, `index` which of the cursors given it has moved. */
export type Steps<F extends Feed> = F extends Feed ? Step<F> & { index: number } : never

export interface WalkOptions {
  /** What amo adds to an element only when asked. */
  with?: WalkWith
  /** Elements to a page: 250, which is the most amo gives, and no fewer than 5. */
  pageSize?: number
  /** Elements a window of time should hold: its pages are read by their numbers, and a deep one is slow. 2000. */
  windowItems?: number
  /** `low` by default: the walk gives way to whoever waits for an answer. */
  priority?: Priority
  /** The clock, seconds. Only roughly right is enough for the passes of changes: they go by amo's. */
  now?: () => number
}

export interface LoadOptions {
  /** Seconds, both ends included; the beginning of amo and now by default. Not for lists amo cannot filter by time. */
  from?: number
  to?: number
  /** `false`: from the beginning on. */
  newest?: boolean
  /** `events`: the types wanted; `notes:…`: the types of notes. */
  types?: readonly string[]
  /**
   * `events`: of what entities, `['lead']` for those of deals alone. A copy that follows needs every entity, so a cursor of
   * changes does not take it.
   */
  entity?: readonly EventEntity[]
}

export interface ChangesOptions {
  /** All written before this second is known already; now by default. */
  since?: number
  /**
   * Each pass reads again so many seconds: amo shows some writes late. 600. Of `events` the types that amo dates by a
   * letter or a call and adds later are read a day back once an hour besides, whatever the overlap.
   */
  overlap?: number
  /** `events`: the types wanted, and of the late ones only these are read back; `notes:…`: the types of notes. */
  types?: readonly string[]
  /**
   * Of `events`: the feeds whose copies they keep right. After an event, what no list tells is asked of amo and given as
   * steps of these feeds: all of them by default, `false` for none.
   */
  follow?: readonly Followed[] | false
  /** Of `events`: the types of notes kept, for the notes of a card read anew; every type by default. */
  noteTypes?: readonly string[]
}

export interface RunOptions {
  signal?: AbortSignal
  /** Feeds asked at once, 3 by default; each gets its turn. */
  parallel?: number
}

export interface Found<F extends Feed> {
  items: ItemOf<F>[]
  rejected: Rejected[]
  /** Asked for twice and not given: deleted, merged into another, or not this key's to see. */
  missing: (number | string)[]
}

export interface Walk {
  /** A cursor over what there is: the past, once. */
  load: <F extends Feed>(feed: F, options?: LoadOptions) => Cursor<F>
  /** A cursor over what changes: every run of it reads what is new since the last. */
  changes: <F extends Feed>(feed: F, options?: ChangesOptions) => Cursor<F>
  /** One step: at most one request. What fails of the feed is in the step; what closes the account is thrown. */
  step: <F extends Feed>(cursor: Cursor<F>, options?: { signal?: AbortSignal }) => Promise<Step<F>>
  /**
   * Steps of several cursors until each pass is over, in turns; several of one feed, over different ranges, run side by
   * side too. An item may come twice; none is missed, but for what docs/walk.md tells. A feed that fails by itself gives a
   * step with its `failure` and leaves the others going: a feed whose last step has a `failure` and is not `done` has not
   * finished. What closes the account (`limited`, `blocked`, `not_paid`, `unauthorized`, `moved`) and the signal end the
   * run, after what was under way has been given.
   */
  run: <F extends Feed>(cursors: readonly Cursor<F>[], options?: RunOptions) => AsyncGenerator<Steps<F>, void, void>
  /** By ids, a request at a time: what comes, and who is not there. For a reconciliation of what a copy holds. */
  byIds: <F extends Exclude<Feed, 'notes:customers'>>(
    feed: F,
    ids: readonly (number | string)[],
    options?: { signal?: AbortSignal },
  ) => AsyncGenerator<Found<F>, void, void>
}

/* The beginning of 2009: amo is not older. Nought as the first second of tasks finds nothing. */
const BEGINNING = 1_230_768_000
const OVERLAP = 600
/* Ids to a request: 250, but of incoming requests and events they are long words, and an address has its limit. */
const LONG_IDS_AT_ONCE: Partial<Record<Feed, number>> = { unsorted: 50, events: 100 }
/* Questions in a row that amo has left without an answer before a feed is given up for this run. */
const MOST_FAILURES = 8
const MIN_PAGE = 5

const typesShape = z.array(z.string().min(1)).min(1).readonly().optional()
const followShape = z.array(z.enum(FOLLOWED)).readonly()

function refuse(path: string, code: string): never {
  throw new AmoError('invalid', { operation: OPERATION, faults: [{ path, code }] })
}

function whole(path: string, value: number, least: number, most = Number.MAX_SAFE_INTEGER): void {
  if (!Number.isSafeInteger(value) || value < least || value > most) refuse(path, 'out_of_range')
}

function begin<F extends Feed>(
  feed: F,
  types: readonly string[] | undefined,
  rest: Pick<Cursor<F>, 'mode' | 'left' | 'newest' | 'since' | 'overlap' | 'follow' | 'noteTypes' | 'entity'>,
): Cursor<F> {
  const wanted = checked(OPERATION, typesShape, types)
  if (wanted && feed !== 'events' && !feed.startsWith('notes:')) refuse('types', 'not_of_feed')
  const width = firstWidth(feed)
  return readCursor({ v: 1, feed, ...rest, width, window: null, ...(wanted && { types: [...wanted] }) })
}

export function createWalk(amo: Amo, options: WalkOptions = {}): Walk {
  const { priority = 'low', now = () => Math.floor(Date.now() / 1000), with: withs = {} } = options
  const { pageSize = 250, windowItems = 2000 } = options
  whole('pageSize', pageSize, MIN_PAGE, 250)
  whole('windowItems', windowItems, 1)

  function context(signal: AbortSignal | undefined, attempts: number): Context {
    const signals = [signal, amo.transport.signal].filter((one) => one !== undefined)
    const { transport } = amo.with({
      priority,
      attempts,
      ...(signals.length > 0 && { signal: AbortSignal.any(signals) }),
    })
    return { transport, now, size: pageSize, windowItems, with: withs }
  }

  async function* run<F extends Feed>(
    cursors: readonly Cursor<F>[],
    { signal, parallel = 3 }: RunOptions = {},
  ): AsyncGenerator<Steps<F>, void, void> {
    whole('parallel', parallel, 1)
    const stop = new AbortController()
    const ctx = context(AbortSignal.any(signal ? [stop.signal, signal] : [stop.signal]), 1)
    interface Lane {
      cursor: Cursor
      index: number
      fails: number
    }
    type Answer = { lane: Lane; step: Outcome } | { lane: Lane; error: unknown }
    const waiting: Lane[] = cursors
      .map((cursor, index) => ({ cursor: readCursor<Feed>(cursor, `cursors.${index}`), index, fails: 0 }))
      .filter(({ cursor }) => cursor.mode === 'changes' || cursor.left !== null)
    const asked = new Map<Lane, Promise<Answer>>()
    let halt: { error: unknown } | undefined
    try {
      for (;;) {
        const atOnce = halt ? 0 : parallel
        while (asked.size < atOnce) {
          const lane = waiting.shift()
          if (!lane) break
          asked.set(
            lane,
            advance(ctx, lane.cursor).then(
              (step) => ({ lane, step }),
              (error: unknown) => ({ lane, error }),
            ),
          )
        }
        if (asked.size === 0) break
        // oxlint-disable-next-line no-await-in-loop -- whichever answers first is given first
        const answer = await Promise.race(asked.values())
        asked.delete(answer.lane)
        /* Thrown: what closes the account, the signal, what is no word of amo at all. */
        if ('error' in answer) {
          halt ??= { error: answer.error }
          continue
        }
        const { index } = answer.lane
        const { isGivenUp, ...step } = answer.step
        /* A question let go is progress: the next is another. */
        const fails = step.failure && step.letGo.length === 0 ? answer.lane.fails + 1 : 0
        /* The items of a step are of the feed of that step: TypeScript cannot say so of a generic feed. */
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above
        yield { ...step, index } as unknown as Steps<F>
        if (!step.done && !isGivenUp && fails < MOST_FAILURES) waiting.push({ cursor: step.cursor, index, fails })
      }
    } finally {
      stop.abort()
    }
    if (halt) throw halt.error
  }

  async function* byIds<F extends Exclude<Feed, 'notes:customers'>>(
    feed: F,
    ids: readonly (number | string)[],
    { signal }: { signal?: AbortSignal } = {},
  ): AsyncGenerator<Found<F>, void, void> {
    const { transport } = context(signal, 4)
    const isByText = feed === 'events' || feed === 'unsorted'
    const wanted = [...new Set(ids)]
    const wrong = wanted.findIndex((one) =>
      isByText
        ? typeof one !== 'string' || one === ''
        : typeof one !== 'number' || !Number.isSafeInteger(one) || one < 1,
    )
    if (wrong !== -1) refuse(`ids.${wrong}`, 'wrong_kind')
    const atOnce = LONG_IDS_AT_ONCE[feed] ?? IDS_AT_ONCE

    async function ask(chunk: (number | string)[], found: Found<F>): Promise<(number | string)[]> {
      const listing = idsListing(feed, chunk, withs)
      const sheet = await readSheet(transport, listing, atOnce, 1)
      const given = new Set<unknown>(idsOfKind(sheet.ids, isByText ? 'string' : 'number'))
      const asked = new Set<unknown>(chunk)
      /* One that was not asked for, and amo has not looked at the ids: whoever is not on the page would pass for gone. */
      if ([...given].some((one) => one !== undefined && !asked.has(one))) {
        const faults = [{ path: `_embedded.${listing.key}`, code: 'filter_ignored' }]
        throw new AmoError('unavailable', { operation: listing.operation, faults })
      }
      found.items.push(...sheet.items)
      found.rejected.push(...sheet.rejected)
      /* One without a readable id may be any of those that did not come: nobody of such a page is told missing. */
      return given.has(undefined) ? [] : chunk.filter((one) => !given.has(one))
    }

    for (let from = 0; from < wanted.length; from += atOnce) {
      const found: Found<F> = { items: [], rejected: [], missing: [] }
      // oxlint-disable-next-line no-await-in-loop -- one question at a time, as a walk asks
      const gone = await ask(wanted.slice(from, from + atOnce), found)
      /* A page may come a little short: whoever it has left out is asked for once more. */
      // oxlint-disable-next-line no-await-in-loop -- of this same chunk
      if (gone.length > 0) found.missing = await ask(gone, found)
      yield found
    }
  }

  return {
    load(feed, { from, to, newest, types, entity } = {}) {
      /* amo filters none of these by time: a range would be taken and not obeyed. */
      if (familyOf(feed) === 'whole') {
        const given = Object.entries({ from, to, newest }).find(([, value]) => value !== undefined)
        if (given) refuse(given[0], 'not_of_feed')
      }
      rangeQuery(OPERATION, 'updated_at', { from, to })
      const present = now()
      const until = to ?? present
      if (from !== undefined && from > until) refuse('from', 'after_to')
      const first = Math.max(2, from ?? BEGINNING)
      const left = first <= until ? { from: first, to: until } : null
      const since = Math.min(until, present)
      if (entity !== undefined && feed !== 'events') refuse('entity', 'not_of_feed')
      const entities = checked(OPERATION, typesShape, entity)
      const rest = { mode: 'load' as const, left, newest: newest ?? true, since, overlap: 0 }
      return begin(feed, types, { ...rest, ...(entities && { entity: [...entities] }) })
    },
    changes(feed, given = {}) {
      /* Following needs the events of every entity: one that is filtered out would be followed by nobody. */
      if ('entity' in given) refuse('entity', 'unrecognized_keys')
      const { since = now(), overlap = OVERLAP, types, follow, noteTypes } = given
      rangeQuery(OPERATION, 'updated_at', { from: since })
      whole('overlap', overlap, 0)
      if (follow !== undefined && feed !== 'events') refuse('follow', 'not_of_feed')
      if (noteTypes !== undefined && feed !== 'events') refuse('noteTypes', 'not_of_feed')
      const feeds = feed === 'events' && follow !== false ? checked(OPERATION, followShape, follow ?? FOLLOWED) : []
      /* Following events of some types only would follow nothing else, and say nothing of it. */
      if (feeds.length > 0 && types && !FOLLOW_UP_TYPES.every((type) => types.includes(type))) {
        refuse('types', 'without_follow_up_types')
      }
      const notes = checked(OPERATION, typesShape, noteTypes)
      const rest = { mode: 'changes' as const, left: null, newest: false, since, overlap }
      const followed = { ...(feeds.length > 0 && { follow: [...feeds] }), ...(notes && { noteTypes: [...notes] }) }
      return begin(feed, types, { ...rest, ...followed })
    },
    async step<F extends Feed>(cursor: Cursor<F>, { signal }: { signal?: AbortSignal } = {}) {
      const { isGivenUp: _, ...step } = await advance(context(signal, 1), cursor)
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as in `run`
      return step as unknown as Step<F>
    },
    run,
    byIds,
  }
}
