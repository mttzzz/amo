import { z } from '#zod'

import { readBody } from './answers.ts'
import type { FieldEncoder } from './directory.ts'
import { AmoError, isAmoError } from './errors.ts'
import type { WriteOptions } from './fields.ts'
import {
  type CompanyInput,
  type ContactInput,
  Draft,
  type Existing,
  leadInput,
  type LeadInput,
  seconds,
} from './inputs.ts'
import { type Page, pagesOf } from './pages.ts'
import { afterWrite, checked } from './requests.ts'
import { type Incoming, incomingShape } from './shapes/incoming.ts'
import type { Transport } from './transport.ts'

/* INCOMING REQUESTS («Неразобранное»): a deal nobody has taken yet, with its contact and company. */

const id = z.int().positive()
const text = z.string().min(1)
const source = {
  /** Whence it came, for people. */
  source_name: text.max(255),
  /** The project's own id of the request, by which it is found when the answer was lost. */
  source_uid: text.max(200),
  pipeline_id: id.optional(),
}
/* What a request says of its form or call; `leads.createComplex` takes the same. */
export const formMetadata = z.strictObject({
  form_id: text.max(50),
  form_name: text,
  form_page: text,
  /** Seconds. */
  form_sent_at: seconds,
  ip: z.string().optional(),
  referer: z.string().optional(),
})
export const callMetadata = z.strictObject({
  from: text,
  phone: text,
  /** Seconds. */
  called_at: seconds,
  duration: z.int().nonnegative(),
  /** The recording. */
  link: z.string(),
  /** The code of the telephony's widget. */
  service_code: text,
  uniq: text,
  is_call_event_needed: z.boolean().optional(),
})
const formShape = z.strictObject({
  ...source,
  /** When the visitor sent it, seconds. The same in every repeat: with another moment amo takes it for another request. */
  created_at: seconds,
  metadata: formMetadata,
})
const callShape = z.strictObject({
  ...source,
  created_at: seconds.optional(),
  metadata: callMetadata,
})

export interface IncomingCards {
  /** Its stage is that of the incoming requests of `pipeline_id`, so it names neither. */
  lead?: Omit<LeadInput, 'pipeline_id' | 'status_id'>
  /** `{ id }`: one that is there already, so that a client who comes again gets no second card. It stays as it is. One
   *  that is not there refuses the request (`not_found`). */
  contact?: ContactInput | Existing
  company?: CompanyInput | Existing
}
/* amo drops a pipeline or a stage named inside the deal, and the request lands in the main pipeline. */
const dealShape = leadInput.omit({ pipeline_id: true, status_id: true })
const CATEGORIES = ['forms', 'sip', 'mail', 'chats'] as const
const pagesShape = z.strictObject({ category: z.array(z.enum(CATEGORIES)).readonly().optional() })
const acceptShape = z.strictObject({ user_id: z.int().nonnegative().optional(), status_id: id.optional() })
const declineShape = z.strictObject({ user_id: z.int().nonnegative().optional() })
export type FormInput = z.input<typeof formShape> & IncomingCards
export type CallInput = z.input<typeof callShape> & IncomingCards

export interface AddedRequest {
  uid: string
  lead_id: number | null
  contact_id: number | null
  /** `false`: it had arrived before, nothing was added. */
  isNew: boolean
}

export interface Accepted {
  lead_id: number | null
  contact_id: number | null
  company_id: number | null
}

export interface Unsorted {
  /** May be sent again as it was, as long as nobody has accepted or declined it. **Two visitors of one name, or without
   *  names, within one second on one form are one to amo**: then, and only then, the second one's `metadata.form_id` in
   *  amo is `<form_id>/<source_uid>`. */
  addForm: (input: FormInput, options?: WriteOptions) => Promise<AddedRequest>
  /** May be sent again; amo knows a call by `phone`, `from`, `called_at` and `service_code`. */
  addCall: (input: CallInput, options?: WriteOptions) => Promise<AddedRequest>
  /** `null`: accepted, declined, or never been. */
  get: (uid: string) => Promise<Incoming | null>
  /** The newest first. */
  pages: (options?: { category?: readonly (typeof CATEGORIES)[number][] }) => AsyncGenerator<Page<Incoming>, void, void>
  /** Without a person the owner of the key becomes responsible, without a stage it is the first ordinary one. */
  accept: (uid: string, to?: { user_id?: number; status_id?: number }) => Promise<Accepted>
  /** The deal goes to the bin. */
  decline: (uid: string, by?: { user_id?: number }) => Promise<void>
}

const FORM = 'POST /api/v4/leads/unsorted/forms'
const CALL = 'POST /api/v4/leads/unsorted/sip'
const GET = 'GET /api/v4/leads/unsorted/{uid}'
const LIST = 'GET /api/v4/leads/unsorted'
const ACCEPT = 'POST /api/v4/leads/unsorted/{uid}/accept'
const DECLINE = 'DELETE /api/v4/leads/unsorted/{uid}/decline'

const cards = z.object({
  leads: z.array(z.object({ id })).optional(),
  contacts: z.array(z.object({ id })).optional(),
  companies: z.array(z.object({ id })).optional(),
})
const added = z.object({ _embedded: z.object({ unsorted: z.tuple([z.object({ uid: text, _embedded: cards })]) }) })
const accepted = z.object({ _embedded: cards })

const known = ({ uid, _embedded: { leads, contacts } }: Incoming): AddedRequest => ({
  uid,
  lead_id: leads?.[0]?.id ?? null,
  contact_id: contacts?.[0]?.id ?? null,
  isNew: false,
})

