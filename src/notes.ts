import { z } from '#zod'

import { readBody } from './answers.ts'
import { bounded, pagesByIds } from './by-ids.ts'
import { AmoError, isAmoError } from './errors.ts'
import type { WriteOptions } from './fields.ts'
import { Draft, NOTE_LIMIT, seconds } from './inputs.ts'
import { inRange, type Page, pagesOf, rangeQuery, type TimeRange } from './pages.ts'
import { changeMany, type Changed, checkId, getOne, removeOne, writeMany, writeOne } from './requests.ts'
import type { EntityType } from './shapes/common.ts'
import { type Note, noteShape } from './shapes/note.ts'
import { softObject } from './shapes/soft.ts'
import { keepable, unescaped } from './text.ts'
import type { Transport } from './transport.ts'

/* NOTES: what the feed of a card is made of, calls and SMS among them. A note is of one card; `notes(id)` of a card and
   `amo.notes('leads')` of all cards of a kind share every method. There is no official way to delete one (`/private`). */

/** What has notes. `customers` only where the account sells to buyers (`switched_off` otherwise). */
export type NoteEntity = EntityType | 'customers'

const id = z.int().positive()
const text = z.string().min(1)
const coordinate = z.union([z.number(), z.string().regex(/^-?\d+(?:\.\d+)?$/u)])
const call = z.strictObject({
  /** By it the call is found again when the answer was lost. amo does not check that it is new. */
  uniq: text,
  /** Seconds. */
  duration: z.int().nonnegative(),
  /** The name of the telephony. */
  source: text,
  phone: text,
  /** The recording: an address. */
  link: text.optional(),
  call_result: text.optional(),
  /** 1 a message was left, 2 call back later, 3 absent, 4 talked, 5 wrong number, 6 no answer, 7 busy. */
  call_status: z.int().min(1).max(7).optional(),
  /** Whom the call reached or who made it: a person's id, a name or a number. amo does not give it back. */
  call_responsible: z.union([text, id]).optional(),
})
const service = z.strictObject({ service: text, text })
const sms = z.strictObject({ text, phone: text.optional() })
const targeting = z.strictObject({
  contacts: z.array(id).min(1).readonly(),
  campaign: text,
  /* `facebook` is taken, `instagram` and `google` are not; the list of amo is nowhere. */
  service: text,
})

/* Every type amo takes from a key, with what it takes of each; more than a key it does not know is refused. */
const notesOf = <Common extends z.ZodRawShape>(common: Common) => {
  const of = <Type extends string, Params extends z.ZodType>(type: z.ZodLiteral<Type>, params: Params) =>
    z.strictObject({ ...common, note_type: type, params })
  return z.discriminatedUnion('note_type', [
    of(z.literal('common'), z.strictObject({ text })),
    of(z.literal('call_in'), call),
    of(z.literal('call_out'), call),
    of(z.literal('service_message'), service),
    of(z.literal('extended_service_message'), service),
    of(z.literal('message_cashier'), z.strictObject({ status: z.enum(['created', 'shown', 'canceled']), text })),
    of(z.literal('geolocation'), z.strictObject({ text, address: text, longitude: coordinate, latitude: coordinate })),
    of(z.literal('sms_in'), sms),
    of(z.literal('sms_out'), sms),
    /* amo checks neither the file nor the version (the reference calls the version optional): a uuid of nothing is kept. */
    of(z.literal('attachment'), z.strictObject({ file_uuid: z.uuid(), version_uuid: z.uuid(), file_name: text })),
    of(z.literal('dropbox_attachment'), z.strictObject({ file_name: text })),
    of(z.literal('site_visit'), z.strictObject({ url: text })),
    of(z.literal('link_followed'), z.strictObject({ url: text })),
    of(z.literal('targeting_in'), targeting),
    of(z.literal('targeting_out'), targeting),
    of(z.literal('invoice_paid'), z.strictObject({ service: text, text, icon_url: text.optional() })),
    of(z.literal('key_action_completed'), z.strictObject({ name: text })),
    of(z.literal('ai_result'), z.strictObject({ talk_id: id, text })),
  ])
}

