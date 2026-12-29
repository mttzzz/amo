// One step of a walk: one request, and the cursor that follows it. Nothing is kept between two steps but the cursor.

import { z } from '#zod'

import { readAll, readList } from '../answers.ts'
import { AmoError, isAmoError } from '../errors.ts'
import type { Event } from '../events.ts'
import type { Transport } from '../transport.ts'
import {
  type Cursor,
  type Feed,
  FOLLOWED,
  type Followed,
  type Place,
  readCursor,
  type Todo,
  type Window,
} from './cursor.ts'
import {
  buyersNotesListing,
  eventsListing,
  familyOf,
  idsListing,
  type ItemOf,
  listingOf,
  ofListing,
  type WalkWith,
} from './feeds.ts'
import { copyOf, follow, type Gone, isIdle } from './follow.ts'
import { isLast, type Listing, pageAt, readSheet, type Rejected, type Sheet } from './page.ts'

/* What a step of the cursor of a feed gives: of its own feed, and of events also what they ask to be read again. */
type Given<F extends Feed> = F extends 'events'
  ? { [K in 'events' | Followed]: { feed: K; items: ItemOf<K>[] } }['events' | Followed]
  : { feed: F; items: ItemOf<F>[] }

export type Step<F extends Feed = Feed> = Given<F> & {
  /** Elements amo gave in a shape nobody can read; the walk goes on past them. */
  rejected: Rejected[]
  /** What is no longer in the account. A card gone takes its tasks and notes with it. */
  gone: Gone[]
  /** The items were asked for by name after an event: they are what amo holds now, whatever a copy has marked gone. */
  isFollowUp?: true
  /** What to store, in the same transaction as the items. */
  cursor: Cursor<F>
  /** The pass is over: a load is finished, the changes are caught up until the next one. */
  done: boolean
  /** amo has not answered this question: the cursor asks a narrower one, or the same again. */
  failure?: AmoError
}

/** A step before its feed is told to the compiler. */
export interface Outcome {
  feed: Feed
  items: ItemOf<Feed>[]
  rejected: Rejected[]
  gone: Gone[]
  isFollowUp?: true
  cursor: Cursor
  done: boolean
  failure?: AmoError
}

export interface Context {
  /** `low` priority and one attempt: what does not answer is split, not asked again and again. */
  transport: Transport
  now: () => number
  /** Elements to a page. */
  size: number
  /** How many elements a window should hold. */
  windowItems: number
  with: WalkWith
}

const DAY = 86_400
const WIDEST = 3660 * DAY
/* Pages in a row that may bring nothing new before the list is taken for one that ignores `page`. */
const STALE = 3
/* Returns to an earlier place, each twice as far as the one before, before the list is taken for a broken one. */
const MOST_BACKS = 20
const MOST_CLUSTER_PAGES = 1000
const MOST_TO_A_PAGE = 250
/* A page deep in a list takes amo longer: a window that has turned out to hold so many times what it should is read anew
   in quarters. Low numbers cost more in pages read twice than deep pages do. */
const TOO_DEEP = 20
/* Ids asked by name in one request, and cards whose tasks or notes are asked for together. */
const IDS_AT_ONCE = 250
const CARDS_AT_ONCE = 50
/* Seconds two clocks may differ before a pass is moved. */
const SKEW = 30
const FRESH_PLACE: Place = { offset: 0, seen: [], stale: 0, tries: 0 }

/* A next page begins this much before the end of the last one: that many may leave the list between two questions, and
   more only costs a page read again. */
const overlapOf = (size: number): number => Math.ceil(size / 25)

type Order = 'asc' | 'desc' | 'tail'

function fail<T>(listing: Listing<T>, code: string): never {
  const { operation, key } = listing
  throw new AmoError('unavailable', { operation, faults: [{ path: `_embedded.${key}`, code }] })
}

/** Does this page go on from the last one, so that nothing lies between them? */
function joins(ids: Sheet<unknown>['ids'], seen: Place['seen'], order: Order): boolean {
  const last = seen.at(-1)
  if (last === undefined) return true
  if (order === 'tail') return ids.some((id) => id !== undefined && seen.includes(id))
  const first = ids.find((id) => id !== undefined)
  if (first === undefined) return false
  return order === 'asc' ? Number(first) <= Number(last) : Number(first) >= Number(last)
}