/* amo holds one it takes for the same, and it is not among those shown: somebody has taken it between the two questions, or it
   cannot be read. Ours most likely; «unavailable» would have it sent again, and what a manager has taken is no duplicate to
   amo any more. */
const unseen = (operation: string): AmoError =>
  new AmoError('unknown_outcome', { operation, faults: [{ path: 'source_uid', code: 'duplicate' }] })

export function createUnsorted(transport: Transport, directory: FieldEncoder): Unsorted {
  async function* pages(options: { category?: readonly (typeof CATEGORIES)[number][] } = {}) {
    const { category } = checked(LIST, pagesShape, options)
    yield* pagesOf(transport, {
      operation: LIST,
      key: 'unsorted',
      shape: incomingShape,
      parts: { query: { 'filter[category][]': category, 'order[created_at]': 'desc' } },
      fits: (request) => category?.some((one) => one === request.category) ?? true,
    })
  }

  /** What amo holds already, looked for among the requests not older than `since`; `isOther`: somebody else's that amo
   *  takes for the same. */
  async function find(
    category: 'forms' | 'sip',
    since: number,
    isIt: (one: Incoming) => boolean,
    isOther: (one: Incoming) => boolean = () => false,
  ): Promise<AddedRequest | 'other' | null> {
    let hasOther = false
    for await (const { items } of pages({ category: [category] })) {
      const found = items.find(isIt)
      if (found) return known(found)
      hasOther ||= items.some(isOther)
      if (items.some(({ created_at }) => created_at < since)) break
    }
    return hasOther ? 'other' : null
  }

  async function prepare<T>(
    operation: string,
    shape: z.ZodType<T>,
    { lead, contact, company, ...input }: IncomingCards,
    options?: WriteOptions,
  ) {
    const draft = new Draft(operation, options)
    const request = draft.read(shape, input)
    const deal = draft.read(dealShape, lead ?? {}, 'lead.')
    const [leads, contacts, companies] = await Promise.all([
      draft.entity(directory, 'leads', deal, 'lead.'),
      contact && draft.tied(directory, 'contacts', contact, 'contact.'),
      company && draft.tied(directory, 'companies', company, 'company.'),
    ])
    draft.finish()
    return {
      ...request,
      _embedded: { leads: [leads], contacts: contacts && [contacts], companies: companies && [companies] },
    }
  }

  /** `null`: amo holds one it takes for the same. */
  async function send(operation: string, body: object): Promise<AddedRequest | null> {
    try {
      const answer = await transport.send(operation, { body: [body] })
      const [{ uid, _embedded: made }] = readBody(added, operation, answer)._embedded.unsorted
      return { uid, lead_id: made.leads?.[0]?.id ?? null, contact_id: made.contacts?.[0]?.id ?? null, isNew: true }
    } catch (error) {
      if (isAmoError(error, 'duplicate')) return null
      throw error
    }
  }

  return {
    async addForm(input, options) {
      const body = await prepare(FORM, formShape, input, options)
      const made = await send(FORM, body)
      if (made) return made
      const { source_uid, created_at, metadata } = input
      const marked = `${metadata.form_id}/${source_uid}`
      /* Two sites may both count their requests from 1. */
      const isMine = (one: Incoming): boolean =>
        one.source_uid === source_uid &&
        one.created_at === created_at &&
        (one.metadata?.form_id === metadata.form_id || one.metadata?.form_id === marked)
      const isNamesake = (one: Incoming): boolean =>
        one.created_at === created_at && one.metadata?.form_id === metadata.form_id
      return afterWrite(FORM, async () => {
        const held = await find('forms', created_at, isMine, isNamesake)
        if (held === null) throw unseen(FORM)
        if (held !== 'other') return held
        const second = { ...body, metadata: { ...metadata, form_id: marked } }
        const again = (await send(FORM, second)) ?? (await find('forms', created_at, isMine))
        if (again === null || again === 'other') throw unseen(FORM)
        return again
      })
    },
    async addCall(input, options) {
      const body = await prepare(CALL, callShape, input, options)
      const made = await send(CALL, body)
      if (made) return made
      const { from, phone, called_at, service_code } = input.metadata
      const isMine = ({ source_uid, metadata }: Incoming): boolean =>
        Number(metadata?.called_at) === called_at &&
        metadata?.service_code === service_code &&
        (source_uid === input.source_uid || (metadata.phone === phone && metadata.from === from))
      return afterWrite(CALL, async () => {
        const held = await find('sip', Math.min(input.created_at ?? called_at, called_at), isMine)
        if (held === null || held === 'other') throw unseen(CALL)
        return held
      })
    },
    pages,
    async get(uid) {
      const answer = await transport.send(GET, { path: { uid } })
      return answer.body === null ? null : readBody(incomingShape, GET, answer)
    },
    async accept(uid, to = {}) {
      const answer = await transport.send(ACCEPT, { path: { uid }, body: checked(ACCEPT, acceptShape, to) })
      const { leads, contacts, companies } = readBody(accepted, ACCEPT, answer)._embedded
      return {
        lead_id: leads?.[0]?.id ?? null,
        contact_id: contacts?.[0]?.id ?? null,
        company_id: companies?.[0]?.id ?? null,
      }
    },
    async decline(uid, by = {}) {
      const body = checked(DECLINE, declineShape, by)
      readBody(accepted, DECLINE, await transport.send(DECLINE, { path: { uid }, body }))
    },
  }
}