const WRITTEN = {
  created_by: z.int().nonnegative().optional(),
  responsible_user_id: z.int().nonnegative().optional(),
  created_at: seconds.optional(),
  updated_at: seconds.optional(),
  /** `false`: the Digital Pipeline is not told of it. */
  is_need_to_trigger_digital_pipeline: z.boolean().optional(),
}
/* amo keeps the author and the moment of creation as they were, whatever a change says of them. */
const CHANGED = { responsible_user_id: z.int().nonnegative().optional(), updated_at: seconds.optional() }

const newNote = notesOf(WRITTEN)
const placedNote = notesOf({ ...WRITTEN, entity_id: id })
const change = notesOf(CHANGED)
const placedChange = notesOf({ ...CHANGED, entity_id: id })
const changeWithId = notesOf({ ...CHANGED, id })
const placedChangeWithId = notesOf({ ...CHANGED, id, entity_id: id })

export type NoteInput = z.input<typeof newNote>
/** A note of one of several cards. */
export type PlacedNoteInput = z.input<typeof placedNote>
/** amo replaces the whole of `params`, so all of them are told anew; the type may become another one. */
export type NoteChange = z.input<typeof change>
/** A change of a note of any card. amo demands the card of the note and does not look at what it is told. */
export type PlacedNoteChange = z.input<typeof placedChange>
export type WritableNoteType = NoteInput['note_type']

/* In characters; amo refuses longer. A text of nothing but emoji is empty to it. */
const LIMITS: Readonly<Record<string, number>> = {
  text: NOTE_LIMIT,
  service: 64,
  call_result: 255,
  call_responsible: 255,
  phone: 64,
}
/* Addresses, marks and names of files go as they are. */
const AS_GIVEN: Readonly<Record<string, true>> = {
  uniq: true,
  link: true,
  url: true,
  icon_url: true,
  file_uuid: true,
  version_uuid: true,
  file_name: true,
  status: true,
}

function cleanParams(draft: Draft, params: object, at: string): object {
  return Object.fromEntries(
    Object.entries(params).map(([key, value]) => {
      if (typeof value !== 'string' || AS_GIVEN[key]) return [key, value]
      const max = LIMITS[key]
      return [key, max === undefined ? keepable(value) : draft.text(value, max, `${at}params.${key}`)]
    }),
  )
}

/* `noteParams` tells what is not there as `null`, which a write refuses: left out, what was read can be written back. */
function withoutNulls(input: unknown): unknown {
  if (typeof input !== 'object' || input === null || !('params' in input)) return input
  const { params } = input
  if (typeof params !== 'object' || params === null) return input
  return { ...input, params: Object.fromEntries(Object.entries(params).filter(([, value]) => value !== null)) }
}

/* Several notes in their shape, their texts cleaned; every fault is told at once. */
function drafted<T extends { params: object }>(
  operation: string,
  shape: z.ZodType<T>,
  inputs: readonly unknown[],
  options: WriteOptions | undefined,
): T[] {
  const draft = new Draft(operation, options)
  const notes = inputs.flatMap((input, index) => {
    const at = inputs.length === 1 ? '' : `${index}.`
    const note = draft.read(shape, withoutNulls(input), at)
    return note ? [{ ...note, params: cleanParams(draft, note.params, at) }] : []
  })
  draft.finish()
  return notes
}

export interface NoteOptions {
  /** More than 250 are asked in parts when the order is by id, else `too_many`. */
  id?: readonly number[]
  /** A type amo does not know makes it ignore the filter: the page fails (`filter_ignored`). */
  note_type?: readonly (keyof NoteParams | (string & Record<never, never>))[]
  /** Seconds, both ends included. */
  updated?: TimeRange
  /** `id` by default. amo takes one order: rows of one second may be lost or told twice at the seam of two pages by
   *  `updated_at`; `/walk` reads them all. */
  order?: 'id' | 'updated_at'
  /** `asc` by default. */
  direction?: 'asc' | 'desc'
  /** `is_pinned` tells whether each note is pinned. */
  with?: readonly 'is_pinned'[]
  /** 250 by default, amo gives no more. */
  limit?: number
  /** This page alone, by one request: for whoever keeps his place himself. It comes also when nothing on it is what was
   *  asked (`count` tells how many there were), an empty one does not. */
  page?: number
}

