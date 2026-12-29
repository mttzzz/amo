import { z } from '#zod'

import { readBody } from './answers.ts'
import { AmoError, isAmoError } from './errors.ts'
import type { WriteOptions } from './fields.ts'
import { Draft, seconds } from './inputs.ts'
import { createNotesOfKind, noteParams } from './notes.ts'
import { isSamePhone, toDial } from './phones.ts'
import { checked, placed } from './requests.ts'
import type { EntityType } from './shapes/common.ts'
import type { Note } from './shapes/note.ts'
import { softObject } from './shapes/soft.ts'
import type { Transport } from './transport.ts'

/* CALLS OF A TELEPHONY. A call is added by the phone alone, as a note of the card amo chooses: the deal of a contact or
   company that has one active deal, else the contact or company itself. Nobody with the phone: no note. */

const id = z.int().positive()
const user = z.int().nonnegative()
const text = z.string().min(1)
/* In characters. */
const RESULT_LIMIT = 255
const PHONE_LIMIT = 64
/* For clocks that do not agree: a station may be minutes ahead of amo, and ten minutes of calls are a page of notes. */
const SPARE_S = 600

const callInput = z.strictObject({
  direction: z.enum(['inbound', 'outbound']),
  /** Seconds. */
  duration: z.int().nonnegative(),
  /** The name of the telephony. */
  source: text,
  /** Sent as its digits after a `+`: amo finds no number written with spaces or brackets; `00` in front and an extension
   *  are left out, and two numbers in one value are a fault (`several`). **A number with another prefix it does not find**
   *  (`8029…` for a stored `+37529…`), and a contact made seconds ago it may not find yet: `null` for a new one is worth
   *  asking again. */
  phone: text,
  /** Your mark of the call: by it `find` looks for it after an unknown outcome. amo does not check that it is new. */
  uniq: text.optional(),
  /** The recording: an address. */
  link: text.optional(),
  call_result: z.string().optional(),
  /** 1 a message was left, 2 call back later, 3 absent, 4 talked, 5 wrong number, 6 no answer, 7 busy. */
  call_status: z.int().min(1).max(7).optional(),
  /** Whom the call reached or who made it: a person's id, a name or a number. amo does not give it back. */
  call_responsible: z.union([text, id]).optional(),
  responsible_user_id: user.optional(),
  /** The author; the «Calls» report of amo counts a person by it. */
  created_by: user.optional(),
  updated_by: user.optional(),
  created_at: seconds.optional(),
  updated_at: seconds.optional(),
})
export type PhoneCall = z.input<typeof callInput>
const lookedFor = callInput.required({ uniq: true, created_at: true })
/** A call that was sent, with its mark and its start, to be looked for. */
export type SentCall = z.input<typeof lookedFor>

export interface CallAdded {
  /** The note of the call. */
  id: number
  /** The kind and id of the card it went to: `amo.notes(entity_type).get(id)` reads it. */
  entity_type: EntityType | 'customers'
  entity_id: number
}

export interface CallFound {
  entity_type: EntityType
  note: Note
}

const user_list = z.union([z.literal('all'), z.array(id).min(1).readonly()])
const notification = z.strictObject({
  phone: text,
  /** Who sees the window; `'all'` is every person of the account. An empty list is refused: it would mean everyone. */
  users: user_list,
})
export type CallNotification = z.input<typeof notification>

export interface Notified {
  /** The card the window shows: 1 contact, 2 deal, 3 company; `null` when nobody has the phone. */
  element_type: number | null
  element_id: number | null
  uid: string
  phone_number: string
}

export interface Calls {
  /** `null`: nobody has the phone, the call is not kept. **amo keeps the same `uniq` as often as it is sent**: `find`
   *  first, under a lock of your own on `uniq`. */
  add: (call: PhoneCall, options?: WriteOptions) => Promise<CallAdded | null>
  /** In the order of the input, `null` where nobody has the phone. A wrong value adds none, one `uniq` twice is refused.
   *  250 at most. */
  addMany: (calls: readonly PhoneCall[], options?: WriteOptions) => Promise<(CallAdded | null)[]>
  /** The notes of this call, by its `uniq` and phone (in any spelling, see `byPhone`), to look for after `unknown_outcome`
   *  of `add`: those of leads, contacts and companies changed from ten minutes before `created_at` on. Several: amo has
   *  taken it several times. **An empty answer right after a timeout proves nothing**: the call may still be on its way.
   *  The notes of buyers are not read: that list of amo hangs. */
  find: (call: SentCall) => Promise<CallFound[]>
  /** Shows the window «a call is coming» to people of the account. amo takes any ids and tells nobody who saw it. */
  notify: (call: CallNotification) => Promise<Notified>
}

const ADD = 'POST /api/v4/calls'
const NOTIFY = 'POST /api/v2/events'
const LIST = 'GET /api/v4/{entity_type}/notes'

const AT_MOST = 250

const PLURAL = { lead: 'leads', contact: 'contacts', company: 'companies', customer: 'customers' } as const

const answered = z.object({
  errors: z.array(softObject({ status: z.int(), request_id: z.coerce.string() })),
  _embedded: z.object({
    calls: z.array(
      softObject({
        id,
        entity_id: id,
        entity_type: z.enum(['lead', 'contact', 'company', 'customer']),
        request_id: z.coerce.string(),
      }),
    ),
  }),
})

