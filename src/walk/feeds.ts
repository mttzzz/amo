// What each feed is: its list, its shape, how it is read.

import type { z } from '#zod'

import { elementShape, type CatalogElement } from '../catalogs.ts'
import { customerShape, type Customer } from '../customers.ts'
import { eventShape, type Event, type EventWith } from '../events.ts'
import { rangeQuery } from '../pages.ts'
import { companyShape, type Company, contactShape, type Contact, leadShape, type Lead } from '../shapes/cards.ts'
import { incomingShape, type Incoming } from '../shapes/incoming.ts'
import { noteShape, type Note } from '../shapes/note.ts'
import { taskShape, type Task } from '../shapes/task.ts'
import type { Scalar } from '../transport.ts'
import type { CardType, Cursor, Feed, Window } from './cursor.ts'
import type { Listing } from './page.ts'

export interface ItemByKind {
  leads: Lead
  contacts: Contact
  companies: Company
  customers: Customer
  tasks: Task
  events: Event
  unsorted: Incoming
  notes: Note
  elements: CatalogElement
}
type Kind = keyof ItemByKind
export type KindOf<F extends Feed> = F extends `notes:${string}`
  ? 'notes'
  : F extends `elements:${number}`
    ? 'elements'
    : F
export type ItemOf<F extends Feed> = ItemByKind[KindOf<F> & Kind]

/** What amo leaves out of an element unless it is asked for. */
export interface WalkWith {
  leads?: readonly (
    | 'contacts'
    | 'catalog_elements'
    | 'loss_reason'
    | 'source'
    | 'source_id'
    | 'is_price_modified_by_robot'
  )[]
  contacts?: readonly ('leads' | 'catalog_elements' | 'customers')[]
  companies?: readonly ('contacts' | 'leads' | 'catalog_elements' | 'customers')[]
  customers?: readonly ('contacts' | 'companies' | 'catalog_elements')[]
  events?: NonNullable<EventWith['with']>
  notes?: readonly 'is_pinned'[]
}

const SHAPES: { [K in Kind]: z.ZodType<ItemByKind[K]> } = {
  leads: leadShape,
  contacts: contactShape,
  companies: companyShape,
  customers: customerShape,
  tasks: taskShape,
  events: eventShape,
  unsorted: incomingShape,
  notes: noteShape,
  elements: elementShape,
}

/* The kind of a feed is the word before its colon. */
export const kindOf = <F extends Feed>(feed: F): KindOf<F> & Kind =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- TypeScript does not tell the type of a split string
  feed.split(':')[0] as KindOf<F> & Kind

/* The table is by the word before the colon, as `ItemOf` is, and TypeScript cannot say so of a generic feed. */
export const shapeOf = <F extends Feed>(feed: F): z.ZodType<ItemOf<F>> =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above
  SHAPES[kindOf(feed)] as unknown as z.ZodType<ItemOf<F>>

/** How a feed is read: by windows of time and ids, by windows of events, a whole list, or buyer by buyer. */
export type Family = 'timed' | 'events' | 'whole' | 'buyers'

export function familyOf(feed: Feed): Family {
  if (feed === 'events') return 'events'
  if (feed === 'notes:customers') return 'buyers'
  return feed === 'customers' || feed === 'unsorted' || feed.startsWith('elements:') ? 'whole' : 'timed'
}

/* The dense ones are begun narrow: a month of events of a busy account never answers. */
const DAY = 86_400
export function firstWidth(feed: Feed): number {
  if (feed === 'events') return DAY
  return (feed.startsWith('notes:') ? 7 : 30) * DAY
}

const withQuery = (keys: readonly string[] | undefined) => (keys?.length ? keys.join(',') : undefined)

/** What amo is asked to add to the elements of a feed. */
function withOf(feed: Feed, options: WalkWith): string | undefined {
  if (feed === 'tasks' || feed === 'unsorted' || feed.startsWith('elements:')) return undefined
  if (feed.startsWith('notes:')) return withQuery(options.notes)
  if (feed === 'events') return withQuery(options.events)
  if (feed === 'leads') return withQuery(options.leads)
  if (feed === 'customers') return withQuery(options.customers)
  return withQuery(feed === 'contacts' ? options.contacts : options.companies)
}