export interface NotesOfKindOptions extends NoteOptions {
  /** The cards whose notes are asked, 250 at most. */
  entity_id?: readonly number[]
}

export interface NoteWritten {
  id: number
  updated_at: number
}

interface CommonNotes<Change> {
  /** `null`: there is none with this id, or it is of another card or kind. */
  get: (id: number, options?: { with?: readonly 'is_pinned'[] }) => Promise<Note | null>
  /** Changes a note: `params` replaces all there was. Take them from `noteParams`: `note.params` holds amo's entities,
   *  which written back would double. **`call_responsible` amo never gives back**: a change of a call loses it unless it is
   *  told anew. amo takes the id and does not look at the card. A missing one is `not_found`. */
  update: (id: number, change: Change, options?: WriteOptions) => Promise<NoteWritten>
  /** `missing`: there is no note with this id. A wrong value writes none of them; one id twice is refused. */
  updateMany: (changes: readonly (Change & { id: number })[], options?: WriteOptions) => Promise<Changed[]>
  /** `false`: amo knows no such note of this kind. **It pins only `common` ones**: of any other type it says the same. */
  pin: (id: number) => Promise<boolean>
  unpin: (id: number) => Promise<boolean>
}

/** The notes of one card. */
export interface Notes extends CommonNotes<NoteChange> {
  /** Accepts no incoming request, unlike a change of the deal. */
  add: (note: NoteInput, options?: WriteOptions) => Promise<{ id: number }>
  /** All of them or none. */
  addMany: (notes: readonly NoteInput[], options?: WriteOptions) => Promise<{ id: number }[]>
  pages: (options?: NoteOptions) => AsyncGenerator<Page<Note>, void, void>
}

/** The notes of all cards of a kind. */
export interface NotesOfKind extends CommonNotes<PlacedNoteChange> {
  /** Notes of several cards in one request. **Where some of the cards are not there, amo writes the notes of the others
   *  and does not tell their ids**: `unknown_outcome`, and the faults name by their places those that were not written.
   *  `not_found` when none of the cards is there. A wrong value writes none. */
  addMany: (notes: readonly PlacedNoteInput[], options?: WriteOptions) => Promise<{ id: number; entity_id: number }[]>
  pages: (options?: NotesOfKindOptions) => AsyncGenerator<Page<Note>, void, void>
}

const ADD = 'POST /api/v4/{entity_type}/notes'
const ADD_OF_CARD = 'POST /api/v4/{entity_type}/{entity_id}/notes'
const LIST = 'GET /api/v4/{entity_type}/notes'
const LIST_OF_CARD = 'GET /api/v4/{entity_type}/{entity_id}/notes'
const GET = 'GET /api/v4/{entity_type}/notes/{id}'
const GET_OF_CARD = 'GET /api/v4/{entity_type}/{entity_id}/notes/{id}'
const EDIT = 'PATCH /api/v4/{entity_type}/notes'
const EDIT_OF_CARD = 'PATCH /api/v4/{entity_type}/{entity_id}/notes'
const EDIT_ONE = 'PATCH /api/v4/{entity_type}/notes/{id}'
const EDIT_ONE_OF_CARD = 'PATCH /api/v4/{entity_type}/{entity_id}/notes/{id}'
const PIN = 'POST /api/v4/{entity_type}/notes/{id}/pin'
const UNPIN = 'POST /api/v4/{entity_type}/notes/{id}/unpin'

const added = z.object({ id, entity_id: z.int() })
const addedOne = z.object({ _embedded: z.object({ notes: z.tuple([added]) }) })
const written = z.object({ id, updated_at: z.int() })

interface Operations {
  add: string
  list: string
  get: string
  edit: string
  editOne: string
}