const notified = z.object({
  _embedded: z.object({
    items: z.tuple([
      z.object({
        element_type: z.int().nullable(),
        element_id: z.int().nullable(),
        uid: z.string(),
        phone_number: z.string(),
      }),
    ]),
  }),
})

const unreadable = () =>
  new AmoError('unavailable', { operation: LIST, faults: [{ path: '_embedded.notes', code: 'unreadable' }] })

/* A call as it goes out: its texts without what amo drops; a phone is never cut. */
function outgoing(draft: Draft, call: z.output<typeof callInput>, at: string): object {
  const { source, call_result, call_responsible } = call
  const { number: phone, isSeveral } = toDial(call.phone)
  if (phone === '') draft.fault(`${at}phone`, 'empty')
  else if (isSeveral) draft.fault(`${at}phone`, 'several')
  else if (phone.length > PHONE_LIMIT) draft.fault(`${at}phone`, 'too_long')
  return {
    ...call,
    phone,
    source: draft.text(source, Number.POSITIVE_INFINITY, `${at}source`),
    ...(call_result && { call_result: draft.text(call_result, RESULT_LIMIT, `${at}call_result`) }),
    ...(typeof call_responsible === 'string' && {
      call_responsible: draft.text(call_responsible, RESULT_LIMIT, `${at}call_responsible`),
    }),
  }
}

export function createCalls(transport: Transport): Calls {
  async function addMany(calls: readonly PhoneCall[], options?: WriteOptions): Promise<(CallAdded | null)[]> {
    if (calls.length === 0) return []
    if (calls.length > AT_MOST)
      throw new AmoError('invalid', { operation: ADD, faults: [{ path: '', code: 'too_many', max: AT_MOST }] })
    const draft = new Draft(ADD, options)
    const marks = new Set<string>()
    const body = calls.flatMap((input, index) => {
      const at = calls.length === 1 ? '' : `${index}.`
      const call = draft.read(callInput, input, at)
      if (!call) return []
      /* amo would keep both. */
      if (call.uniq !== undefined && marks.has(call.uniq)) draft.fault(`${at}uniq`, 'twice')
      if (call.uniq !== undefined) marks.add(call.uniq)
      return [{ ...outgoing(draft, call, at), request_id: String(index) }]
    })
    draft.finish()

    let answer
    try {
      answer = await transport.send(ADD, { body })
    } catch (error) {
      /* Nobody has any of the phones: amo says so as of a refusal, and by no other code. */
      if (isAmoError(error, 'not_found') && error.status === 400) return calls.map(() => null)
      throw calls.length === 1 ? error : placed(error)
    }
    const { errors, _embedded } = readBody(answered, ADD, answer)
    const added = new Map(_embedded.calls.map((one) => [one.request_id, one]))
    const nobody = new Set(errors.filter((one) => one.status === 263).map((one) => one.request_id))
    /* Neither added nor refused: it may have arrived. */
    const silent = calls.flatMap((_, index) =>
      added.has(String(index)) || nobody.has(String(index)) ? [] : [{ path: `${index}`, code: 'not_told' }],
    )
    if (silent.length > 0) {
      const made = _embedded.calls.map((one) => ({ path: 'id', code: String(one.id) }))
      throw new AmoError('unknown_outcome', { operation: ADD, faults: [...made, ...silent] })
    }
    return calls.map((_, index) => {
      const one = added.get(String(index))
      return one ? { id: one.id, entity_type: PLURAL[one.entity_type], entity_id: one.entity_id } : null
    })
  }

  return {
    async add(call, options) {
      const [outcome] = await addMany([call], options)
      return outcome ?? null
    },
    addMany,
    async find(call) {
      const { uniq, phone, created_at, updated_at = created_at } = checked(ADD, lookedFor, call)
      /* A call has the moment of its arrival for `updated_at` unless it names one; no arrival is before the call. */
      const updated = { from: Math.min(created_at, updated_at) - SPARE_S }
      const found: CallFound[] = []
      for (const entity_type of ['leads', 'contacts', 'companies'] as const) {
        const pages = createNotesOfKind(transport, entity_type).pages({ note_type: ['call_in', 'call_out'], updated })
        // oxlint-disable-next-line no-await-in-loop -- one list after the other, each page by page
        for await (const { items, rejected } of pages) {
          /* One that cannot be read may be the one looked for. */
          if (rejected.length > 0) throw unreadable()
          for (const note of items) {
            const params = noteParams(note, 'call_in', 'call_out')
            if (!params) throw unreadable()
            if (String(params.uniq) === uniq && isSamePhone(String(params.phone), phone))
              found.push({ entity_type, note })
          }
        }
      }
      return found
    },
    async notify(call) {
      const { phone, users } = checked(NOTIFY, notification, call)
      const { number, isSeveral } = toDial(phone)
      if (number === '' || isSeveral) {
        const faults = [{ path: 'phone', code: isSeveral ? 'several' : 'empty' }]
        throw new AmoError('invalid', { operation: NOTIFY, faults })
      }
      const answer = await transport.send(NOTIFY, {
        body: { add: [{ type: 'phone_call', phone_number: number, ...(users !== 'all' && { users }) }] },
      })
      return readBody(notified, NOTIFY, answer)._embedded.items[0]
    },
  }
}
