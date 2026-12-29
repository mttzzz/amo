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
  /** Pages in a row that have brought nothing new. */
  stale: z.int().nonnegative(),
  /** Returns to an earlier place, after something has left the list, and where the list stood then. */
  back: z.strictObject({ times: z.int().positive(), until: z.int().nonnegative() }).optional(),
  /** Failures of this very question. */
  tries: z.int().nonnegative(),
})
export type Place = z.infer<typeof placeShape>

const windowShape = z.strictObject({
  ...placeShape.shape,
  /** The seconds it takes, both ends included. */
  from: second,
  to: second,
  /** The second look at the window: deals for those among the incoming requests, incoming requests once more. */
  lane: z.literal(1).optional(),
  /** Events: all newer than this second has been read. */
  at: second.optional(),
  /** Events: a second that does not fit a page, on which page of which of its two readings it is. */
  cluster: z.strictObject({ at: second, isSecond: z.boolean(), page: z.int().positive() }).optional(),
  /** Notes of buyers: whose are still to be read, where the list of buyers stands, and whether it has ended. */
  buyers: z.strictObject({ queue: ids, list: placeShape, isEnd: z.boolean() }).optional(),
})
export type Window = z.infer<typeof windowShape>

/* What the events read so far still ask to be done. */
const todoShape = z.strictObject({
  /** By feed: ids to be asked by name. */
  ids: z.record(z.string(), ids),
  /** By feed: asked once and not given, asked once more before they are told gone. */
  again: z.record(z.string(), ids),
  /** Cards whose tasks or notes are to be read anew, the first of them page by page. */
  of: z.array(
    z.strictObject({ feed: z.enum(FOLLOWED), card: z.enum(CARDS), cards: ids, place: placeShape.optional() }),
  ),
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
  /** Changes: all that was written before this second, by amo's clock, has been read. A load: where it has begun. */
  since: second,
  /** Changes: seconds that each pass reads once more. */
  overlap: second,
  /** Seconds a window takes. */
  width: z.int().positive(),
  window: windowShape.nullable(),
  /** `note_type` of notes, `type` of events. */
  types: z.array(z.string()).optional(),
  /** Deals: `[pipeline_id, status_id]` of the incoming requests, asked once a pass. */
  incoming: z.array(z.tuple([z.int(), z.int()])).optional(),
  /** Changes: seconds the machine's clock is ahead of amo's, as last heard. */
  skew: z.int().optional(),
  /** Changes: amo's clock when the pass under way first heard it. */
  clock: second.optional(),
  /** Events: the copies kept right by them, and what is still to be done for that. */
  follow: z.array(z.enum(FOLLOWED)).optional(),
  todo: todoShape.optional(),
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