/* The methods both ways of asking have; they differ in the addresses and in the card, which the change must name or not. */
function createNoteMethods(
  transport: Transport,
  operations: Operations,
  path: { entity_type: NoteEntity; entity_id?: number },
) {
  const { entity_type } = path
  const of = (noteId: number, operation: string) => {
    checkId(operation, noteId)
    return { path: { ...path, id: noteId } }
  }
  const listed = ({
    id: ids,
    entity_id: cards,
    note_type,
    updated,
    order = 'id',
    direction = 'asc',
    with: withs,
    limit,
    page,
  }: NotesOfKindOptions) =>
    pagesOf(transport, {
      operation: operations.list,
      key: 'notes',
      shape: noteShape,
      parts: {
        path,
        query: {
          'filter[id][]': ids,
          'filter[entity_id][]': cards,
          'filter[note_type][]': note_type,
          ...rangeQuery(operations.list, 'updated_at', bounded(updated)),
          [`order[${order}]`]: direction,
          with: withs?.join(',') || undefined,
        },
      },
      limit,
      page,
      fits: (note, slack) =>
        inRange(note.updated_at, updated, slack) &&
        (note_type?.includes(note.note_type) ?? true) &&
        (ids?.includes(note.id) ?? true) &&
        (cards?.includes(note.entity_id) ?? true),
    })
  return {
    get: async (noteId: number, { with: withs }: { with?: readonly 'is_pinned'[] } = {}) => {
      const { path: at } = of(noteId, operations.get)
      return getOne(transport, operations.get, noteShape, { path: at, query: { with: withs?.join(',') || undefined } })
    },
    update: async <T extends { params: object }>(
      noteId: number,
      shape: z.ZodType<T>,
      input: unknown,
      options: WriteOptions | undefined,
    ): Promise<NoteWritten> => {
      const parts = of(noteId, operations.editOne)
      const [body] = drafted(operations.editOne, shape, [input], options)
      return writeOne(transport, operations.editOne, written, { ...parts, body })
    },
    updateMany: async <T extends { id: number; params: object }>(
      shape: z.ZodType<T>,
      changes: readonly unknown[],
      options: WriteOptions | undefined,
    ) => {
      const body = drafted(operations.edit, shape, changes, options)
      return changeMany(transport, operations.edit, { key: 'notes', path, body })
    },
    pin: async (noteId: number) => {
      checkId(PIN, noteId)
      return removeOne(transport, PIN, { path: { entity_type, id: noteId } })
    },
    unpin: async (noteId: number) => {
      checkId(UNPIN, noteId)
      return removeOne(transport, UNPIN, { path: { entity_type, id: noteId } })
    },
    addMany: async <T extends { params: object }>(
      shape: z.ZodType<T>,
      inputs: readonly unknown[],
      options: WriteOptions | undefined,
    ) => {
      const body = drafted(operations.add, shape, inputs, options)
      return writeMany(transport, operations.add, { key: 'notes', shape: added, path, body })
    },
    add: async (input: NoteInput, options: WriteOptions | undefined) => {
      const body = drafted(operations.add, newNote, [input], options)
      const answer = await transport.send(operations.add, { path, body })
      const [{ id: noteId }] = readBody(addedOne, operations.add, answer)._embedded.notes
      return { id: noteId }
    },
    pages: (options: NotesOfKindOptions = {}) =>
      pagesByIds(operations.list, options, (options.order ?? 'id') === 'id', listed),
  }
}

export function createNotes(transport: Transport, entity_type: NoteEntity, entity_id: number): Notes {
  checkId(LIST_OF_CARD, entity_id, 'entity_id')
  const methods = createNoteMethods(
    transport,
    { add: ADD_OF_CARD, list: LIST_OF_CARD, get: GET_OF_CARD, edit: EDIT_OF_CARD, editOne: EDIT_ONE_OF_CARD },
    { entity_type, entity_id },
  )
  return {
    get: methods.get,
    add: methods.add,
    async addMany(notes, options) {
      const answers = await methods.addMany(newNote, notes, options)
      return answers.map((answer) => ({ id: answer.id }))
    },
    update: (noteId, input, options) => methods.update(noteId, change, input, options),
    updateMany: (changes, options) => methods.updateMany(changeWithId, changes, options),
    pin: methods.pin,
    unpin: methods.unpin,
    pages: (options) => methods.pages({ ...options, entity_id: undefined }),
  }
}

