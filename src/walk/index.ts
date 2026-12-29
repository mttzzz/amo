// `@mttzzz/amo/walk`: reading a whole large account and keeping up with it, without a database. A walk gives items and a
// cursor; whoever stores both in one transaction can stop at any moment and go on.

import { z } from 'zod'

import type { Priority } from '../budget.ts'
import type { Amo } from '../client.ts'
import { AmoError, isAmoError } from '../errors.ts'
import { rangeQuery } from '../pages.ts'
import { checked } from '../requests.ts'
import { type Cursor, type Feed, OPERATION, readCursor } from './cursor.ts'
import { firstWidth, idsListing, type ItemOf, type WalkWith } from './feeds.ts'
import { readSheet, type Rejected } from './page.ts'
import { advance, type Context, type Step } from './step.ts'

export type { Cursor, Feed } from './cursor.ts'
export type { ItemOf, WalkWith } from './feeds.ts'
export { type FollowUps, FOLLOW_UP_TYPES, followUps, type NoteRemoval, type Removal } from './follow.ts'
export type { Rejected } from './page.ts'
export type { Step } from './step.ts'

/** A step of `run`: `feed` tells what its items are, `index` which of the cursors given it has moved. */
export type Steps<F extends Feed> = F extends Feed ? Step<F> & { index: number } : never

export interface WalkOptions {
  /** What amo adds to an element only when asked. */
  with?: WalkWith
  /** Elements to a page: 250, and amo gives no more. */
  pageSize?: number
  /** Elements a window of time should hold: its pages are read by their numbers, and a deep one is slow. 2000. */
  windowItems?: number
  /** `low` by default: the walk gives way to whoever waits for an answer. */
  priority?: Priority
  /** The clock, seconds. */
  now?: () => number
}

export interface LoadOptions {
  /** Seconds, both ends included; the beginning of amo and now by default. */
  from?: number
  to?: number
  /** `false`: from the beginning on. */
  newest?: boolean
  /** `events`: the types wanted; `notes:…`: the types of notes. */
  types?: readonly string[]
}

export interface ChangesOptions {
  /** All written before this second is known already; now by default. */
  since?: number
  /** Each pass reads again so many seconds: amo shows some writes late, and clocks differ. 600. */
  overlap?: number
  types?: readonly string[]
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
  /** One step: at most one request. */
  step: <F extends Feed>(cursor: Cursor<F>, options?: { signal?: AbortSignal }) => Promise<Step<F>>
  /**
   * Steps of several cursors until each pass is over, in turns; several of one feed, over different ranges, run side by
   * side too. An item may come twice; none is missed, but for what docs/walk.md tells of one crowded second. What closes
   * the account (`limited`, `blocked`, `not_paid`…) and the signal end it, after what was under way has been given; a
   * feed that fails by itself leaves the others going, and its error is thrown at the end.
   */
  run: <F extends Feed>(cursors: readonly Cursor<F>[], options?: RunOptions) => AsyncGenerator<Steps<F>, void, void>
  /** By ids, 250 a request: what a list never tells is who is gone. */
  byIds: <F extends Exclude<Feed, 'notes:customers'>>(
    feed: F,
    ids: readonly (number | string)[],
    options?: { signal?: AbortSignal },
  ) => Promise<Found<F>>
}

/* The beginning of 2009: amo is not older. Nought as the first second of tasks finds nothing. */
const BEGINNING = 1_230_768_000
const OVERLAP = 600
const IDS_AT_ONCE = 250
/* Questions in a row that amo has left without an answer before a feed is given up. */
const MOST_FAILURES = 8

const typesShape = z.array(z.string().min(1)).min(1).readonly().optional()

function begin<F extends Feed>(
  feed: F,
  types: readonly string[] | undefined,
  rest: Pick<Cursor<F>, 'mode' | 'left' | 'newest' | 'since' | 'overlap'>,
): Cursor<F> {
  const wanted = checked(OPERATION, typesShape, types)
  if (wanted && feed !== 'events' && !feed.startsWith('notes:')) {
    throw new AmoError('invalid', { operation: OPERATION, faults: [{ path: 'types', code: 'not_of_feed' }] })
  }
  const width = firstWidth(feed)
  return readCursor({ v: 1, feed, ...rest, width, window: null, ...(wanted && { types: [...wanted] }) })
}