/** Does this page end further on than any before it? */
function reaches(ids: Sheet<unknown>['ids'], seen: Place['seen'], order: Order): boolean {
  const end = ids.findLast((id) => id !== undefined)
  const last = seen.at(-1)
  if (end === undefined) return false
  if (last === undefined) return true
  if (order === 'tail') return !seen.includes(end)
  return order === 'asc' ? Number(end) > Number(last) : Number(end) < Number(last)
}

/* What the next page has to join: of a list by ids the furthest one reached, of requests the last few. */
function tail(ids: Sheet<unknown>['ids'], seen: Place['seen'], order: Order, overlap: number): Place['seen'] {
  const known = ids.filter((id) => id !== undefined)
  if (known.length === 0) return seen
  if (order === 'tail') return known.slice(-2 * Math.max(overlap, 5))
  return reaches(ids, seen, order) ? known.slice(-1) : seen
}

interface Taken {
  place: Place
  /** Nothing of this page counts: something has left the list, and it is read again from further back. */
  isGap: boolean
  isEnd: boolean
}

/* Something has left the list before the page: it is read again from further back. Requests are read from the head, their
   list being short and joined by the very ids. */
function back<T>(listing: Listing<T>, place: Place, start: number, size: number, order: Order): Taken {
  const { times, until } = place.back ?? { times: 0, until: 0 }
  if (times >= MOST_BACKS) fail(listing, 'same_page')
  const offset = order === 'tail' ? 0 : Math.max(0, start - size * 2 ** times)
  const seen = order === 'tail' ? [] : place.seen
  const turned = { times: times + 1, until: Math.max(until, start) }
  return { place: { offset, seen, stale: 0, back: turned, tries: 0 }, isGap: true, isEnd: false }
}

/* The window at a new place of its list: what the place does not say of a return is forgotten. */
const moved = (window: Window, place: Place): Window => ({ ...window, ...place, back: place.back })

/** Where the list stands after this page. Whatever would pass for progress and is none fails aloud. */
function take<T>(
  { size }: Context,
  listing: Listing<T>,
  sheet: Sheet<T>,
  { start, limit }: { start: number; limit: number },
  place: Place,
  order: Order,
): Taken {
  /* Lists by id have numbers for ids: one that is none says nothing of where the page stands. */
  const ids = order === 'tail' ? sheet.ids : sheet.ids.map((id) => (typeof id === 'number' ? id : undefined))
  if (start > 0 && !joins(ids, place.seen, order)) return back(listing, place, start, size, order)
  if (order !== 'tail') {
    const numbers = ids.filter((id): id is number => typeof id === 'number')
    const sign = order === 'asc' ? 1 : -1
    if (numbers.some((id, index) => index > 0 && (id - (numbers[index - 1] ?? id)) * sign < 0)) {
      fail(listing, 'order_ignored')
    }
  }
  const isFurther = reaches(ids, place.seen, order)
  /* On the way back to where the list stood, a page that brings nothing new is no repeat, as long as it moves on: a list
     that has shrunk ends where it ends. */
  const isOnTheWay = start < (place.back?.until ?? 0) && start + sheet.count > place.offset
  const isBack = order !== 'tail' && !isFurther && isOnTheWay
  /* A page that is short, has no `next` and brings nothing new ends the list: it has reached far enough to show more,
     `pageAt` sees to that. */
  const isEnd = isLast(sheet, limit) || (!sheet.hasNext && !isFurther && !isBack)
  const stale = isEnd || isFurther || isBack ? 0 : place.stale + 1
  if (stale >= STALE) fail(listing, 'same_page')
  const seen = tail(ids, place.seen, order, overlapOf(size))
  const next: Place = { offset: start + sheet.count, seen, stale, tries: 0 }
  /* The returns are counted until the list is read further than it ever was; of requests, for the whole window. */
  if (place.back && (order === 'tail' || !isFurther)) next.back = place.back
  return { place: next, isGap: false, isEnd }
}

/* One type of a note that amo does not know, and it filters by none. */
function checkTypes<T>(listing: Listing<T>, items: readonly T[], types: readonly string[] | undefined): void {
  if (types && items.some((item) => !types.includes(Reflect.get(Object(item), 'note_type')))) {
    fail(listing, 'filter_ignored')
  }
}

