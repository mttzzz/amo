// What a walk keeps between two questions: plain JSON, stored by the project beside what it has taken.

import { z } from '#zod'

import { faultsOf } from '../answers.ts'
import { AmoError } from '../errors.ts'

/** What can be walked. `elements:5` is the elements of the list 5. */
export type Feed =
  | 'leads'
  | 'contacts'
  | 'companies'
  | 'customers'
  | 'tasks'
  | 'events'
  | 'unsorted'
  | 'notes:leads'
  | 'notes:contacts'
  | 'notes:companies'
  | 'notes:customers'
  | `elements:${number}`

const FEED =
  /^(?:leads|contacts|companies|customers|tasks|events|unsorted|notes:(?:leads|contacts|companies|customers)|elements:[1-9]\d*)$/u

export const CARDS = ['leads', 'contacts', 'companies', 'customers'] as const
export type CardType = (typeof CARDS)[number]

/** The feeds whose copies the events can keep right: what no list tells is asked again after them. */
export const FOLLOWED = [
  ...CARDS,
  'tasks',
  'notes:leads',
  'notes:contacts',
  'notes:companies',
  'notes:customers',
] as const
export type Followed = (typeof FOLLOWED)[number]

const second = z.int().nonnegative()
const ids = z.array(z.int().positive())

/* Where a list of pages stands. */
const placeShape = z.strictObject({
  /** Elements already passed, in the order of the list. */
  offset: z.int().nonnegative(),
  /** The last of them: the next page has to hold one of these or begin before them. */
  seen: z.array(z.union([z.int(), z.string()])),
  /** The first element of the last page: a list that ignores `page` begins with the same one for ever. */
  head: z.union([z.int(), z.string()]).optional(),
  /** Pages in a row that have brought nothing new and begun alike. */
  stale: z.int().nonnegative(),
  /** Returns to an earlier place, after something has left the list, since it was last read further than ever. */
  backs: z.int().positive().optional(),
  /** Failures of this very question. */
  tries: z.int().nonnegative(),
})
export type Place = z.infer<typeof placeShape>

const windowShape = z.strictObject({
  ...placeShape.shape,
  /** The seconds it takes, both ends included. */
  from: second,
  to: second,
  /** A window of another question: deals for those among the incoming requests, incoming requests once more, events of
   *  the types that come late. */
  lane: z.literal(1).optional(),
  /** Cards and notes, after a silence by `id`: `due`, the next question asks by `updated_at` where the data lies; `done`,
   *  it has been asked and this window is what it told. */
  probe: z.enum(['due', 'done']).optional(),
  /** Events: all newer than this second has been read. */
  at: second.optional(),
  /** Events: a second that does not fit a page, on which page of which of its two readings it is; `isAlone`: the last
   *  question, for that second alone. */
  cluster: z
    .strictObject({ at: second, isSecond: z.boolean(), page: z.int().positive(), isAlone: z.literal(true).optional() })
    .optional(),
  /** Notes of buyers: whose are still to be read, where the list of buyers stands, and whether it has ended. */
  buyers: z.strictObject({ queue: ids, list: placeShape, isEnd: z.boolean() }).optional(),
  /** How often the page has been halved: a heavy one has not answered and no narrower range is left to ask. */
  halved: z.int().positive().optional(),
})
export type Window = z.infer<typeof windowShape>

/* One question the events ask for. */
const askShape = z.strictObject({
  feed: z.enum(FOLLOWED),
  /** Cards or tasks to ask by name; with `card`, the cards whose tasks or notes are to be read anew. */
  ids,
  card: z.enum(CARDS).optional(),
  /** Asked once by name and not given: asked once more before they are told gone. */
  isAgain: z.literal(true).optional(),
  /** With `card`: where the reading of their list stands. */
  place: placeShape.optional(),
  /** It has gone without an answer: it is asked after the rest, and half as much at a time. */
  isSlow: z.literal(true).optional(),
  /** With one card left: how often the page has been halved. */
  halved: z.int().positive().optional(),
  /** With nothing left to halve: how often in a row it has gone without an answer. */
  fails: z.int().positive().optional(),
})
export type Ask = z.infer<typeof askShape>