/** The list of a feed: its address and name, without a filter. */
function addressOf(feed: Feed): { operation: string; key: string; path?: Listing<unknown>['path'] } {
  if (feed === 'unsorted') return { operation: 'GET /api/v4/leads/unsorted', key: 'unsorted' }
  if (feed.startsWith('elements:')) {
    const path = { list_id: Number(feed.slice('elements:'.length)) }
    return { operation: 'GET /api/v4/catalogs/{list_id}/elements', key: 'elements', path }
  }
  if (feed.startsWith('notes:')) {
    const path = { entity_type: feed.slice('notes:'.length) }
    return { operation: 'GET /api/v4/{entity_type}/notes', key: 'notes', path }
  }
  return { operation: `GET /api/v4/${feed}`, key: feed }
}

/** The elements of a feed by their ids; an incoming request by its `uid`, the ids of events in one string. */
export function idsListing<F extends Feed>(
  feed: F,
  ids: readonly (number | string)[],
  options: WalkWith,
): Listing<ItemOf<F>> {
  const byName =
    feed === 'unsorted'
      ? { 'filter[uid][]': ids }
      : feed === 'events'
        ? { 'filter[id]': ids.join(',') }
        : { 'filter[id][]': ids }
  return { ...addressOf(feed), shape: shapeOf(feed), query: { ...byName, with: withOf(feed, options) } }
}

/** The list of a feed as the window of a timed feed or of a whole one asks it. */
export function listingOf<F extends Feed>(cursor: Cursor<F>, window: Window, options: WalkWith): Listing<ItemOf<F>> {
  const feed: Feed = cursor.feed
  const address = { ...addressOf(feed), shape: shapeOf(cursor.feed) }
  const added = withOf(feed, options)
  /* amo ignores every order of these: the newest come first. */
  if (feed === 'unsorted') return { ...address, query: { 'order[created_at]': 'desc' } }
  if (feed === 'customers' || feed.startsWith('elements:')) return { ...address, query: { with: added } }

  const query: Record<string, Scalar | readonly Scalar[] | undefined> = {
    ...rangeQuery(address.operation, 'updated_at', { from: window.from, to: window.to }),
    'order[id]': 'asc',
    with: added,
  }
  if (feed.startsWith('notes:')) query['filter[note_type][]'] = cursor.types
  /* A list of deals leaves out those among the incoming requests, unless their stages are named. */
  if (window.lane === 1) {
    for (const [index, [pipeline_id, status_id]] of (cursor.incoming ?? []).entries()) {
      query[`filter[statuses][${index}][pipeline_id]`] = pipeline_id
      query[`filter[statuses][${index}][status_id]`] = status_id
    }
  }
  return { ...address, query }
}

/** The events of a range of `types`, all of them without. */
export function eventsListing<F extends Feed>(
  cursor: Cursor<F>,
  { from, to }: { from: number; to: number },
  types: readonly string[] | undefined,
  options: WalkWith,
): Listing<ItemOf<F>> {
  const operation = 'GET /api/v4/events'
  return {
    operation,
    key: 'events',
    shape: shapeOf(cursor.feed),
    query: {
      'filter[created_at][from]': from,
      'filter[created_at][to]': to,
      'filter[type]': types?.join(','),
      'filter[entity][]': cursor.entity,
      with: withQuery(options.events),
    },
  }
}

/** The tasks or the notes (of `types`) of these cards, by id; notes of buyers, of one buyer. */
export function ofListing(
  feed: Feed,
  card: CardType,
  cards: readonly number[],
  types: readonly string[] | undefined,
  options: WalkWith,
): Listing<ItemOf<Feed>> {
  if (feed === 'tasks') {
    const query = { 'filter[entity_type]': card, 'filter[entity_id][]': cards, 'order[id]': 'asc' }
    return { ...addressOf(feed), shape: shapeOf(feed), query }
  }
  const query = { 'order[id]': 'asc', 'filter[note_type][]': types, with: withOf(feed, options) }
  const shape = shapeOf(feed)
  if (card === 'customers') {
    const operation = 'GET /api/v4/customers/{id}/notes'
    return { operation, key: 'notes', shape, path: { id: cards[0]! }, query }
  }
  return { ...addressOf(feed), shape, query: { ...query, 'filter[entity_id][]': cards } }
}

export function buyersNotesListing<F extends Feed>(
  cursor: Cursor<F>,
  customer: number,
  window: Window,
  options: WalkWith,
): Listing<ItemOf<F>> {
  const operation = 'GET /api/v4/customers/{id}/notes'
  const query = {
    ...rangeQuery(operation, 'updated_at', { from: window.from, to: window.to }),
    'order[id]': 'asc',
    'filter[note_type][]': cursor.types,
    with: withOf(cursor.feed, options),
  }
  return { operation, key: 'notes', shape: shapeOf(cursor.feed), path: { id: customer }, query }
}