/* amo ignores a filter it does not know and gives everything. A thing changed at this very moment may show a later time
   than the window it was found in, never an earlier one. */
function checkTimes<T>(
  listing: Listing<T>,
  items: readonly T[],
  field: 'updated_at' | 'created_at',
  { from, to }: { from: number; to: number },
): void {
  let dated = 0
  let older = 0
  let newer = 0
  for (const item of items) {
    const at: unknown = Reflect.get(Object(item), field)
    if (typeof at !== 'number') continue
    dated += 1
    if (at < from - 1) older += 1
    else if (at > to + 1) newer += 1
  }
  if (older * 2 > dated || (dated >= 5 && newer === dated)) fail(listing, 'filter_ignored')
}

const isDone = ({ left, todo }: Cursor): boolean => left === null && todo === undefined

function stepOf(cursor: Cursor, items: ItemOf<Feed>[] = [], rejected: Rejected[] = []): Outcome {
  return { feed: cursor.feed, items, rejected, gone: [], cursor, done: isDone(cursor) }
}

/** The window is read: the next one, or the end of the pass. */
function close(cursor: Cursor, window: Window, items: ItemOf<Feed>[], rejected: Rejected[]): Outcome {
  const left = cursor.left ?? window
  const rest = cursor.newest ? { from: left.from, to: window.from - 1 } : { from: window.to + 1, to: left.to }
  const isOver = rest.from > rest.to
  const next: Cursor = {
    ...cursor,
    window: null,
    left: isOver ? null : rest,
    /* A pass of changes is over: all up to its end has been read. */
    ...(isOver && cursor.mode === 'changes' && { since: left.to }),
  }
  return stepOf(next, items, rejected)
}

/** A window that has held many elements is made narrower, one that has held few and was not cut by the pass wider. */
function adapted({ windowItems }: Context, width: number, window: Window, count: number): number {
  const span = window.to - window.from + 1
  /* A window laid at its data is wider than the width it was asked with: that one is narrowed. */
  if (count > windowItems * 1.5) {
    return Math.max(1, Math.floor(Math.min(span, width) * Math.max(windowItems / count, 1 / 4)))
  }
  /* Only a window of the width tells whether that width is small: a part cut out of a split one does not. */
  if (count < windowItems / 2 && span === width) {
    return Math.min(WIDEST, span * Math.min(8, Math.ceil(windowItems / Math.max(count, 1))))
  }
  return width
}

/* amo has not answered: ask less. A range that cannot be asked in smaller parts is asked again twice more. */
function recover(cursor: Cursor, window: Window, error: unknown, canSplit: boolean): Outcome {
  if (!isAmoError(error, 'unavailable')) throw error
  const again = (tries: number): Outcome => ({ ...stepOf({ ...cursor, window: { ...window, tries } }), failure: error })
  /* In the middle of a window one silence may be amo's alone: the same is asked once more before all is begun anew. */
  if (window.offset > 0 && window.tries === 0) return again(1)
  const end = window.at ?? window.to
  const span = end - window.from + 1
  if (canSplit && span > 1) {
    const left = cursor.newest && cursor.left ? { from: cursor.left.from, to: end } : cursor.left
    return { ...stepOf({ ...cursor, left, window: null, width: Math.floor(span / 2) }), failure: error }
  }
  if (window.tries >= 2) throw error
  return again(window.tries + 1)
}

const PIPELINES = 'GET /api/v4/leads/pipelines'
const stagesShape = z.looseObject({
  id: z.int(),
  _embedded: z.looseObject({ statuses: z.array(z.looseObject({ id: z.int(), type: z.int() })) }),
})

/** `[pipeline_id, status_id]` of the incoming requests, as they are now: asked of amo itself, no memory passes here. */
async function incomingStages({ transport }: Context): Promise<[number, number][]> {
  const answer = await transport.send(PIPELINES)
  const { elements } = readList('pipelines', PIPELINES, answer)
  /* An account without a pipeline does not exist. */
  if (elements.length === 0) throw new AmoError('unavailable', { operation: PIPELINES, status: answer.status })
  return readAll(stagesShape, PIPELINES, answer, elements).flatMap(({ id, _embedded }) =>
    _embedded.statuses.flatMap((stage): [number, number][] => (stage.type === 1 ? [[id, stage.id]] : [])),
  )
}

