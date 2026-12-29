// One step of a walk: one request, and the cursor that follows it. Nothing is kept between two steps but the cursor.

import { z } from 'zod'

import type { Directory } from '../directory.ts'
import { AmoError, isAmoError } from '../errors.ts'
import type { Transport } from '../transport.ts'
import { type Cursor, type Feed, type Place, readCursor, type Window } from './cursor.ts'
import { buyersNotesListing, eventsListing, familyOf, type ItemOf, listingOf, type WalkWith } from './feeds.ts'
import { isLast, type Listing, pageAt, readSheet, type Rejected, type Sheet } from './page.ts'

export interface Step<F extends Feed = Feed> {
  feed: F
  items: ItemOf<F>[]
  /** Elements amo gave in a shape nobody can read; the walk goes on past them. */
  rejected: Rejected[]
  /** What to store, in the same transaction as the items. */
  cursor: Cursor<F>
  /** The pass is over: a load is finished, the changes are caught up until the next one. */
  done: boolean
  /** amo has not answered this question: the cursor asks a narrower one, or the same again. */
  failure?: AmoError
}

export interface Context {
  /** `low` priority and one attempt: what does not answer is split, not asked again and again. */
  transport: Transport
  directory: Directory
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
const MOST_CLUSTER_PAGES = 1000
/* A page deep in a list takes amo seconds: a window that has turned out to hold so many times what it should is read
   anew in quarters. */
const TOO_DEEP = 5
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
  if (end === undefined || last === undefined) return true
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

/** Where the list stands after this page. Whatever would pass for progress and is none fails aloud. */
function take<T>(
  { size }: Context,
  listing: Listing<T>,
  sheet: Sheet<T>,
  { start, limit }: { start: number; limit: number },
  place: Place,
  order: Order,
): Taken {
  if (start > 0 && !joins(sheet.ids, place.seen, order)) {
    return { place: { ...place, offset: Math.max(0, start - size), back: true, tries: 0 }, isGap: true, isEnd: false }
  }
  if (order !== 'tail') {
    const numbers = sheet.ids.flatMap((id) => (id === undefined ? [] : [Number(id)]))
    const sign = order === 'asc' ? 1 : -1
    if (numbers.some((id, index) => index > 0 && (id - (numbers[index - 1] ?? id)) * sign < 0)) {
      fail(listing, 'order_ignored')
    }
  }
  const isFurther = reaches(sheet.ids, place.seen, order)
  /* After a page that is short and has no `next` another is asked for: one that brings nothing new ends the list. */
  const isEnd = isLast(sheet, limit) || (!sheet.hasNext && !isFurther)
  const isBack = place.back === true && !isFurther
  const stale = isEnd || isFurther || isBack ? 0 : place.stale + 1
  if (stale >= STALE) fail(listing, 'same_page')
  const seen = tail(sheet.ids, place.seen, order, overlapOf(size))
  return { place: { offset: start + sheet.count, seen, stale, tries: 0, back: isBack }, isGap: false, isEnd }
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

function stepOf<F extends Feed>(cursor: Cursor<F>, items: ItemOf<F>[] = [], rejected: Rejected[] = []): Step<F> {
  return { feed: cursor.feed, items, rejected, cursor, done: cursor.left === null }
}

/** The window is read: the next one, or the end of the pass. */
function close<F extends Feed>(cursor: Cursor<F>, window: Window, items: ItemOf<F>[], rejected: Rejected[]): Step<F> {
  const left = cursor.left ?? window
  const rest = cursor.newest ? { from: left.from, to: window.from - 1 } : { from: window.to + 1, to: left.to }
  const isOver = rest.from > rest.to
  const next: Cursor<F> = {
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
  if (count > windowItems * 1.5) return Math.max(1, Math.floor(span * Math.max(windowItems / count, 1 / 4)))
  if (count < windowItems / 2 && span >= width) {
    return Math.min(WIDEST, span * Math.min(8, Math.ceil(windowItems / Math.max(count, 1))))
  }
  return width
}

/* amo has not answered: ask less. A range that cannot be asked in smaller parts is asked again twice more. */
function recover<F extends Feed>(cursor: Cursor<F>, window: Window, error: unknown, canSplit: boolean): Step<F> {
  if (!isAmoError(error, 'unavailable')) throw error
  const again = (tries: number): Step<F> => ({
    ...stepOf({ ...cursor, window: { ...window, tries } }),
    failure: error,
  })
  /* In the middle of a window one silence may be amo's alone: the same is asked once more before all is begun anew. */
  if (window.offset > 0 && window.tries === 0) return again(1)
  const end = window.at ?? window.to
  const span = end - window.from + 1
  if (canSplit && !window.cluster && span > 1) {
    const left = cursor.newest && cursor.left ? { from: cursor.left.from, to: end } : cursor.left
    return { ...stepOf({ ...cursor, left, window: null, width: Math.floor(span / 2) }), failure: error }
  }
  if (window.tries >= 2) throw error
  return again(window.tries + 1)
}

/** `[pipeline_id, status_id]` of the incoming requests, as they are now. */
async function incomingStages({ directory }: Context): Promise<[number, number][]> {
  await directory.forget('pipelines')
  const pipelines = await directory.pipelines()
  return pipelines.flatMap(({ id, _embedded }) =>
    _embedded.statuses.flatMap((stage): [number, number][] => (stage.type === 1 ? [[id, stage.id]] : [])),
  )
}

async function timedStep<F extends Feed>(ctx: Context, cursor: Cursor<F>, window: Window): Promise<Step<F>> {
  const isSecondLook = window.lane === 1
  if (isSecondLook && cursor.incoming === undefined) {
    const incoming = await incomingStages(ctx)
    const next = { ...cursor, incoming }
    return incoming.length === 0 ? close(next, window, [], []) : stepOf(next)
  }
  const listing = listingOf(cursor, window, ctx.with)
  const at = pageAt(window.offset, ctx.size, overlapOf(ctx.size))
  let sheet: Sheet<ItemOf<F>>
  try {
    sheet = await readSheet(ctx.transport, listing, at.limit, at.page)
  } catch (error) {
    return recover(cursor, window, error, true)
  }
  const { place, isGap, isEnd } = take(ctx, listing, sheet, at, window, 'asc')
  if (isGap) return stepOf({ ...cursor, window: { ...window, ...place } })
  checkTimes(listing, sheet.items, 'updated_at', window)
  /* Only notes have types among these lists. */
  checkTypes(listing, sheet.items, cursor.types)
  if (isSecondLook && sheet.items.length >= 5) {
    const stages = new Set(cursor.incoming?.map((pair) => pair.join()))
    const isAmong = (item: ItemOf<F>) =>
      stages.has(`${String(Reflect.get(item, 'pipeline_id'))},${String(Reflect.get(item, 'status_id'))}`)
    if (!sheet.items.some((item) => isAmong(item))) fail(listing, 'filter_ignored')
  }
  const { items, rejected } = sheet
  if (!isEnd) {
    const span = window.to - window.from + 1
    /* All of one second stays as it is: no narrower window would hold less of it. */
    const isDeep = !isSecondLook && span > 1 && place.offset >= TOO_DEEP * ctx.windowItems
    const isSpread = isDeep && new Set<unknown>(items.map((item) => Reflect.get(Object(item), 'updated_at'))).size > 1
    if (isSpread) return stepOf({ ...cursor, width: Math.ceil(span / 4), window: null }, items, rejected)
    return stepOf({ ...cursor, window: { ...window, ...place } }, items, rejected)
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

/* Smaller pages of the same list: amo breaks a tie of one second differently for them. */
const otherSize = (size: number): number => Math.max(1, Math.floor((size * 4) / 5))

async function wholeStep<F extends Feed>(ctx: Context, cursor: Cursor<F>, window: Window): Promise<Step<F>> {
  const listing = listingOf(cursor, window, ctx.with)
  /* Incoming requests are ordered by their time alone: a list of several pages is read twice, in pages of two sizes. */
  const isSecondLook = window.lane === 1
  const size = isSecondLook ? otherSize(ctx.size) : ctx.size
  const at = pageAt(window.offset, size, overlapOf(size))
  let sheet: Sheet<ItemOf<F>>
  try {
    sheet = await readSheet(ctx.transport, listing, at.limit, at.page)
  } catch (error) {
    return recover(cursor, window, error, false)
  }
  /* amo lists these newest first, whatever order is asked: buyers and elements by id, requests by the time they came. */
  const order = cursor.feed === 'unsorted' ? 'tail' : 'desc'
  const { place, isGap, isEnd } = take({ ...ctx, size }, listing, sheet, at, window, order)
  if (isGap) return stepOf({ ...cursor, window: { ...window, ...place } })
  if (!isEnd) return stepOf({ ...cursor, window: { ...window, ...place } }, sheet.items, sheet.rejected)
  if (order === 'tail' && !isSecondLook && place.offset > size) {
    const second: Window = { ...FRESH_PLACE, from: window.from, to: window.to, lane: 1 }
    return stepOf({ ...cursor, window: second }, sheet.items, sheet.rejected)
  }
  return close(cursor, window, sheet.items, sheet.rejected)
}

const buyerShape = z.looseObject({ id: z.int().positive() })

/* Notes of buyers have a list of all of them, which in a large account never answers: they are asked buyer by buyer. */
async function buyersStep<F extends Feed>(ctx: Context, cursor: Cursor<F>, window: Window): Promise<Step<F>> {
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
  const next = (items: ItemOf<F>[] = [], rejected: Rejected[] = [], place?: Place): Step<F> => {
    const rest = place ?? FRESH_PLACE
    const queue = place ? buyers.queue : buyers.queue.slice(1)
    return stepOf({ ...cursor, window: { ...window, ...rest, buyers: { ...buyers, queue } } }, items, rejected)
  }
  let sheet: Sheet<ItemOf<F>>
  try {
    sheet = await readSheet(ctx.transport, listing, at.limit, at.page)
  } catch (error) {
    /* Gone since the list of buyers was read. */
    if (isAmoError(error, 'not_found')) return next()
    return recover(cursor, window, error, false)
  }
  const { place, isGap, isEnd } = take(ctx, listing, sheet, at, window, 'asc')
  if (isGap) return next([], [], place)
  checkTimes(listing, sheet.items, 'updated_at', window)
  checkTypes(listing, sheet.items, cursor.types)
  return next(sheet.items, sheet.rejected, isEnd ? undefined : place)
}

/* A second that does not fit a page is read in the two forms amo compares it in, and once more in pages of another size:
   inside a second amo has no order, its pages overlap and may leave one out, the same way for the same page size. */
async function clusterStep<F extends Feed>(
  ctx: Context,
  cursor: Cursor<F>,
  window: Window,
  { at, form, page }: NonNullable<Window['cluster']>,
): Promise<Step<F>> {
  const range = form === 1 ? { from: at, to: at } : { from: at, to: at + 1 }
  const listing = eventsListing(cursor, range, ctx.with)
  const limit = form === 2 ? otherSize(ctx.size) : ctx.size
  let sheet: Sheet<ItemOf<F>>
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
    return stepOf({ ...cursor, window: { ...read, seen: ids, cluster: { at, form, page: page + 1 } } }, items, rejected)
  }
  if (form < 2) {
    const next = { ...read, seen: [], stale: 0, cluster: { at, form: form + 1, page: 1 } }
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
async function eventsStep<F extends Feed>(ctx: Context, cursor: Cursor<F>, window: Window): Promise<Step<F>> {
  if (window.cluster) return clusterStep(ctx, cursor, window, window.cluster)
  const at = window.at ?? window.to
  const listing = eventsListing(cursor, { from: window.from - 1, to: at + 1 }, ctx.with)
  let sheet: Sheet<ItemOf<F>>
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
  /* The second before the window is asked too, and may come only in part: half of it, a deletion without the restore
     that followed it, must not be told. */
  const items = sheet.items.filter((_, index) => (times[index] ?? 0) >= window.from)
  const end = () => close({ ...cursor, width: adapted(ctx, cursor.width, window, count) }, window, items, rejected)
  if (isLast(sheet, ctx.size)) return end()
  const oldest = times.at(-1) ?? fail(listing, 'unreadable')
  if (oldest < at) {
    if (oldest < window.from) return end()
    return stepOf({ ...cursor, window: { ...window, offset: count, tries: 0, at: oldest } }, items, rejected)
  }
  const read = { ...window, offset: count, tries: 0, seen: [], cluster: { at, form: 0, page: 1 } }
  return stepOf({ ...cursor, window: read }, items, rejected)
}

function openWindow(cursor: Cursor, { from, to }: { from: number; to: number }): Window {
  const family = familyOf(cursor.feed)
  if (family === 'whole' || family === 'buyers') return { ...FRESH_PLACE, from, to }
  const window = cursor.newest
    ? { ...FRESH_PLACE, from: Math.max(from, to - cursor.width + 1), to }
    : { ...FRESH_PLACE, from, to: Math.min(to, from + cursor.width - 1) }
  return family === 'events' ? { ...window, at: window.to } : window
}

/** Asks amo at most once and tells where the walk then stands. */
export async function advance<F extends Feed>(ctx: Context, given: Cursor<F>): Promise<Step<F>> {
  let cursor = readCursor(given)
  let { left } = cursor
  if (left === null) {
    if (cursor.mode === 'load') return stepOf(cursor)
    /* The next pass of changes: from a little before the last one to now, and not a moment further. */
    const from = Math.max(2, cursor.since - cursor.overlap)
    const { incoming: _, ...kept } = cursor
    left = { from, to: Math.max(from, ctx.now()) }
    cursor = { ...kept, left, window: null }
  }
  const window = cursor.window ?? openWindow(cursor, left)
  cursor = { ...cursor, window }
  const family = familyOf(cursor.feed)
  if (family === 'events') return eventsStep(ctx, cursor, window)
  if (family === 'whole') return wholeStep(ctx, cursor, window)
  return family === 'buyers' ? buyersStep(ctx, cursor, window) : timedStep(ctx, cursor, window)
}
