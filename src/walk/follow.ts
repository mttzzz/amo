// What no list tells and the events do: who is gone, whose ties have changed, what to read again.

import type { Event } from '../events.ts'
import type { CardType, Feed, Followed, Todo } from './cursor.ts'

/** Gone from the account: a copy whose `updated_at` is later than `at` has been written since. */
export interface Gone {
  feed: Feed
  id: number
  /** Seconds, by amo's clock. */
  at: number
}

const CARD = new Map<string, CardType>([
  ['lead', 'leads'],
  ['contact', 'contacts'],
  ['company', 'companies'],
  ['customer', 'customers'],
])
const cardOf = (singular: unknown): CardType | undefined =>
  typeof singular === 'string' ? CARD.get(singular) : undefined

const listsOf = (lists: Todo['ids']): Todo['ids'] =>
  Object.fromEntries(Object.entries(lists).map(([feed, list]) => [feed, [...list]]))

/** A cursor that was given out is never changed under its holder. */
export const copyOf = ({ ids, again, of }: Todo): Todo => ({
  ids: listsOf(ids),
  again: listsOf(again),
  of: of.map((one) => ({ ...one, cards: [...one.cards] })),
})

export const isIdle = ({ ids, again, of }: Todo): boolean =>
  of.length === 0 && [...Object.values(ids), ...Object.values(again)].every((list) => list.length === 0)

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

const wait = (lists: Todo['ids'], feed: Followed, id: number): void => {
  const list = (lists[feed] ??= [])
  if (!list.includes(id)) list.push(id)
}

function reread(todo: Todo, card: CardType, id: number, feeds: ReadonlySet<Followed>): void {
  for (const feed of ['tasks', `notes:${card}`] as const) {
    if (!feeds.has(feed)) continue
    const entry = todo.of.find((one) => one.feed === feed && one.card === card && !one.place)
    if (!entry) todo.of.push({ feed, card, cards: [id] })
    else if (!entry.cards.includes(id)) entry.cards.push(id)
  }
}

/**
 * What these events ask of copies of the feeds in `follow`, added to what already waits. Whether a card or a task is
 * there or gone is asked of amo, so the order of events does not matter; a deleted note never comes back by itself, so
 * the event's word is taken for it.
 */
export function follow(
  events: readonly Event[],
  feeds: ReadonlySet<Followed>,
  before: Todo | undefined,
): { todo: Todo | undefined; gone: Gone[] } {
  const todo: Todo = before ? copyOf(before) : { ids: {}, again: {}, of: [] }
  const gone: Gone[] = []
  const ask = (feed: Followed | undefined, id: number) => {
    if (feed && feeds.has(feed)) wait(todo.ids, feed, id)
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
        reread(todo, card, id, feeds)
      }
    }
  }

  return { todo: isIdle(todo) ? undefined : todo, gone }
}