async function timedStep(ctx: Context, cursor: Cursor, window: Window): Promise<Outcome> {
  const isSecondLook = window.lane === 1
  if (isSecondLook && cursor.incoming === undefined) {
    let incoming: [number, number][]
    try {
      incoming = await incomingStages(ctx)
    } catch (error) {
      return recover(cursor, window, error, false)
    }
    const next = { ...cursor, incoming }
    return incoming.length === 0 ? close(next, window, [], []) : stepOf(next)
  }
  const listing = listingOf(cursor, window, ctx.with)
  const at = pageAt(window.offset, ctx.size, overlapOf(ctx.size))
  let sheet: Sheet<ItemOf<Feed>>
  try {
    sheet = await readSheet(ctx.transport, listing, at.limit, at.page)
  } catch (error) {
    return recover(cursor, window, error, true)
  }
  const { place, isGap, isEnd } = take(ctx, listing, sheet, at, window, 'asc')
  if (isGap) return stepOf({ ...cursor, window: moved(window, place) })
  checkTimes(listing, sheet.items, 'updated_at', window)
  /* Only notes have types among these lists. */
  checkTypes(listing, sheet.items, cursor.types)
  if (isSecondLook && sheet.items.length >= 5) {
    const stages = new Set(cursor.incoming?.map((pair) => pair.join()))
    const isAmong = (item: ItemOf<Feed>) =>
      stages.has(`${String(Reflect.get(item, 'pipeline_id'))},${String(Reflect.get(item, 'status_id'))}`)
    if (!sheet.items.some((item) => isAmong(item))) fail(listing, 'filter_ignored')
  }
  const { items, rejected } = sheet
  if (!isEnd) {
    const isDeep = !isSecondLook && place.offset >= TOO_DEEP * ctx.windowItems
    const next = isDeep ? narrowed(ctx, cursor, window, items, place.offset) : undefined
    return stepOf(next ?? { ...cursor, window: moved(window, place) }, items, rejected)
  }
  if (isSecondLook) return close(cursor, window, items, rejected)

  const width = adapted(ctx, cursor.width, window, place.offset)
  /* The requests amo has not taken yet are left out of the list of deals: they are asked for by their stages. */
  if (cursor.feed !== 'leads' || cursor.incoming?.length === 0) {
    return close({ ...cursor, width }, window, items, rejected)
  }
  const second: Window = { ...FRESH_PLACE, from: window.from, to: window.to, lane: 1 }
  return stepOf({ ...cursor, width, window: second }, items, rejected)
}

/* A window that has turned out too deep is begun anew, narrower. A page is taken by ids, so its moments are a sample of
   the whole: what has been read lies at least as densely as that sample says, and the new window is laid where the data
   lies, not cut in equal parts of a range that may be mostly empty: a large empty part before it is read first, by
   itself. `undefined`: all of one second, which no narrower window holds less of. */
function narrowed(
  { windowItems }: Context,
  cursor: Cursor,
  { from, to }: Window,
  items: readonly ItemOf<Feed>[],
  read: number,
): Cursor | undefined {
  const span = to - from + 1
  if (span <= 1) return undefined
  const times = items.map((item) => Number(Reflect.get(Object(item), 'updated_at')))
  const [first, last] = [Math.min(...times), Math.max(...times)]
  if (!(last > first)) return undefined
  const width = Math.max(1, Math.min(Math.ceil(span / 4), Math.ceil(((last - first + 1) * windowItems) / read)))
  /* The end of the range the walk comes from, and the end of the data nearest to it. */
  const edge = cursor.newest ? Math.min(last, to) : Math.max(first, from)
  const empty = cursor.newest ? { from: edge + 1, to } : { from, to: edge - 1 }
  const laid = cursor.newest
    ? { from: Math.max(from, edge - width + 1), to }
    : { from, to: Math.min(to, edge + width - 1) }
  const isMostlyEmpty = (empty.to - empty.from + 1) * 2 > span
  /* Else it must still be much narrower than it was, or the range is begun again from its end by width alone. */
  const part = isMostlyEmpty ? empty : (laid.to - laid.from + 1) * 2 <= span ? laid : undefined
  return { ...cursor, width, window: part ? { ...FRESH_PLACE, ...part } : null }
}

