// What a walk keeps between two questions: plain JSON, stored by the project beside what it has taken.

import { z } from 'zod'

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

const second = z.int().nonnegative()

/* Where a list of pages stands. */
const placeShape = z.strictObject({
  /** Elements already passed, in the order of the list. */
  offset: z.int().nonnegative(),
  /** The last of them: the next page has to hold one of these or begin before them. */
  seen: z.array(z.union([z.int(), z.string()])),
  /** Pages in a row that have brought nothing new. */
  stale: z.int().nonnegative(),
  /** Read again from further back, after something has left the list: what is not new is then no repeat. */
  back: z.boolean().optional(),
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
  /** Events: a second that does not fit a page, in which form and on which page it is being read. */
  cluster: z.strictObject({ at: second, form: z.int().nonnegative(), page: z.int().positive() }).optional(),
  /** Notes of buyers: whose are still to be read, where the list of buyers stands, and whether it has ended. */
  buyers: z.strictObject({ queue: z.array(z.int().positive()), list: placeShape, isEnd: z.boolean() }).optional(),
})
export type Window = z.infer<typeof windowShape>

const cursorShape = z.strictObject({
  v: z.literal(1),
  feed: z.string().regex(FEED),
  mode: z.enum(['load', 'changes']),
  /** What of the pass is still to be read; `null`: no pass is under way, and a load is over. */
  left: z.strictObject({ from: second, to: second }).nullable(),
  /** A load: the newest first. */
  newest: z.boolean(),
  /** Changes: all that was written before this second has been read. A load: where it has begun. */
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
})
type CursorState = z.infer<typeof cursorShape>

/** The whole state of a walk. Store it as it is; only the library reads it. */
export type Cursor<F extends Feed = Feed> = Omit<CursorState, 'feed'> & { feed: F }

export const OPERATION = 'walk'

/** A cursor as it was stored. An older version of the library, or a hand's, is told and never guessed at. */
export function readCursor<F extends Feed>(cursor: Cursor<F>): Cursor<F> {
  const parsed = cursorShape.safeParse(cursor)
  if (parsed.success) return cursor
  const version = z.looseObject({ v: z.unknown() }).safeParse(cursor).data?.v
  const faults = version === 1 ? faultsOf(parsed.error) : [{ path: 'cursor.v', code: 'version' }]
  throw new AmoError('invalid', { operation: OPERATION, faults })
}
