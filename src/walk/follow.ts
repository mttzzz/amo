// What no list tells and the events do: who is gone, whose ties have changed, what to read again.

import type { Event } from '../events.ts'

export interface Removal {
  id: number
  /** When, seconds: a copy whose `updated_at` is later has been written since. */
  at: number
}
export interface NoteRemoval extends Removal {
  entity: 'leads' | 'contacts' | 'companies' | 'customers'
  card: number
}

export interface FollowUps {
  /** Gone at the last of these events. A card takes its notes and tasks with it, and amo does not name them all. */
  deleted: {
    leads: Removal[]
    contacts: Removal[]
    companies: Removal[]
    customers: Removal[]
    tasks: Removal[]
    notes: NoteRemoval[]
  }
  /** Back from the bin. **Read their tasks and notes again**: a completed task returns with its old `updated_at`. */
  restored: { leads: number[]; contacts: number[]; companies: number[] }
  /** Cards whose ties have changed: amo moves no `updated_at` for a tie, read `linksOf` them. */
  linked: { leads: number[]; contacts: number[]; companies: number[]; customers: number[] }
  /** Tasks to read again by id: a change of many at once can leave `updated_at` as it was. */
  tasks: number[]
  /** The cards that have taken others in: the others are in `deleted`. */
  merged: { leads: number[]; contacts: number[]; companies: number[] }
}

const CARDS = { lead: 'leads', contact: 'contacts', company: 'companies', customer: 'customers' } as const
type Singular = keyof typeof CARDS
type Plural = (typeof CARDS)[Singular]
const isCard = (type: string): type is Singular => Object.hasOwn(CARDS, type)

/** The event types that `followUps` reads, for `types` of the events feed where no other events are wanted. */
export const FOLLOW_UP_TYPES: readonly string[] = [
  'lead_deleted',
  'contact_deleted',
  'company_deleted',
  'customer_deleted',
  'lead_restored',
  'contact_restored',
  'company_restored',
  'task_deleted',
  'task_completed',
  'task_type_changed',
  'task_text_changed',
  'task_deadline_changed',
  'task_result_added',
  'entity_responsible_changed',
  'entity_linked',
  'entity_unlinked',
  'entity_merged',
  'common_note_deleted',
]

const inTime = (a: Event, b: Event) => a.created_at - b.created_at || a.id.localeCompare(b.id)

/** Reads what a batch of events says about copies; the events may come in any order and more than once. */
export function followUps(events: readonly Event[]): FollowUps {
  /* The last word on each: deleted or restored. */
  const fate = new Map<string, { card: Plural | 'tasks'; id: number; at: number; isGone: boolean }>()
  const notes = new Map<number, NoteRemoval>()
  const linked = {
    leads: new Set<number>(),
    contacts: new Set<number>(),
    companies: new Set<number>(),
    customers: new Set<number>(),
  }
  const merged = { leads: new Set<number>(), contacts: new Set<number>(), companies: new Set<number>() }
  const tasks = new Set<number>()

  for (const event of events.toSorted(inTime)) {
    const { type, entity_type, entity_id: id, created_at: at } = event
    if (entity_type === 'task') {
      if (type === 'task_deleted') fate.set(`tasks:${id}`, { card: 'tasks', id, at, isGone: true })
      else tasks.add(id)
      continue
    }
    if (!isCard(entity_type)) continue
    const card = CARDS[entity_type]
    if (type === `${entity_type}_deleted` || type === `${entity_type}_restored`) {
      fate.set(`${card}:${id}`, { card, id, at, isGone: type.endsWith('_deleted') })
    } else if (type === 'common_note_deleted') {
      const note = event.value_after[0]?.note ?? event.value_before[0]?.note
      if (note) notes.set(note.id, { entity: card, card: id, id: note.id, at })
    } else if (type === 'entity_merged') {
      if (card !== 'customers') merged[card].add(id)
    } else if (/_(?:un)?linked$/u.test(type)) {
      linked[card].add(id)
      for (const { link } of [...event.value_before, ...event.value_after]) {
        if (link && isCard(link.entity.type)) linked[CARDS[link.entity.type]].add(link.entity.id)
      }
    }
  }

  const of = (card: Plural | 'tasks', isGone: boolean): Removal[] =>
    [...fate.values()].filter((one) => one.card === card && one.isGone === isGone).map(({ id, at }) => ({ id, at }))
  const restored = (card: Plural) => of(card, false).map(({ id }) => id)
  const gone = new Set(of('tasks', true).map(({ id }) => id))

  return {
    deleted: {
      leads: of('leads', true),
      contacts: of('contacts', true),
      companies: of('companies', true),
      customers: of('customers', true),
      tasks: of('tasks', true),
      notes: [...notes.values()],
    },
    restored: { leads: restored('leads'), contacts: restored('contacts'), companies: restored('companies') },
    linked: {
      leads: [...linked.leads],
      contacts: [...linked.contacts],
      companies: [...linked.companies],
      customers: [...linked.customers],
    },
    tasks: [...tasks].filter((id) => !gone.has(id)),
    merged: { leads: [...merged.leads], contacts: [...merged.contacts], companies: [...merged.companies] },
  }
}