/* Smaller pages of the same list: amo breaks a tie of one second differently for them. */
const otherSize = (size: number): number => Math.max(1, Math.floor((size * 4) / 5))

async function wholeStep(ctx: Context, cursor: Cursor, window: Window): Promise<Outcome> {
  const listing = listingOf(cursor, window, ctx.with)
  /* Incoming requests are ordered by their time alone: a list of several pages is read twice, in pages of two sizes. */
  const isSecondLook = window.lane === 1
  const size = isSecondLook ? otherSize(ctx.size) : ctx.size
  const at = pageAt(window.offset, size, overlapOf(size))
  let sheet: Sheet<ItemOf<Feed>>
  try {
    sheet = await readSheet(ctx.transport, listing, at.limit, at.page)
  } catch (error) {
    return recover(cursor, window, error, false)
  }
  /* amo lists these newest first, whatever order is asked: buyers and elements by id, requests by the time they came. */
  const order = cursor.feed === 'unsorted' ? 'tail' : 'desc'
  const { place, isGap, isEnd } = take({ ...ctx, size }, listing, sheet, at, window, order)
  if (isGap) return stepOf({ ...cursor, window: moved(window, place) })
  if (!isEnd) return stepOf({ ...cursor, window: moved(window, place) }, sheet.items, sheet.rejected)
  if (order === 'tail' && !isSecondLook && place.offset > size) {
    const second: Window = { ...FRESH_PLACE, from: window.from, to: window.to, lane: 1 }
    return stepOf({ ...cursor, window: second }, sheet.items, sheet.rejected)
  }
  return close(cursor, window, sheet.items, sheet.rejected)
}

const buyerShape = z.looseObject({ id: z.int().positive() })

/* Notes of buyers have a list of all of them, which in a large account never answers: they are asked buyer by buyer. */
async function buyersStep(ctx: Context, cursor: Cursor, window: Window): Promise<Outcome> {
  const { buyers = { queue: [], list: FRESH_PLACE, isEnd: false } } = window
  const [customer] = buyers.queue

  if (customer === undefined) {
    if (buyers.isEnd) return close(cursor, window, [], [])
    const operation = 'GET /api/v4/customers'
    const listing = { operation, key: 'customers', shape: buyerShape, query: {} }
    const at = pageAt(buyers.list.offset, ctx.size, overlapOf(ctx.size))
    let sheet: Sheet<z.infer<typeof buyerShape>>
    try {
      sheet = await readSheet(ctx.transport, listing, at.limit, at.page)
    } catch (error) {
      return recover(cursor, window, error, false)
    }
    const { place, isGap, isEnd } = take(ctx, listing, sheet, at, buyers.list, 'desc')
    const last = buyers.list.seen.at(-1)
    const queue = isGap ? [] : sheet.items.flatMap(({ id }) => (last === undefined || id < Number(last) ? [id] : []))
    return stepOf({ ...cursor, window: { ...window, tries: 0, buyers: { queue, list: place, isEnd } } })
  }

  const listing = buyersNotesListing(cursor, customer, window, ctx.with)
  const at = pageAt(window.offset, ctx.size, overlapOf(ctx.size))
  const next = (items: ItemOf<Feed>[] = [], rejected: Rejected[] = [], place?: Place): Outcome => {
    const queue = place ? buyers.queue : buyers.queue.slice(1)
    const rest = { ...moved(window, place ?? FRESH_PLACE), buyers: { ...buyers, queue } }
    return stepOf({ ...cursor, window: rest }, items, rejected)
  }
  let sheet: Sheet<ItemOf<Feed>>
  try {
    sheet = await readSheet(ctx.transport, listing, at.limit, at.page)
  } catch (error) {
    return recover(cursor, window, error, false)
  }
  const { place, isGap, isEnd } = take(ctx, listing, sheet, at, window, 'asc')
  if (isGap) return next([], [], place)
  checkTimes(listing, sheet.items, 'updated_at', window)
  checkTypes(listing, sheet.items, cursor.types)
  return next(sheet.items, sheet.rejected, isEnd ? undefined : place)
}

