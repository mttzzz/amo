import { z } from 'zod'

import { readBody } from './answers.ts'
import type { WriteOptions } from './fields.ts'
import { Draft, NOTE_LIMIT, seconds } from './inputs.ts'
import { inRange, type Page, pagesOf, rangeQuery, type TimeRange } from './pages.ts'
import { type EntityType, type Note, noteShape } from './shapes.ts'
import type { Transport } from './transport.ts'

const text = z.string().min(1)
const call = z.strictObject({
  /** By it the call is found again when the answer was lost. */
  uniq: text,
  /** Seconds. */
  duration: z.int().nonnegative(),
  /** The name of the telephony. */
  source: text,
  phone: text,
  /** The recording. */
  link: z.string().optional(),
  call_result: z.string().optional(),
  /** 1 a message was left, 2 call back later, 3 absent, 4 talked, 5 wrong number, 6 no answer, 7 busy. */
  call_status: z.int().min(1).max(7).optional(),
  call_responsible: z.union([z.string(), z.int()]).optional(),
})
const service = z.strictObject({ service: text, text })
const message = z.strictObject({ text, phone: text })
const common = {
  created_by: z.int().nonnegative().optional(),
  responsible_user_id: z.int().nonnegative().optional(),
  created_at: seconds.optional(),
}

const noteInput = z.discriminatedUnion('note_type', [
  z.strictObject({ ...common, note_type: z.literal('common'), params: z.strictObject({ text }) }),
  z.strictObject({ ...common, note_type: z.enum(['service_message', 'extended_service_message']), params: service }),
  z.strictObject({ ...common, note_type: z.enum(['sms_in', 'sms_out']), params: message }),
  z.strictObject({ ...common, note_type: z.enum(['call_in', 'call_out']), params: call }),
])
export type NoteInput = z.input<typeof noteInput>

export interface NoteOptions {
  note_type?: readonly string[]
  updated?: TimeRange
}

/** The notes of one card. */
export interface Notes {
  /** Accepts no incoming request, unlike a change of the deal. */
  add: (note: NoteInput, options?: WriteOptions) => Promise<{ id: number }>
  pages: (options?: NoteOptions) => AsyncGenerator<Page<Note>, void, void>
}

const ADD = 'POST /api/v4/{entity_type}/notes'
const LIST = 'GET /api/v4/{entity_type}/{entity_id}/notes'
const added = z.object({ _embedded: z.object({ notes: z.tuple([z.object({ id: z.int().positive() })]) }) })

export function createNotes(transport: Transport, entity_type: EntityType, entity_id: number): Notes {
  return {
    async add(input, options) {
      const draft = new Draft(ADD, options)
      const note = draft.read(noteInput, input)
      const params = note && {
        ...note.params,
        ...('text' in note.params && { text: draft.text(note.params.text, NOTE_LIMIT, 'params.text') }),
      }
      draft.finish()
      const body = [{ ...note, params, entity_id }]
      const answer = await transport.send(ADD, { path: { entity_type }, body })
      return readBody(added, ADD, answer)._embedded.notes[0]
    },
    pages({ note_type, updated } = {}) {
      return pagesOf(transport, {
        operation: LIST,
        key: 'notes',
        shape: noteShape,
        parts: {
          path: { entity_type, entity_id },
          query: { 'filter[note_type][]': note_type, ...rangeQuery(LIST, 'updated_at', updated), 'order[id]': 'asc' },
        },
        fits: (note, slack) =>
          inRange(note.updated_at, updated, slack) && (note_type?.includes(note.note_type) ?? true),
      })
    },
  }
}