export function createNotesOfKind(transport: Transport, entity_type: NoteEntity): NotesOfKind {
  const methods = createNoteMethods(
    transport,
    { add: ADD, list: LIST, get: GET, edit: EDIT, editOne: EDIT_ONE },
    { entity_type },
  )
  return {
    get: methods.get,
    async addMany(notes, options) {
      try {
        return await methods.addMany(placedNote, notes, options)
      } catch (error) {
        // Refused by their places, fewer than were sent: the others may be written, whatever amo says of these.
        const byPlace = isAmoError(error) && error.faults.every((fault) => /^\d+$/u.test(fault.path))
        if (!byPlace || error.faults.length === 0 || error.faults.length >= notes.length) throw error
        const { operation, status, faults } = error
        throw new AmoError('unknown_outcome', { operation: operation!, ...(status && { status }), faults })
      }
    },
    update: (noteId, input, options) => methods.update(noteId, placedChange, input, options),
    updateMany: (changes, options) => methods.updateMany(placedChangeWithId, changes, options),
    pin: methods.pin,
    unpin: methods.unpin,
    pages: methods.pages,
  }
}

/* READING. amo tells a type it may not take from a key, and keeps what older programs have written: only what a reader
   leans on is required, and a note that is not of the asked type, or has another shape, is `null`. */

const some = z.string().nullish()
const many = z.union([z.string(), z.number()]).nullish()
const number = z.coerce.number().nullish()
/* The text of an ordinary note and of a key action comes back with entities; no other is escaped. */
const readCall = softObject({
  uniq: many,
  duration: number,
  source: some,
  phone: many,
  link: some,
  call_result: many,
  call_status: number,
})
const readService = softObject({ service: some, text: z.string() })
const readSms = softObject({ text: some, phone: many })
const readTargeting = softObject({ contacts: z.array(z.coerce.number()), campaign: some, service: some })
/* Letters: amo takes none from a key. As its mirrors keep them; not seen by ourselves. */
const readMail = softObject({
  thread_id: number,
  message_id: many,
  subject: some,
  income: z.boolean().nullish(),
  from: z.unknown(),
  to: z.unknown(),
  content_summary: some,
  attach_cnt: number,
})

const READ = {
  common: softObject({ text: z.string().transform(unescaped) }),
  call_in: readCall,
  call_out: readCall,
  service_message: readService,
  extended_service_message: readService,
  message_cashier: softObject({ status: some, text: some }),
  geolocation: softObject({ text: some, address: some, longitude: number, latitude: number }),
  sms_in: readSms,
  sms_out: readSms,
  attachment: softObject({ file_uuid: z.string(), version_uuid: some, file_name: some, original_name: some }),
  dropbox_attachment: softObject({ filename: some, link: some }),
  site_visit: softObject({ url: z.string() }),
  link_followed: softObject({ url: z.string() }),
  targeting_in: readTargeting,
  targeting_out: readTargeting,
  invoice_paid: softObject({ service: some, text: some, icon_url: some }),
  /* Written as `name`, told as `text`. */
  key_action_completed: softObject({ text: z.string().transform(unescaped).nullish() }),
  ai_result: softObject({ talk_id: number, text: some }),
  mail_message: readMail,
  amomail_message: readMail,
}
export type NoteParams = { [Type in keyof typeof READ]: z.infer<(typeof READ)[Type]> }
const read: { [Type in keyof NoteParams]: z.ZodType<NoteParams[Type]> } = READ

/** The `params` of a note of one of these types, `null` when it is of another one. The text of a `common` note and of a key
 *  action is given as it was written; `note.params` keeps amo's. */
export function noteParams<Type extends keyof NoteParams>(
  note: Note,
  ...types: readonly Type[]
): NoteParams[Type] | null {
  const type = types.find((one) => one === note.note_type)
  if (type === undefined) return null
  return read[type].safeParse(note.params).data ?? null
}