/* A second that does not fit a page is read twice, in pages of two sizes: inside a second amo has no order, its pages
   overlap and may leave one out, the same way for the same page size. The fewer to a page the more it leaves out, so the
   second reading takes the most amo gives. The range ends a second later, a range that ends on the second holds only a
   part of it. */
async function clusterStep(
  ctx: Context,
  cursor: Cursor,
  window: Window,
  { at, isSecond, page }: NonNullable<Window['cluster']>,
): Promise<Outcome> {
  const listing = eventsListing(cursor, { from: at, to: at + 1 }, ctx.with)
  const limit = !isSecond ? ctx.size : ctx.size === MOST_TO_A_PAGE ? otherSize(ctx.size) : MOST_TO_A_PAGE
  let sheet: Sheet<ItemOf<Feed>>
  try {
    sheet = await readSheet(ctx.transport, listing, limit, page)
  } catch (error) {
    return recover(cursor, window, error, false)
  }
  /* Pages of one second may repeat some of each other; the very same page again and again is `page` ignored. */
  const ids = sheet.ids.filter((id) => id !== undefined)
  const isSame = page > 1 && ids.length === window.seen.length && ids.every((id, place) => id === window.seen[place])
  const stale = isSame ? window.stale + 1 : 0
  if (stale >= STALE || page >= MOST_CLUSTER_PAGES) fail(listing, 'same_page')
  const read = { ...window, offset: window.offset + sheet.count, tries: 0, stale }
  const { items, rejected } = sheet
  if (!isLast(sheet, limit)) {
    const cluster = { at, isSecond, page: page + 1 }
    return stepOf({ ...cursor, window: { ...read, seen: ids, cluster } }, items, rejected)
  }
  if (!isSecond) {
    const next = { ...read, seen: [], stale: 0, cluster: { at, isSecond: true, page: 1 } }
    return stepOf({ ...cursor, window: next }, items, rejected)
  }
  const { cluster: _, ...rest } = read
  if (at - 1 >= window.from) {
    return stepOf({ ...cursor, window: { ...rest, seen: [], stale: 0, at: at - 1 } }, items, rejected)
  }
  return close({ ...cursor, width: adapted(ctx, cursor.width, window, read.offset) }, window, items, rejected)
}

/* Events have no order but the newest first, and within a second none at all: the first page of what is left is read,
   and what is left shrinks to the second of its oldest. */
async function eventsStep(ctx: Context, cursor: Cursor, window: Window): Promise<Outcome> {
  if (window.cluster) return clusterStep(ctx, cursor, window, window.cluster)
  const at = window.at ?? window.to
  const listing = eventsListing(cursor, { from: window.from - 1, to: at + 1 }, ctx.with)
  let sheet: Sheet<ItemOf<Feed>>
  try {
    sheet = await readSheet(ctx.transport, listing, ctx.size, 1)
  } catch (error) {
    return recover(cursor, window, error, true)
  }
  checkTimes(listing, sheet.items, 'created_at', { from: window.from, to: at })
  const times = sheet.items.map((item): number => Reflect.get(item, 'created_at'))
  if (times.some((time, index) => index > 0 && time > (times[index - 1] ?? time))) fail(listing, 'order_ignored')

  const count = window.offset + sheet.count
  const { rejected } = sheet
  /* The second before the window is asked too and may come only in part: it belongs to the window before. */
  const items = sheet.items.filter((_, index) => (times[index] ?? 0) >= window.from)
  const end = () => close({ ...cursor, width: adapted(ctx, cursor.width, window, count) }, window, items, rejected)
  if (isLast(sheet, ctx.size)) return end()
  const oldest = times.at(-1) ?? fail(listing, 'unreadable')
  if (oldest < at) {
    if (oldest < window.from) return end()
    return stepOf({ ...cursor, window: { ...window, offset: count, tries: 0, at: oldest } }, items, rejected)
  }
  const read = { ...window, offset: count, tries: 0, seen: [], cluster: { at, isSecond: false, page: 1 } }
  return stepOf({ ...cursor, window: read }, items, rejected)
}

/* What these events ask is written into the cursor that moves past them. */
function followed(step: Outcome): Outcome {
  const { follow: feeds, todo: before } = step.cursor
  if (!feeds || step.items.length === 0) return step
  /* The items of the feed of events are events. */
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above
  const { todo, gone } = follow(step.items as unknown as Event[], new Set(feeds), before)
  const cursor: Cursor = { ...step.cursor, todo }
  return { ...step, gone, cursor, done: isDone(cursor) }
}