/* What the events read so far still ask to be done. */
const todoShape = z.strictObject({
  /** The oldest second of the events these came from: `since` is not moved past it. */
  since: second,
  /** A question has had no answer: the next events are read before another is asked. */
  isWaiting: z.boolean(),
  asks: z.array(askShape),
})
export type Todo = z.infer<typeof todoShape>

const cursorShape = z.strictObject({
  v: z.literal(1),
  feed: z.string().regex(FEED),
  mode: z.enum(['load', 'changes']),
  /** What of the pass is still to be read; `null`: no pass is under way, and a load is over. */
  left: z.strictObject({ from: second, to: second }).nullable(),
  /** A load: the newest first. */
  newest: z.boolean(),
  /** Changes: nothing written before this second is missing from the copy. A load: where it has begun. */
  since: second,
  /** Changes: seconds that each pass reads once more. */
  overlap: second,
  /** Seconds a window takes. */
  width: z.int().positive(),
  window: windowShape.nullable(),
  /** A width amo has not answered, and for how many windows it is not tried again; `isDeaf`: nor was the question by
   *  `updated_at` answered, or not in that order, so it is not asked meanwhile. */
  ceiling: z
    .strictObject({ width: z.int().positive(), windows: z.int().nonnegative(), isDeaf: z.literal(true).optional() })
    .optional(),
  /** `note_type` of notes, `type` of events. */
  types: z.array(z.string()).optional(),
  /** A load of events: of what entities they are wanted. */
  entity: z.array(z.string()).optional(),
  /** Deals: `[pipeline_id, status_id]` of the incoming requests, asked once a pass. */
  incoming: z.array(z.tuple([z.int(), z.int()])).optional(),
  /** Changes: seconds the machine's clock is ahead of amo's, as last heard; absent until amo has been heard. */
  skew: z.int().optional(),
  /** Changes: amo's clock when the pass under way first heard it. */
  clock: second.optional(),
  /** Events: the copies kept right by them, and what is still to be done for that. */
  follow: z.array(z.enum(FOLLOWED)).optional(),
  todo: todoShape.optional(),
  /** Events: all before this second has been read; `since` stays behind it while something waits. */
  read: second.optional(),
  /** Events, changes: the end of the last pass that read back the types that come late. */
  lateAt: second.optional(),
  /** Events: the pass under way asks all before `until` for the late types alone, in windows of `width` seconds; `fails`,
   *  the silences it has met. */
  late: z
    .strictObject({
      until: second,
      width: z.int().positive(),
      types: z.array(z.string()),
      fails: z.int().nonnegative(),
    })
    .optional(),
  /** Events: the types of notes wanted when the notes of a card are read anew. */
  noteTypes: z.array(z.string()).optional(),
})
type CursorState = z.infer<typeof cursorShape>

/** The whole state of a walk. Store it as it is; only the library reads it. */
export type Cursor<F extends Feed = Feed> = Omit<CursorState, 'feed'> & { feed: F }

export const OPERATION = 'walk'

/**
 * A cursor as it was stored. An older version of the library, or a hand's, is told and never guessed at; `at` names which
 * one of several it was.
 */
export function readCursor<F extends Feed>(cursor: Cursor<F>, at = 'cursor'): Cursor<F> {
  const parsed = cursorShape.safeParse(cursor)
  if (parsed.success) return cursor
  const version = z.looseObject({ v: z.unknown() }).safeParse(cursor).data?.v
  const faults =
    version === 1
      ? faultsOf(parsed.error).map((fault) => ({ ...fault, path: `${at}.${fault.path}` }))
      : [{ path: `${at}.v`, code: 'version' }]
  throw new AmoError('invalid', { operation: OPERATION, faults })
}
