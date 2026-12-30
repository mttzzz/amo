// One step of a walk: one request, and the cursor that follows it. Nothing is kept between two steps but the cursor.

import { z } from '#zod'

import { readAll, readList } from '../answers.ts'
import { AmoError, type AmoErrorKind, isAmoError } from '../errors.ts'
import type { Event } from '../events.ts'
import type { Transport } from '../transport.ts'
import {
  type Ask,
  type CardType,
  type Cursor,
  type Feed,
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
import { follow, type Gone, IDS_AT_ONCE, type LetGo, queue } from './follow.ts'
import { idsOfKind, isLast, type Listing, pageAt, readSheet, type Rejected, type Sheet } from './page.ts'

/* What a step of the cursor of a feed gives: of its own feed, and of events also what they ask to be read again. */
type Given<F extends Feed> = F extends 'events'
  ? { [K in 'events' | Followed]: { feed: K; items: ItemOf<K>[] } }['events' | Followed]
  : { feed: F; items: ItemOf<F>[] }

export type Step<F extends Feed = Feed> = Given<F> & {
  /** Elements amo gave in a shape nobody can read; the walk goes on past them. */
  rejected: Rejected[]
  /** What is no longer in the account. A card gone takes its tasks and notes with it. */
  gone: Gone[]
  /** What an event asked for and the walk has given up: ask these by `byIds`, or reconcile. */
  letGo: LetGo[]
  /** The items were asked for by name after an event: they are what amo holds now, whatever a copy has marked gone. */
  isFollowUp?: true
  /** What to store, in the same transaction as the items. */
  cursor: Cursor<F>
  /** The pass is over: a load is finished, the changes are caught up until the next one. */
  done: boolean
  /** amo has not answered this question, or has refused it. The cursor is one that can go on. */
  failure?: AmoError
}

/** A step before its feed is told to the compiler. */
export interface Outcome {
  feed: Feed
  items: ItemOf<Feed>[]
  rejected: Rejected[]
  gone: Gone[]
  letGo: LetGo[]
  isFollowUp?: true
  cursor: Cursor
  done: boolean
  failure?: AmoError
  /** The question has failed for good: this run asks this feed no more. */
  isGivenUp?: true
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
/* Pages in a row that may begin alike and bring nothing new before the list is taken for one that ignores `page`. */
const STALE = 3
/* Returns to an earlier place, each twice as far as the one before, before the list is taken for a broken one. */
const MOST_BACKS = 20
const MOST_CLUSTER_PAGES = 1000
const MOST_TO_A_PAGE = 250
/* A width amo has not answered is not tried again at every light window: each such question costs 20 to 30 seconds. */
const WINDOWS_BEFORE_WIDER = 16
/* A page that does not answer and cannot be asked for less time is halved, down to so many elements. */
const SMALLEST_HALVED = 25
/* Times a question with nothing left to halve may go unanswered before it is let go. */
const MOST_FAILS = 3
const CARDS_AT_ONCE = 50
/* Seconds two clocks may differ and be taken for one. */
const SKEW = 30
const FRESH_PLACE: Place = { offset: 0, seen: [], stale: 0, tries: 0 }

/* amo dates the event of a letter or a call by that letter or call and adds it later, and a few other types come late too:
   three letters of four are not there at the next five minute tick, one call of four. All the rest are late by seconds,
   which the overlap of a pass covers. So these types alone are read a day back, once an hour: in an account that lives by
   chats a day of messages is dozens of pages, too many for every tick. */
const LATE_TYPES = [
  'incoming_mail',
  'outgoing_mail',
  'incoming_call',
  'outgoing_call',
  'entity_direct_message',
  'lead_added',
  'incoming_chat_message',
  'outgoing_chat_message',
]
const LATE_REACH = DAY
const LATE_EVERY = 3600

/* A next page begins this much before the end of the last one: that many may leave the list between two questions, and
   more only costs a page read again. Two at least: one element whose id cannot be read at a seam must not stop it. */
const overlapOf = (size: number): number => Math.max(2, Math.ceil(size / 25))

const sizeOf = (size: number, halved = 0): number => Math.max(Math.min(size, SMALLEST_HALVED), size >> halved)

/* What is of the account and not of a feed: it ends a run, and no cursor is changed for it. */
const OF_ACCOUNT: ReadonlySet<AmoErrorKind> = new Set(['unauthorized', 'moved', 'blocked', 'not_paid', 'limited'])
const NO_DATE = 'no_date'
const isOfAll = (error: AmoError): boolean =>
  OF_ACCOUNT.has(error.kind) || error.faults.some(({ code }) => code === NO_DATE)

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
  /** Something has left the list before the page, and it is read again from further back. */
  isGap: boolean
  isEnd: boolean
}

/* Something has left the list before the page: it is read again from further back. Requests are read from the head, their
   list being short and joined by the very ids. */
function back<T>(listing: Listing<T>, place: Place, start: number, size: number, order: Order): Taken {
  const backs = place.backs ?? 0
  if (backs >= MOST_BACKS) fail(listing, 'same_page')
  const offset = order === 'tail' ? 0 : Math.max(0, start - size * 2 ** backs)
  const seen = order === 'tail' ? [] : place.seen
  return { place: { offset, seen, stale: 0, backs: backs + 1, tries: 0 }, isGap: true, isEnd: false }
}

/* The window at a new place of its list: what the place does not say is forgotten. */
const moved = (window: Window, place: Place): Window => ({ ...window, ...place, backs: place.backs, head: place.head })

/** Where the list stands after this page. Whatever would pass for progress and is none fails aloud. */
function take<T>(
  size: number,
  listing: Listing<T>,
  sheet: Sheet<T>,
  { start, limit }: { start: number; limit: number },
  place: Place,
  order: Order,
): Taken {
  /* Lists by id have numbers for ids: one that is none says nothing of where the page stands. */
  const ids = order === 'tail' ? sheet.ids : idsOfKind(sheet.ids, 'number')
  if (start > 0 && !joins(ids, place.seen, order)) return back(listing, place, start, size, order)
  if (order !== 'tail') {
    const numbers = ids.filter((id): id is number => typeof id === 'number')
    const sign = order === 'asc' ? 1 : -1
    if (numbers.some((id, index) => index > 0 && (id - (numbers[index - 1] ?? id)) * sign < 0)) {
      fail(listing, 'order_ignored')
    }
  }
  /* Of requests no page reaches further than another: their list has no order to go by. */
  const isFurther = order !== 'tail' && reaches(ids, place.seen, order)
  /* A page that is short, has no `next` and brings nothing new ends the list, unless it reaches past all that has been
     counted: then the list has grown ahead of the walk. */
  const isEnd = isLast(sheet, limit) || (!sheet.hasNext && !isFurther && start + sheet.count <= place.offset)
  /* A list that grows ahead brings pages of what has been read, each beginning elsewhere; one that ignores `page` begins
     the same way for ever. */
  const head = ids.find((id) => id !== undefined)
  const stale = isEnd || isFurther || head !== place.head ? 0 : place.stale + 1
  if (stale >= STALE) fail(listing, 'same_page')
  const seen = tail(ids, place.seen, order, overlapOf(size))
  const next: Place = { offset: start + sheet.count, seen, head, stale, tries: 0 }
  /* The returns are counted until the list is read further than it ever was, which requests never are. */
  if (place.backs && !isFurther) next.backs = place.backs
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

/* The tasks and notes of some cards: one of another card, and amo has not heard which were asked. */
function checkCards<T>(listing: Listing<T>, items: readonly T[], cards: readonly number[], type?: CardType): void {
  const wanted = new Set<unknown>(cards)
  const isStranger = (item: T) =>
    !wanted.has(Reflect.get(Object(item), 'entity_id')) ||
    (type !== undefined && Reflect.get(Object(item), 'entity_type') !== type)
  if (items.some((item) => isStranger(item))) fail(listing, 'filter_ignored')
}

/* What a cursor keeps of the machine's clock: seconds ahead of amo's, two that differ a little taken for one. */
const skewOf = (now: number, heard: number): number => (Math.abs(now - heard) > SKEW ? Math.round(now - heard) : 0)

const isDone = ({ left, todo }: Cursor): boolean => left === null && (todo === undefined || todo.isWaiting)

/* A window of the reading of the late types. */
const isLate = ({ late }: Cursor, { lane }: Window): boolean => late !== undefined && lane === 1
const typesOf = (cursor: Cursor, window: Window) => (isLate(cursor, window) ? cursor.late?.types : cursor.types)

function stepOf(cursor: Cursor, items: ItemOf<Feed>[] = [], rejected: Rejected[] = []): Outcome {
  return { feed: cursor.feed, items, rejected, gone: [], letGo: [], cursor, done: isDone(cursor) }
}

/* THE ONE PLACE a cursor is built for a question that has failed for good: what is read stays read, the window under way
   is begun anew with nothing counted against it, so that no stored counter can only lead to the same failure again. */
function givenUp(cursor: Cursor, error: AmoError): Outcome {
  const { incoming: _, ...kept } = cursor
  return { ...stepOf({ ...kept, window: null }), done: false, isGivenUp: true, failure: error }
}

/** The window is read: the next one, or the end of the pass. */
function close(cursor: Cursor, window: Window, items: ItemOf<Feed>[], rejected: Rejected[]): Outcome {
  const left = cursor.left ?? window
  const rest = cursor.newest ? { from: left.from, to: window.from - 1 } : { from: window.to + 1, to: left.to }
  const isOver = rest.from > rest.to
  /* A pass of changes is over: all up to its end has been read. */
  const read = isOver && cursor.mode === 'changes' && { since: left.to, ...(cursor.follow && { read: left.to }) }
  const { late, ...past } = cursor
  const kept = late && rest.from < late.until ? cursor : past
  return stepOf({ ...kept, window: null, left: isOver ? null : rest, ...read }, items, rejected)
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

/* The width of the next window, kept under the one amo has not answered for some windows yet. */
function resized(ctx: Context, cursor: Cursor, window: Window, count: number): Pick<Cursor, 'width' | 'ceiling'> {
  const width = adapted(ctx, cursor.width, window, count)
  const { ceiling } = cursor
  if (!ceiling || width <= ceiling.width) return { width, ceiling }
  if (ceiling.windows > 0) return { width: ceiling.width, ceiling: { ...ceiling, windows: ceiling.windows - 1 } }
  return { width: Math.min(width, ceiling.width * 2), ceiling: undefined }
}

/* A window that ends at `end` is begun anew half as wide, and so are those after it for a while. */
function split(cursor: Cursor, from: number, end: number, isDeaf = cursor.ceiling?.isDeaf): Outcome {
  const left = cursor.newest && cursor.left ? { from: cursor.left.from, to: end } : cursor.left
  const width = Math.floor((end - from + 1) / 2)
  const ceiling = { width, windows: WINDOWS_BEFORE_WIDER, ...(isDeaf && { isDeaf }) }
  return stepOf({ ...cursor, left, window: null, width, ceiling })
}

/* amo has not answered: ask less. A shorter range first; where there is none, a smaller page; where there is none either,
   the same twice more. `full`: elements to a page of this list before any halving, absent where a page cannot be cut.
   `canProbe`: before the range is halved, it is asked where its elements lie. */
function recover(
  cursor: Cursor,
  window: Window,
  error: unknown,
  { canSplit, canProbe, full }: { canSplit: boolean; canProbe?: boolean; full?: number },
): Outcome {
  if (!isAmoError(error, 'unavailable') || isLate(cursor, window)) throw error
  const again = (changed: Partial<Window>): Outcome => ({
    ...stepOf({ ...cursor, window: { ...window, ...changed } }),
    failure: error,
  })
  /* In the middle of a window one silence may be amo's alone: the same is asked once more before all is begun anew. */
  if (window.offset > 0 && window.tries === 0) return again({ tries: 1 })
  const end = window.at ?? window.to
  const span = end - window.from + 1
  if (canProbe && window.probe === undefined && !cursor.ceiling?.isDeaf && span > 1) {
    const due: Window = { ...FRESH_PLACE, from: window.from, to: window.to, probe: 'due' }
    return { ...stepOf({ ...cursor, window: due }), failure: error }
  }
  if (canSplit && span > 1)
    return { ...split(cursor, window.from, end, window.probe === 'due' || undefined), failure: error }
  const halved = window.halved ?? 0
  if (full !== undefined && sizeOf(full, halved + 1) < sizeOf(full, halved)) {
    /* A crowded second goes on from the same page number: smaller pages of that number begin earlier, none is missed. */
    return again({ halved: halved + 1, tries: 1 })
  }
  if (window.tries >= 2) throw error
  return again({ tries: window.tries + 1 })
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

/* By `id` amo sorts all that a window holds, and where a bulk change lies it does not answer; by `updated_at` it does. So
   the first page of a silent window is asked by that order, from the end the walk comes from: it tells where the elements
   lie and how close, and a window of the right width is laid there, read by `id` as all are. Nothing is skipped on the
   page's word: what lies beyond the first element it found is read as a window of its own, and whoever does not obey the
   order (tasks, newest first) is halved as before. */
async function probeStep(ctx: Context, cursor: Cursor, window: Window): Promise<Outcome> {
  const listing = listingOf(cursor, window, ctx.with)
  const { 'order[id]': _, ...query } = listing.query
  const byTime = { ...listing, query: { ...query, 'order[updated_at]': cursor.newest ? 'desc' : 'asc' } }
  let sheet: Sheet<ItemOf<Feed>>
  try {
    sheet = await readSheet(ctx.transport, byTime, ctx.size, 1)
  } catch (error) {
    return recover(cursor, window, error, { canSplit: true, full: ctx.size })
  }
  checkTimes(byTime, sheet.items, 'updated_at', window)
  checkTypes(byTime, sheet.items, cursor.types)
  const { items, rejected } = sheet
  const { from, to } = window
  const times = items
    .map((item): number => Reflect.get(item, 'updated_at'))
    .filter((time) => time >= from && time <= to)
  const sign = cursor.newest ? -1 : 1
  const isOrdered = times.every((time, index) => (time - (times[index - 1] ?? time)) * sign >= 0)
  if (times.length === 0 || !isOrdered) return { ...split(cursor, from, to, true), items, rejected }

  const [low, high] = [Math.min(...times), Math.max(...times)]
  const half = Math.floor((to - from + 1) / 2)
  const width = Math.min(half, Math.max(1, Math.floor(((high - low + 1) * ctx.windowItems) / sheet.count)))
  const range = cursor.newest
    ? { from: high < to ? high + 1 : Math.max(from, to - width + 1), to }
    : { from, to: low > from ? low - 1 : Math.min(to, from + width - 1) }
  const ceiling = { width: half, windows: WINDOWS_BEFORE_WIDER }
  const laid: Window = { ...FRESH_PLACE, ...range, probe: 'done' }
  return stepOf({ ...cursor, width, ceiling, window: laid }, items, rejected)
}

async function timedStep(ctx: Context, cursor: Cursor, window: Window): Promise<Outcome> {
  if (window.probe === 'due') return probeStep(ctx, cursor, window)
  const isSecondLook = window.lane === 1
  if (isSecondLook && cursor.incoming === undefined) {
    let incoming: [number, number][]
    try {
      incoming = await incomingStages(ctx)
    } catch (error) {
      return recover(cursor, window, error, { canSplit: false })
    }
    const next = { ...cursor, incoming }
    return incoming.length === 0 ? close(next, window, [], []) : stepOf(next)
  }
  const listing = listingOf(cursor, window, ctx.with)
  const size = sizeOf(ctx.size, window.halved)
  const at = pageAt(window.offset, size, overlapOf(size))
  let sheet: Sheet<ItemOf<Feed>>
  try {
    sheet = await readSheet(ctx.transport, listing, at.limit, at.page)
  } catch (error) {
    return recover(cursor, window, error, { canSplit: true, canProbe: !isSecondLook, full: ctx.size })
  }
  const { place, isEnd } = take(size, listing, sheet, at, window, 'asc')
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
  if (!isEnd) return stepOf({ ...cursor, window: moved(window, place) }, items, rejected)
  if (isSecondLook) return close(cursor, window, items, rejected)

  /* A window laid by the probe tells nothing of how wide the next should be: its width is known already. */
  const sized = window.probe ? {} : resized(ctx, cursor, window, place.offset)
  /* The requests amo has not taken yet are left out of the list of deals: they are asked for by their stages. */
  if (cursor.feed !== 'leads' || cursor.incoming?.length === 0) {
    return close({ ...cursor, ...sized }, window, items, rejected)
  }
  const second: Window = { ...FRESH_PLACE, from: window.from, to: window.to, lane: 1 }
  return stepOf({ ...cursor, ...sized, window: second }, items, rejected)
}

/* Smaller pages of the same list: amo breaks a tie of one second differently for them. */
const otherSize = (size: number): number => Math.max(1, Math.floor((size * 4) / 5))

async function wholeStep(ctx: Context, cursor: Cursor, window: Window): Promise<Outcome> {
  const listing = listingOf(cursor, window, ctx.with)
  /* Incoming requests are ordered by their time alone: a list of several pages is read twice, in pages of two sizes. */
  const isSecondLook = window.lane === 1
  const full = isSecondLook ? otherSize(ctx.size) : ctx.size
  const size = sizeOf(full, window.halved)
  const at = pageAt(window.offset, size, overlapOf(size))
  let sheet: Sheet<ItemOf<Feed>>
  try {
    sheet = await readSheet(ctx.transport, listing, at.limit, at.page)
  } catch (error) {
    return recover(cursor, window, error, { canSplit: false, full })
  }
  /* amo lists these newest first, whatever order is asked: buyers and elements by id, requests by the time they came. */
  const order = cursor.feed === 'unsorted' ? 'tail' : 'desc'
  const { place, isEnd } = take(size, listing, sheet, at, window, order)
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
  const size = sizeOf(ctx.size, window.halved)

  if (customer === undefined) {
    const operation = 'GET /api/v4/customers'
    const listing = { operation, key: 'customers', shape: buyerShape, query: {} }
    const at = pageAt(buyers.list.offset, size, overlapOf(size))
    let sheet: Sheet<z.infer<typeof buyerShape>>
    try {
      sheet = await readSheet(ctx.transport, listing, at.limit, at.page)
    } catch (error) {
      return recover(cursor, window, error, { canSplit: false, full: ctx.size })
    }
    const { place, isGap, isEnd } = take(size, listing, sheet, at, buyers.list, 'desc')
    const last = buyers.list.seen.at(-1)
    const queued = isGap ? [] : sheet.items.flatMap(({ id }) => (last === undefined || id < Number(last) ? [id] : []))
    if (isEnd && queued.length === 0) return close(cursor, window, [], [])
    return stepOf({ ...cursor, window: { ...window, tries: 0, buyers: { queue: queued, list: place, isEnd } } })
  }

  const listing = buyersNotesListing(cursor, customer, window, ctx.with)
  const at = pageAt(window.offset, size, overlapOf(size))
  const next = (items: ItemOf<Feed>[] = [], rejected: Rejected[] = [], place?: Place): Outcome => {
    const queued = place ? buyers.queue : buyers.queue.slice(1)
    if (queued.length === 0 && buyers.isEnd) return close(cursor, window, items, rejected)
    const rest = { ...moved(window, place ?? FRESH_PLACE), buyers: { ...buyers, queue: queued } }
    return stepOf({ ...cursor, window: rest }, items, rejected)
  }
  let sheet: Sheet<ItemOf<Feed>>
  try {
    sheet = await readSheet(ctx.transport, listing, at.limit, at.page)
  } catch (error) {
    return recover(cursor, window, error, { canSplit: false, full: ctx.size })
  }
  const { place, isEnd } = take(size, listing, sheet, at, window, 'asc')
  checkTimes(listing, sheet.items, 'updated_at', window)
  checkTypes(listing, sheet.items, cursor.types)
  return next(sheet.items, sheet.rejected, isEnd ? undefined : place)
}

/* A second that does not fit a page is read twice, in pages of two sizes: inside a second amo has no order, its pages
   overlap and may leave one out, the same way for the same page size. The fewer to a page the more it leaves out, so the
   second reading takes the most amo gives. The range ends a second later, a range that ends on the second holds only a
   part of it; and that part is asked for once more by itself, when the second is above a page: of a second of a thousand
   events the wider ranges have all left out one that this one gives. */
async function clusterStep(
  ctx: Context,
  cursor: Cursor,
  window: Window,
  { at, isSecond, page, isAlone }: NonNullable<Window['cluster']>,
): Promise<Outcome> {
  const listing = eventsListing(cursor, { from: at, to: isAlone ? at : at + 1 }, typesOf(cursor, window), ctx.with)
  const other = ctx.size === MOST_TO_A_PAGE ? otherSize(ctx.size) : MOST_TO_A_PAGE
  const full = isAlone ? MOST_TO_A_PAGE : isSecond ? other : ctx.size
  const limit = sizeOf(full, window.halved)
  let sheet: Sheet<ItemOf<Feed>>
  try {
    sheet = await readSheet(ctx.transport, listing, limit, page)
  } catch (error) {
    return recover(cursor, window, error, { canSplit: false, full })
  }
  /* Pages of one second may repeat some of each other; the very same page again and again is `page` ignored. */
  const ids = sheet.ids.filter((id) => id !== undefined)
  const isSame = page > 1 && ids.length === window.seen.length && ids.every((id, place) => id === window.seen[place])
  const stale = isSame ? window.stale + 1 : 0
  if (stale >= STALE || page >= MOST_CLUSTER_PAGES) fail(listing, 'same_page')
  const read = { ...window, offset: window.offset + sheet.count, tries: 0, stale }
  const { items, rejected } = sheet
  const ask = (cluster: NonNullable<Window['cluster']>, seen: Window['seen']) =>
    stepOf({ ...cursor, window: { ...read, seen, stale: cluster.page === 1 ? 0 : stale, cluster } }, items, rejected)
  if (!isLast(sheet, limit)) return ask({ at, isSecond, page: page + 1, ...(isAlone && { isAlone }) }, ids)
  if (!isAlone && !isSecond) return ask({ at, isSecond: true, page: 1 }, [])
  if (!isAlone && page > 1) return ask({ at, isSecond, page: 1, isAlone: true }, [])
  const { cluster: _, ...rest } = read
  if (at - 1 >= window.from) {
    return stepOf({ ...cursor, window: { ...rest, seen: [], stale: 0, at: at - 1 } }, items, rejected)
  }
  return close({ ...cursor, ...resized(ctx, cursor, window, read.offset) }, window, items, rejected)
}

/* Events have no order but the newest first, and within a second none at all: the first page of what is left is read,
   and what is left shrinks to the second of its oldest. */
async function eventsStep(ctx: Context, cursor: Cursor, window: Window): Promise<Outcome> {
  if (window.cluster) return clusterStep(ctx, cursor, window, window.cluster)
  const at = window.at ?? window.to
  const listing = eventsListing(cursor, { from: window.from - 1, to: at + 1 }, typesOf(cursor, window), ctx.with)
  const size = sizeOf(ctx.size, window.halved)
  let sheet: Sheet<ItemOf<Feed>>
  try {
    sheet = await readSheet(ctx.transport, listing, size, 1)
  } catch (error) {
    return recover(cursor, window, error, { canSplit: true, full: ctx.size })
  }
  checkTimes(listing, sheet.items, 'created_at', { from: window.from, to: at })
  const times = sheet.items.map((item): number => Reflect.get(item, 'created_at'))
  if (times.some((time, index) => index > 0 && time > (times[index - 1] ?? time))) fail(listing, 'order_ignored')

  const count = window.offset + sheet.count
  const { rejected } = sheet
  /* The second before the window is asked too and may come only in part: it belongs to the window before. */
  const items = sheet.items.filter((_, index) => (times[index] ?? 0) >= window.from)
  const end = () => close({ ...cursor, ...resized(ctx, cursor, window, count) }, window, items, rejected)
  if (isLast(sheet, size)) return end()
  const oldest = times.at(-1) ?? fail(listing, 'unreadable')
  if (oldest < at) {
    if (oldest < window.from) return end()
    return stepOf({ ...cursor, window: { ...window, offset: count, tries: 0, at: oldest } }, items, rejected)
  }
  const read = { ...window, offset: count, tries: 0, seen: [], cluster: { at, isSecond: false, page: 1 } }
  return stepOf({ ...cursor, window: read }, items, rejected)
}

/* What these events ask is written into the cursor that moves past them; `since`: the oldest second of theirs. */
function followed(step: Outcome, since: number): Outcome {
  const { follow: feeds, todo: before } = step.cursor
  if (!feeds || step.items.length === 0) return step
  /* The items of the feed of events are events. */
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above
  const { todo, gone } = follow(step.items as unknown as Event[], new Set(feeds), before, since)
  const cursor: Cursor = { ...step.cursor, todo }
  return { ...step, gone, cursor, done: isDone(cursor) }
}

const withAsks = (cursor: Cursor, todo: Todo, asks: Ask[]): Cursor => ({
  ...cursor,
  todo: asks.length > 0 ? { ...todo, asks } : undefined,
})

/* What may be asked next: full questions as soon as there are any, the rest when the events of the pass are read, so that
   a whole restore is read after every deletion before it. After a silence the next events come first. */
function nextAsk({ left, todo }: Cursor): Ask | undefined {
  if (!todo || todo.isWaiting) return undefined
  return left === null
    ? todo.asks[0]
    : todo.asks.find((one) => !one.card && !one.isSlow && one.ids.length >= IDS_AT_ONCE)
}

/* Cards and tasks the events have named, asked for by their ids: those that do not come are asked once more. */
async function namedStep(ctx: Context, cursor: Cursor, todo: Todo, ask: Ask, heard: () => number): Promise<Outcome> {
  const { feed, ids: chunk } = ask
  const listing = idsListing(feed, chunk, ctx.with)
  const sheet = await readSheet(ctx.transport, listing, IDS_AT_ONCE, 1)
  const given = idsOfKind(sheet.ids, 'number')
  const asked = new Set<unknown>(chunk)
  if (given.some((id) => id !== undefined && !asked.has(id))) fail(listing, 'filter_ignored')
  const came = new Set<unknown>(given)
  const absent = chunk.filter((id) => !came.has(id))
  const asks = todo.asks.filter((one) => one !== ask)
  if (absent.length > 0 && !ask.isAgain) queue(asks, { feed, ids: absent, isAgain: true })
  /* One without a readable id may be any of those that did not come: nobody of such a page is told gone. */
  const isOver = ask.isAgain === true && absent.length > 0
  const isNameless = came.has(undefined)
  const at = heard()
  const gone = isOver && !isNameless ? absent.map((id): Gone => ({ feed, id, at })) : []
  const letGo: LetGo[] = isOver && isNameless ? [{ feed, ids: absent }] : []
  const next = withAsks(cursor, todo, asks)
  return { ...stepOf(next, sheet.items, sheet.rejected), feed, gone, letGo, isFollowUp: true }
}

/* The tasks or the notes of cards that have come back or have taken others in, page by page. */
async function ofStep(ctx: Context, cursor: Cursor, todo: Todo, ask: Ask, card: CardType): Promise<Outcome> {
  const { feed } = ask
  /* Notes of buyers are listed buyer by buyer. */
  const atOnce = feed === 'notes:customers' ? 1 : CARDS_AT_ONCE
  const cards = ask.ids.slice(0, atOnce)
  const types = feed === 'tasks' ? undefined : cursor.noteTypes
  const listing = ofListing(feed, card, cards, types, ctx.with)
  const place = ask.place ?? FRESH_PLACE
  const size = sizeOf(ctx.size, ask.halved)
  const at = pageAt(place.offset, size, overlapOf(size))
  const sheet = await readSheet(ctx.transport, listing, at.limit, at.page)
  const taken = take(size, listing, sheet, at, place, 'asc')
  checkCards(listing, sheet.items, cards, feed === 'tasks' ? card : undefined)
  checkTypes(listing, sheet.items, types)
  const rest = taken.isEnd ? ask.ids.slice(atOnce) : ask.ids
  const { fails: _, place: __, ...kept } = ask
  const asks = todo.asks.flatMap((one): Ask[] => {
    if (one !== ask) return [one]
    return rest.length > 0 ? [{ ...kept, ids: rest, ...(!taken.isEnd && { place: taken.place }) }] : []
  })
  return { ...stepOf(withAsks(cursor, todo, asks), sheet.items, sheet.rejected), feed, isFollowUp: true }
}

/* A question cut smaller: half the ids, or, with one card left, half the page. */
function halves(ctx: Context, ask: Ask): Ask[] | undefined {
  if (ask.ids.length > 1) {
    const { place: _, fails: __, ...rest } = ask
    const middle = Math.ceil(ask.ids.length / 2)
    return [ask.ids.slice(0, middle), ask.ids.slice(middle)].map((ids): Ask => ({ ...rest, ids, isSlow: true }))
  }
  const halved = ask.halved ?? 0
  if (!ask.card || sizeOf(ctx.size, halved + 1) >= sizeOf(ctx.size, halved)) return undefined
  return [{ ...ask, isSlow: true, halved: halved + 1, fails: undefined }]
}

/* A question after an event has failed. What the account or the key has not is let go at once. Anything else is asked
   again in smaller parts, after the next events, and let go once nothing smaller is left and it has failed thrice. */
function stalled(ctx: Context, cursor: Cursor, todo: Todo, ask: Ask, error: unknown): Outcome {
  if (!isAmoError(error) || isOfAll(error)) throw error
  const asks = todo.asks.filter((one) => one !== ask)
  const isRefused = isAmoError(error, 'switched_off', 'forbidden', 'not_found')
  const smaller = isRefused ? undefined : halves(ctx, ask)
  const fails = (ask.fails ?? 0) + 1
  let letGo: LetGo[] = []
  if (smaller) asks.push(...smaller)
  else if (!isRefused && fails < MOST_FAILS) asks.push({ ...ask, isSlow: true, fails })
  else letGo = [{ feed: ask.feed, ids: ask.ids, ...(ask.card && { card: ask.card }) }]
  const next = withAsks(cursor, { ...todo, isWaiting: todo.isWaiting || !isRefused }, asks)
  return { ...stepOf(next), letGo, failure: error }
}

async function followStep(ctx: Context, cursor: Cursor, todo: Todo, ask: Ask, heard: () => number): Promise<Outcome> {
  try {
    return ask.card ? await ofStep(ctx, cursor, todo, ask, ask.card) : await namedStep(ctx, cursor, todo, ask, heard)
  } catch (error) {
    return stalled(ctx, cursor, todo, ask, error)
  }
}

function openWindow(cursor: Cursor, { from, to }: { from: number; to: number }): Window {
  const family = familyOf(cursor.feed)
  if (family === 'whole' || family === 'buyers') return { ...FRESH_PLACE, from, to }
  const { late } = cursor
  if (late && from < late.until) {
    return { ...FRESH_PLACE, from, to: Math.min(late.until - 1, from + late.width - 1), lane: 1 }
  }
  return cursor.newest
    ? { ...FRESH_PLACE, from: Math.max(from, to - cursor.width + 1), to }
    : { ...FRESH_PLACE, from, to: Math.min(to, from + cursor.width - 1) }
}

/* A pass of events that is due for it begins a day before the end of the last one, and asks all before its own beginning
   for the late types alone. */
function lateFirst(cursor: Cursor, { from, to }: { from: number; to: number }): Cursor {
  const types = LATE_TYPES.filter((type) => cursor.types?.includes(type) ?? true)
  const isDue = cursor.lateAt === undefined || Math.abs(to - cursor.lateAt) >= LATE_EVERY
  if (types.length === 0 || !isDue) return cursor
  const start = Math.max(2, (cursor.read ?? cursor.since) - LATE_REACH)
  if (start >= from) return { ...cursor, lateAt: to }
  const late = { until: from, width: LATE_REACH, types, fails: 0 }
  return { ...cursor, lateAt: to, late, left: { from: start, to } }
}

/* The late reading may fail in any way without stopping the feed: a type the account does not know is left out of it, a
   silence is asked narrower, and what still does not answer is let go until the next time. */
function lateStalled(cursor: Cursor, window: Window, error: unknown): Outcome {
  const { late, left } = cursor
  if (!late || !left || !isLate(cursor, window) || !isAmoError(error) || isOfAll(error)) throw error
  const named = error.faults.find(({ path }) => path === 'filter.type')?.name
  if (named !== undefined && late.types.includes(named) && late.types.length > 1) {
    return stepOf({ ...cursor, window: null, late: { ...late, types: late.types.filter((type) => type !== named) } })
  }
  if (error.kind === 'unavailable' && late.fails + 1 < MOST_FAILS) {
    const width = Math.max(1, Math.floor(((window.at ?? window.to) - window.from + 1) / 2))
    return { ...stepOf({ ...cursor, window: null, late: { ...late, width, fails: late.fails + 1 } }), failure: error }
  }
  const { late: _, ...rest } = cursor
  return { ...stepOf({ ...rest, window: null, left: { from: late.until, to: left.to } }), failure: error }
}

/* A pass of changes is bounded by amo's clock, not by this machine's: one that runs ahead would call unread seconds read.
   `before` is the cursor that asked, its pass open; `heard` amo's clock at the answer. */
function onAmoClock(now: number, before: Cursor, step: Outcome, heard: number): Outcome {
  const { left: asked, clock: known, skew: last } = before
  if (!asked) return step
  const skew = Math.round(now - heard)
  /* A first pass reads a day more. A clock ahead by about that or more would step over it: the pass begins anew, that
     much earlier. */
  if (known === undefined && last === undefined && skew > DAY / 2) {
    const left = { from: Math.max(2, asked.from - skew), to: heard }
    const { since, width } = before
    return { ...step, cursor: { ...step.cursor, since, width, left, window: null, skew, clock: heard }, done: false }
  }
  const clock = known ?? heard
  const { left, since, read } = step.cursor
  if (left === null) {
    /* A machine whose clock has gone back since the last pass ends this one far short of amo's present, and the first
       word of amo tells it: the pass goes on to there. A list read whole has no end to be short of. */
    if (known === undefined && heard > asked.to + SKEW && familyOf(before.feed) !== 'whole') {
      const rest = { from: asked.to + 1, to: heard }
      return { ...step, cursor: { ...step.cursor, left: rest, window: null, skew, clock: heard }, done: false }
    }
    const { clock: _, ...cursor } = step.cursor
    const { lateAt } = cursor
    const past = {
      since: Math.min(since, clock),
      ...(read !== undefined && { read: Math.min(read, clock) }),
      ...(lateAt !== undefined && { lateAt: Math.min(lateAt, clock) }),
    }
    return { ...step, cursor: { ...cursor, ...past, skew: skewOf(now, heard) } }
  }
  /* A machine behind: the pass is stretched to amo's present. */
  const to = known === undefined ? Math.max(left.to, heard) : left.to
  return { ...step, cursor: { ...step.cursor, left: { from: left.from, to }, skew, clock } }
}

/* `since` is where a cursor may be begun anew from: never past the events whose questions still wait. */
function pinned(cursor: Cursor): Cursor {
  if (!cursor.follow) return cursor
  const read = cursor.read ?? cursor.since
  return { ...cursor, since: cursor.todo ? Math.min(cursor.todo.since, read) : read }
}

async function moveOn(ctx: Context, given: Cursor, heard: () => number): Promise<Outcome> {
  const ask = nextAsk(given)
  if (ask && given.todo) {
    const step = await followStep(ctx, given, given.todo, ask, heard)
    /* A follow-up hears amo's clock too: what was heard before the machine's was set anew does not outlive it. */
    if (Number.isNaN(heard())) return step
    return { ...step, cursor: { ...step.cursor, skew: skewOf(ctx.now(), heard()) } }
  }

  let cursor = given
  let { left } = cursor
  if (left === null) {
    if (cursor.mode === 'load') return stepOf(cursor)
    /* The next pass of changes: from a little before the last one to now, and not a moment further. The first pass of a
       cursor reads a day more: its `since` may be by a clock that ran ahead. */
    const margin = cursor.overlap + (cursor.skew === undefined ? DAY : 0)
    const from = Math.max(2, (cursor.read ?? cursor.since) - margin)
    const { incoming: _, todo, ...kept } = cursor
    left = { from, to: Math.max(from, ctx.now() - (cursor.skew ?? 0)) }
    cursor = { ...kept, left, window: null, ...(todo && { todo: { ...todo, isWaiting: false } }) }
    if (familyOf(cursor.feed) === 'events') {
      cursor = lateFirst(cursor, left)
      left = cursor.left ?? left
    }
  }
  const window = cursor.window ?? openWindow(cursor, left)
  cursor = { ...cursor, window }
  const family = familyOf(cursor.feed)
  let step: Outcome
  if (family === 'events') {
    /* What the events ask is asked again from where the pass reads all types. */
    const since = cursor.late?.until ?? left.from
    try {
      step = followed(await eventsStep(ctx, cursor, window), since)
    } catch (error) {
      step = lateStalled(cursor, window, error)
    }
  } else if (family === 'whole') step = await wholeStep(ctx, cursor, window)
  else step = await (family === 'buyers' ? buyersStep : timedStep)(ctx, cursor, window)
  /* A question that got no answer has told no time. */
  return cursor.mode === 'changes' && !Number.isNaN(heard()) ? onAmoClock(ctx.now(), cursor, step, heard()) : step
}

/** Asks amo at most once and tells where the walk then stands. What fails of a feed is told in the step, not thrown. */
export async function advance(ctx: Context, given: Cursor): Promise<Outcome> {
  const cursor = readCursor(given)
  /* amo's clock at the answer, seconds. */
  let date = Number.NaN
  const listening: Context = {
    ...ctx,
    transport: {
      ...ctx.transport,
      send: async (operation, parts) => {
        const answer = await ctx.transport.send(operation, parts)
        date = Math.floor(Date.parse(answer.date ?? '') / 1000)
        if (cursor.mode === 'changes' && Number.isNaN(date)) {
          const reason = 'no `Date` header: the `fetch` given to createAmo has to pass the headers of amo on'
          throw new AmoError('invalid', { operation, reason, faults: [{ path: 'date', code: NO_DATE }] })
        }
        return answer
      },
    },
  }
  let step: Outcome
  try {
    step = await moveOn(listening, cursor, () => date)
  } catch (error) {
    if (!isAmoError(error) || isOfAll(error)) throw error
    step = givenUp(cursor, error)
  }
  return { ...step, cursor: pinned(step.cursor) }
}