const isFull = ({ ids, again }: Todo): boolean =>
  [...Object.values(ids), ...Object.values(again)].some((list) => list.length >= IDS_AT_ONCE)

const withTodo = (cursor: Cursor, todo: Todo): Cursor => ({ ...cursor, todo: isIdle(todo) ? undefined : todo })

/* A question after an event that amo refuses: what the account or the key has not is let go and told, silence is waited
   out. */
function refused(cursor: Cursor, todo: Todo, error: unknown, drop: (next: Todo) => void): Outcome {
  if (isAmoError(error, 'unavailable')) return { ...stepOf(cursor), failure: error }
  if (!isAmoError(error, 'switched_off', 'forbidden', 'not_found')) throw error
  const next = copyOf(todo)
  drop(next)
  return { ...stepOf(withTodo(cursor, next)), failure: error }
}

/* Cards and tasks the events have named, asked for by their ids: those that do not come are asked once more. */
async function namedStep(
  ctx: Context,
  cursor: Cursor,
  todo: Todo,
  from: 'ids' | 'again',
  feed: Followed,
  heard: () => number,
): Promise<Outcome> {
  const chunk = (todo[from][feed] ?? []).slice(0, IDS_AT_ONCE)
  const listing = idsListing(feed, chunk, ctx.with)
  let sheet: Sheet<ItemOf<Feed>>
  try {
    sheet = await readSheet(ctx.transport, listing, IDS_AT_ONCE, 1)
  } catch (error) {
    return refused(cursor, todo, error, (next) => delete next[from][feed])
  }
  const asked = new Set<number | string>(chunk)
  if (sheet.ids.some((id) => id !== undefined && !asked.has(id))) fail(listing, 'filter_ignored')
  const given = new Set(sheet.ids)
  const absent = chunk.filter((id) => !given.has(id))

  const next = copyOf(todo)
  const rest = (next[from][feed] ?? []).slice(chunk.length)
  if (rest.length > 0) next[from][feed] = rest
  else delete next[from][feed]
  if (from === 'ids' && absent.length > 0) next.again[feed] = [...(next.again[feed] ?? []), ...absent]
  const at = heard()
  const gone = from === 'again' ? absent.map((id): Gone => ({ feed, id, at })) : []
  return { ...stepOf(withTodo(cursor, next), sheet.items, sheet.rejected), feed, gone, isFollowUp: true }
}

/* The first cards of the first of these are done with. */
function passed(todo: Todo, count: number): Todo {
  const next = copyOf(todo)
  const [first] = next.of
  if (!first) return next
  first.cards = first.cards.slice(count)
  delete first.place
  if (first.cards.length === 0) next.of.shift()
  return next
}

/* The tasks or the notes of cards that have come back or have taken others in, page by page. */
async function ofStep(ctx: Context, cursor: Cursor, todo: Todo): Promise<Outcome> {
  const [job] = todo.of
  if (!job) return stepOf(withTodo(cursor, todo))
  const { feed, card } = job
  /* Notes of buyers are listed buyer by buyer. */
  const atOnce = feed === 'notes:customers' ? 1 : CARDS_AT_ONCE
  const listing = ofListing(feed, card, job.cards.slice(0, atOnce), ctx.with)
  const place = job.place ?? FRESH_PLACE
  const at = pageAt(place.offset, ctx.size, overlapOf(ctx.size))
  let sheet: Sheet<ItemOf<Feed>>
  try {
    sheet = await readSheet(ctx.transport, listing, at.limit, at.page)
  } catch (error) {
    return refused(cursor, todo, error, (next) => next.of.shift())
  }
  const taken = take(ctx, listing, sheet, at, place, 'asc')
  const next = taken.isEnd
    ? passed(todo, atOnce)
    : { ...todo, of: [{ ...job, place: taken.place }, ...todo.of.slice(1)] }
  const items = taken.isGap ? [] : sheet.items
  const rejected = taken.isGap ? [] : sheet.rejected
  return { ...stepOf(withTodo(cursor, next), items, rejected), feed, isFollowUp: true }
}

