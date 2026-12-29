// What no list tells and the events do: who is gone, whose ties have changed, what to read again. The questions this
// asks wait in the cursor as a queue: one that is not answered is cut in halves and goes to its end.

import type { Event } from '../events.ts'
import type { Ask, CardType, Feed, Followed, Todo } from './cursor.ts'

/** Gone from the account: a copy whose `updated_at` is later than `at` has been written since. */
export interface Gone {
  feed: Feed
  id: number
  /** Seconds, by amo's clock. */
  at: number
}

/**
 * What an event asked for and the walk could not get: ask these by `byIds`, or reconcile. With `card`, `ids` are cards
 * whose tasks or notes (as `feed` says) were not read; without, the cards or tasks themselves.
 */
export interface LetGo {
  feed: Followed
  ids: number[]
  card?: CardType
}

/** Ids asked by name in one request. */
export const IDS_AT_ONCE = 250

/** The event types a walk acts on, for `types` of the events feed where no other events are wanted. */
export const FOLLOW_UP_TYPES: readonly string[] = [
  'lead_deleted',
  'contact_deleted',
  'company_deleted',
  'customer_deleted',
  'lead_restored',
  'contact_restored',
  'company_restored',
  'task_deleted',
  'common_note_deleted',
  'entity_responsible_changed',
  'entity_merged',
  'entity_linked',
  'entity_unlinked',
  'lead_linked',
  'lead_unlinked',
  'contact_linked',
  'contact_unlinked',
  'company_linked',
  'company_unlinked',
  'customer_linked',
  'customer_unlinked',
]

const CARD: Record<string, CardType> = {
  lead: 'leads',
  contact: 'contacts',
  company: 'companies',
  customer: 'customers',
}
const cardOf = (singular: unknown): CardType | undefined =>
  typeof singular === 'string' && Object.hasOwn(CARD, singular) ? CARD[singular] : undefined

/** A cursor that was given out is never changed under its holder. */
export const copyOf = ({ since, isWaiting, asks }: Todo): Todo => ({
  since,
  isWaiting,
  asks: asks.map((one) => ({ ...one, ids: [...one.ids] })),
})

/** Where a new question goes: behind those that wait their turn, before those amo has not answered. */
export function queue(asks: Ask[], ask: Ask): void {
  const slow = asks.findIndex((one) => one.isSlow)
  asks.splice(slow === -1 ? asks.length : slow, 0, ask)
}

/* One id to one question: it joins one that has room and has not been asked yet, unless one already holds it. A list
   being read page by page takes no more: what comes now is read in a list of its own. */
function add(asks: Ask[], feed: Followed, id: number, card?: CardType): void {
  const alike = asks.filter((one) => one.feed === feed && one.card === card && !one.place)
  if (alike.some((one) => one.ids.includes(id))) return
  const open = alike.find((one) => !one.isAgain && !one.isSlow && one.ids.length < IDS_AT_ONCE)
  if (open) open.ids.push(id)
  else queue(asks, { feed, ids: [id], ...(card && { card }) })
}

/**
 * What these events ask of copies of the feeds in `follow`, added to what already waits; `since` is the oldest second of
 * the pass they come from. Whether a card or a task is there or gone is asked of amo, so the order of events does not
 * matter; a deleted note never comes back by itself, so the event's word is taken for it.
 */
export function follow(
  events: readonly Event[],
  feeds: ReadonlySet<Followed>,
  before: Todo | undefined,
  since: number,
): { todo: Todo | undefined; gone: Gone[] } {
  const todo: Todo = before ? copyOf(before) : { since, isWaiting: false, asks: [] }
  const gone: Gone[] = []
  const ask = (feed: Followed | undefined, id: number) => {
    if (feed && feeds.has(feed)) add(todo.asks, feed, id)
  }

  for (const event of events) {
    const { type, entity_type, entity_id: id, created_at: at } = event
    const card = cardOf(entity_type)
    if (/_(?:un)?linked$/u.test(type)) {
      /* The other end of the tie too: a product of a list is told on its own side only. */
      ask(card, id)
      for (const { link } of [...event.value_before, ...event.value_after]) {
        if (link) ask(cardOf(link.entity.type), link.entity.id)
      }
    } else if (entity_type === 'task') {
      /* A change of many tasks at once can leave their `updated_at` as it was. */
      if (type === 'task_deleted' || type === 'entity_responsible_changed') ask('tasks', id)
    } else if (card) {
      if (type === 'common_note_deleted') {
        const note = event.value_after[0]?.note
        const feed = `notes:${card}` as const
        if (note && feeds.has(feed)) gone.push({ feed, id: note.id, at })
      } else if (type === `${entity_type}_deleted` || type === 'entity_responsible_changed') {
        ask(card, id)
      } else if (type === `${entity_type}_restored` || type === 'entity_merged') {
        /* A restore brings tasks and notes back with no event, a merge copies the notes of the cards taken in under new
           ids and old times: both are read anew. */
        ask(card, id)
        for (const feed of ['tasks', `notes:${card}`] as const) {
          if (feeds.has(feed)) add(todo.asks, feed, id, card)
        }
      }
    }
  }

  return { todo: todo.asks.length > 0 ? todo : undefined, gone }
}