export function createWalk(amo: Amo, options: WalkOptions = {}): Walk {
  const { windowItems = 2000, priority = 'low', now = () => Math.floor(Date.now() / 1000), with: withs = {} } = options
  /* amo gives no more, and the places in a list are counted by what it gives. */
  const pageSize = Math.min(options.pageSize ?? 250, 250)

  function context(signal: AbortSignal | undefined, attempts: number): Context {
    const signals = [signal, amo.transport.signal].filter((one) => one !== undefined)
    const client = amo.with({
      priority,
      attempts,
      ...(signals.length > 0 && { signal: AbortSignal.any(signals) }),
    })
    const { transport, directory } = client
    return { transport, directory, now, size: pageSize, windowItems, with: withs }
  }

  async function* run<F extends Feed>(
    cursors: readonly Cursor<F>[],
    { signal, parallel = 3 }: RunOptions = {},
  ): AsyncGenerator<Steps<F>, void, void> {
    const stop = new AbortController()
    const ctx = context(AbortSignal.any(signal ? [stop.signal, signal] : [stop.signal]), 1)
    interface Lane {
      cursor: Cursor<F>
      index: number
      fails: number
    }
    type Answer = { lane: Lane; step: Step<F> } | { lane: Lane; error: unknown }
    const waiting: Lane[] = cursors
      .map((cursor, index) => ({ cursor: readCursor(cursor), index, fails: 0 }))
      .filter(({ cursor }) => cursor.mode === 'changes' || cursor.left !== null)
    const asked = new Map<Lane, Promise<Answer>>()
    const dropped: unknown[] = []
    let halt: { error: unknown } | undefined
    try {
      for (;;) {
        const atOnce = halt ? 0 : Math.max(1, parallel)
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
        if ('error' in answer) {
          /* These are of the feed: its filter, its list, a module the account has not. The others are of the account. */
          if (isAmoError(answer.error, 'unavailable', 'switched_off', 'forbidden', 'invalid', 'not_found')) {
            dropped.push(answer.error)
          } else halt ??= { error: answer.error }
          continue
        }
        const { lane, step } = answer
        const fails = step.failure ? lane.fails + 1 : 0
        /* The items of `step` are of the feed of `step`: TypeScript cannot say that of a generic feed. */
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above
        yield { ...step, index: lane.index } as unknown as Steps<F>
        if (fails >= MOST_FAILURES) dropped.push(step.failure)
        else if (!step.done) waiting.push({ cursor: step.cursor, index: lane.index, fails })
      }
    } finally {
      stop.abort()
    }
    if (halt) throw halt.error
    if (dropped.length > 0) throw dropped[0]
  }

  async function byIds<F extends Exclude<Feed, 'notes:customers'>>(
    feed: F,
    ids: readonly (number | string)[],
    { signal }: { signal?: AbortSignal } = {},
  ): Promise<Found<F>> {
    const { transport } = context(signal, 4)
    const isByText = feed === 'events' || feed === 'unsorted'
    const wanted = [...new Set(ids)]
    const wrong = wanted.findIndex((one) =>
      isByText
        ? typeof one !== 'string' || one === ''
        : typeof one !== 'number' || !Number.isSafeInteger(one) || one < 1,
    )
    if (wrong !== -1) {
      throw new AmoError('invalid', { operation: OPERATION, faults: [{ path: `ids.${wrong}`, code: 'wrong_kind' }] })
    }
    const items: ItemOf<F>[] = []
    const rejected: Rejected[] = []
    const missing: (number | string)[] = []

    async function ask(chunk: (number | string)[]): Promise<(number | string)[]> {
      const listing = idsListing(feed, chunk, withs)
      const sheet = await readSheet(transport, listing, IDS_AT_ONCE, 1)
      const asked = new Set(chunk)
      /* One that was not asked for, and amo has not looked at the ids: whoever is not on the page would pass for gone. */
      if (sheet.ids.some((one) => one !== undefined && !asked.has(one))) {
        const faults = [{ path: `_embedded.${listing.key}`, code: 'filter_ignored' }]
        throw new AmoError('unavailable', { operation: listing.operation, faults })
      }
      const given = new Set(sheet.ids)
      items.push(...sheet.items)
      rejected.push(...sheet.rejected)
      return chunk.filter((one) => !given.has(one))
    }

    for (let from = 0; from < wanted.length; from += IDS_AT_ONCE) {
      // oxlint-disable-next-line no-await-in-loop -- one question at a time, as a walk asks
      const gone = await ask(wanted.slice(from, from + IDS_AT_ONCE))
      /* A page may come a little short: whoever it has left out is asked for once more. */
      // oxlint-disable-next-line no-await-in-loop -- of this same chunk
      if (gone.length > 0) missing.push(...(await ask(gone)))
    }
    return { items, rejected, missing }
  }

  return {
    load(feed, { from = BEGINNING, to, newest = true, types } = {}) {
      rangeQuery(OPERATION, 'updated_at', { from, to })
      const until = to ?? now()
      const first = Math.max(2, from)
      const left = first <= until ? { from: first, to: until } : null
      return begin(feed, types, { mode: 'load', left, newest, since: until, overlap: 0 })
    },
    changes(feed, { since = now(), overlap = OVERLAP, types } = {}) {
      rangeQuery(OPERATION, 'updated_at', { from: since })
      return begin(feed, types, { mode: 'changes', left: null, newest: false, since, overlap })
    },
    step: (cursor, { signal } = {}) => advance(context(signal, 1), cursor),
    run,
    byIds,
  }
}