/* What the events have asked: full questions as soon as there are any, the rest when the events of the pass are read (only
   then is it called without a full one), so that a whole restore is read after every deletion before it. */
function followStep(ctx: Context, cursor: Cursor, todo: Todo, heard: () => number): Promise<Outcome> {
  for (const enough of [IDS_AT_ONCE, 1]) {
    for (const from of ['ids', 'again'] as const) {
      const feed = FOLLOWED.find((one) => (todo[from][one]?.length ?? 0) >= enough)
      if (feed) return namedStep(ctx, cursor, todo, from, feed, heard)
    }
  }
  return ofStep(ctx, cursor, todo)
}

function openWindow(cursor: Cursor, { from, to }: { from: number; to: number }): Window {
  const family = familyOf(cursor.feed)
  if (family === 'whole' || family === 'buyers') return { ...FRESH_PLACE, from, to }
  const window = cursor.newest
    ? { ...FRESH_PLACE, from: Math.max(from, to - cursor.width + 1), to }
    : { ...FRESH_PLACE, from, to: Math.min(to, from + cursor.width - 1) }
  return family === 'events' ? { ...window, at: window.to } : window
}

/* A pass of changes is bounded by amo's clock, not by this machine's: one that runs ahead would call unread seconds read.
   `before` is the cursor that asked, its pass open; `heard` amo's clock at the answer. */
function onAmoClock(now: number, before: Cursor, step: Outcome, heard: number): Outcome {
  const { left: asked, clock: known, skew: last } = before
  if (!asked) return step
  const skew = Math.round(now - heard)
  /* The first word of amo to a cursor whose `since` was this machine's, and it runs ahead: the pass begins anew, that
     much earlier. */
  if (known === undefined && last === undefined && skew > SKEW) {
    const left = { from: Math.max(2, asked.from - skew), to: heard }
    const { since, width } = before
    return { ...step, cursor: { ...step.cursor, since, width, left, window: null, skew, clock: heard }, done: false }
  }
  const clock = known ?? heard
  const { left, since } = step.cursor
  if (left === null) {
    const { clock: _, ...cursor } = step.cursor
    return { ...step, cursor: { ...cursor, since: Math.min(since, clock), skew } }
  }
  /* A machine behind: the pass is stretched to amo's present. */
  const to = known === undefined ? Math.max(left.to, heard) : left.to
  return { ...step, cursor: { ...step.cursor, left: { from: left.from, to }, skew, clock } }
}

/** Asks amo at most once and tells where the walk then stands. */
export async function advance(ctx: Context, given: Cursor): Promise<Outcome> {
  let cursor = readCursor(given)
  /* amo's clock at the answer, seconds; NaN: the answer has not told. */
  let date = Number.NaN
  const listening: Context = {
    ...ctx,
    transport: {
      ...ctx.transport,
      send: async (operation, parts) => {
        const answer = await ctx.transport.send(operation, parts)
        date = Math.floor(Date.parse(answer.date ?? '') / 1000)
        return answer
      },
    },
  }
  const { todo } = cursor
  if (todo && (cursor.left === null || isFull(todo))) {
    return followStep(listening, cursor, todo, () => (Number.isNaN(date) ? ctx.now() : date))
  }

  let { left } = cursor
  if (left === null) {
    if (cursor.mode === 'load') return stepOf(cursor)
    /* The next pass of changes: from a little before the last one to now, and not a moment further. */
    const from = Math.max(2, cursor.since - cursor.overlap)
    const { incoming: _, clock: __, ...kept } = cursor
    left = { from, to: Math.max(from, ctx.now() - (cursor.skew ?? 0)) }
    cursor = { ...kept, left, window: null }
  }
  const window = cursor.window ?? openWindow(cursor, left)
  cursor = { ...cursor, window }
  const family = familyOf(cursor.feed)
  let step: Outcome
  if (family === 'events') step = followed(await eventsStep(listening, cursor, window))
  else if (family === 'whole') step = await wholeStep(listening, cursor, window)
  else step = await (family === 'buyers' ? buyersStep : timedStep)(listening, cursor, window)
  return cursor.mode === 'changes' && !Number.isNaN(date) ? onAmoClock(ctx.now(), cursor, step, date) : step
}
