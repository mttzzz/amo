import { z } from 'zod'

import { readBody } from '../answers.ts'
import { AmoError, isAmoError } from '../errors.ts'
import { checked, checkId } from '../requests.ts'
import type { Transport } from '../transport.ts'
import { cardsById } from './cards.ts'
import { awaitJob, type WaitOptions } from './job.ts'
import { type CardSnapshot, type Mergeable, snapshots } from './merge-card.ts'
import { expectedCard, infoShape, mergeForm, type MergePrefer } from './merge-form.ts'
import { settle } from './merge-settle.ts'
import { idShape, startedJob } from './shapes.ts'

/* DUPLICATES: amo finds them, merges them and undoes a merge, all by its page's addresses alone. Its merge writes only
   what the form holds, and loses some things even so: the cards are read before, the kept one is made whole after. */

const DOUBLES = 'GET /ajax/v4/doubles/contacts'
const LEAD_DOUBLES = 'GET /ajax/v4/leads/doubles/{id}'
const UNMERGE = 'POST /ajax/v2/double/unmerge'

export interface DuplicateGroup {
  /** How many groups there are; `contacts` is the first of them, amo gives no other until this one is gone. */
  total: number
  contacts: number[]
}

/** What a merge has done, and what undoing it needs. Plain JSON. */
export interface MergeReceipt {
  what: Mergeable
  /** The card that is left. */
  id: number
  /** Those that have gone into it. Their tasks are now its tasks under **new ids**, their notes are its notes. */
  merged: number[]
  /** amo's mark of this merge: `undo`. */
  hash: string
  /** The cards as they were. */
  before: CardSnapshot[]
}

export interface PastMerge {
  hash: string
  merged: number[]
  /** Seconds. */
  at: number
}

export interface Duplicates {
  /** Contacts amo takes for one person by phone or mail. `null`: none. It does not know `80…` and `+375…` as one. */
  find: () => Promise<DuplicateGroup | null>
  /** The other deals of the contacts amo takes for this deal's. `null`: there is no such deal. */
  ofLead: (leadId: number) => Promise<number[] | null>
  /**
   * Merges the others into the first. **Nothing is lost by default**: values the first card lacks are taken from the
   * others, tags, contacts, several options, phones, products and files are united, and whatever amo's merge drops all
   * the same is written back. Of two values of one thing the first card's stands; `prefer` says otherwise. Resolves when
   * it is done and read back.
   */
  merge: (
    what: Mergeable,
    ids: readonly number[],
    options?: { prefer?: MergePrefer } & WaitOptions,
  ) => Promise<MergeReceipt>
  /** With the receipt the cards come back as they were. With the hash alone only amo's own undoing is done: the kept
   *  card keeps the name and the options it was given, and files fall off both. */
  undo: (merge: MergeReceipt | { hash: string }, options?: WaitOptions) => Promise<void>
  /** The merges written in the feed of the card, the latest first. */
  history: (what: Mergeable, id: number) => Promise<PastMerge[]>
}

const found = z.object({
  double: z.object({ contacts: z.array(idShape) }),
  total: z.int(),
})
const ofLeadShape = z.object({ doubles: z.array(idShape) })
const leadShape = z.looseObject({
  id: z.int(),
  _embedded: z.looseObject({ contacts: z.array(z.unknown()) }),
})
const feedShape = z.object({
  _embedded: z.object({
    items: z.array(z.looseObject({ date_create: z.int().optional(), data: z.unknown() })),
  }),
})
/* Only the entry of a merge has these in its data. */
const mergeEntry = z.looseObject({
  params: z.looseObject({
    unmerge_hash: z.string().min(1),
    doubles: z.looseObject({ base_fields: z.looseObject({ id: idShape }) }),
  }),
})
const hashShape = z.strictObject({ hash: z.string().min(1) })

export function createDuplicates(transport: Transport): Duplicates {
  async function history(what: Mergeable, id: number): Promise<PastMerge[]> {
    const operation = `GET /ajax/v3/${what}/{id}/events_timeline`
    checkId(operation, id)
    const answer = await transport.send(operation, { path: { id }, query: { limit: 100 } })
    if (answer.body === null) return []
    const merges = new Map<string, PastMerge>()
    /* One entry for each card that has gone, all under one hash. */
    for (const { data, date_create = 0 } of readBody(feedShape, operation, answer)._embedded.items) {
      const entry = mergeEntry.safeParse(data).data
      if (!entry) continue
      const { unmerge_hash: hash, doubles } = entry.params
      const merge = merges.get(hash) ?? { hash, merged: [], at: date_create }
      merge.merged.push(doubles.base_fields.id)
      merges.set(hash, merge)
    }
    return [...merges.values()].toSorted((a, b) => b.at - a.at)
  }

  async function background(operation: string, jobId: number, options: WaitOptions): Promise<void> {
    const { state } = await awaitJob(transport, jobId, options)
    if (state !== 'failed') return
    throw new AmoError('invalid', { operation, faults: [{ path: 'job', code: 'failed' }] })
  }

  return {
    history,
    async find() {
      const answer = await transport.send(DOUBLES, { query: { with: 'count' } })
      if (answer.body === null) return null
      const { double, total } = readBody(found, DOUBLES, answer)
      return { total, contacts: double.contacts }
    },
    async ofLead(leadId) {
      checkId(LEAD_DOUBLES, leadId)
      const leads = await cardsById(transport, 'leads', [leadId], leadShape, { with: 'contacts' })
      const lead = leads.get(leadId)
      if (!lead) return null
      /* amo answers a deal without contacts with a page of 404. */
      if (lead._embedded.contacts.length === 0) return []
      const answer = await transport.send(LEAD_DOUBLES, { path: { id: leadId } })
      return answer.body === null ? [] : readBody(ofLeadShape, LEAD_DOUBLES, answer).doubles
    },
    async merge(what, ids, { prefer = {}, ...wait } = {}) {
      const save = `POST /ajax/merge/${what}/save`
      for (const card of ids) checkId(save, card, 'ids')
      const [survivor, ...others] = ids
      if (survivor === undefined || others.length === 0 || new Set(ids).size !== ids.length) {
        throw new AmoError('invalid', { operation: save, faults: [{ path: 'ids', code: 'two_or_more_different' }] })
      }
      const { fields = {}, ...named } = prefer
      const strangers = Object.values({ ...named, ...fields }).filter((card) => !ids.includes(card))
      if (strangers.length > 0) {
        throw new AmoError('invalid', { operation: save, faults: [{ path: 'prefer', code: 'not_among_ids' }] })
      }
      const before = await snapshots(transport, what, ids)
      const info = `POST /ajax/merge/${what}/info/`
      const asked = await transport.send(info, { form: { 'id[]': ids }, isRead: true })
      const { response } = readBody(infoShape, info, asked)
      /* For an id it does not know amo answers success about the rest. */
      if (!ids.every((card) => response.elements.includes(card))) {
        throw new AmoError('not_found', { operation: info, faults: [{ path: 'ids', code: 'not_found' }] })
      }
      const wanted = expectedCard(what, before, prefer)
      const form = mergeForm(what, response, before, prefer)
      await background(save, startedJob(save, await transport.send(save, { form })), wait)
      const merge = (await history(what, survivor)).find((past) => others.every((card) => past.merged.includes(card)))
      await settle(transport, what, wanted, false)
      if (!merge) {
        throw new AmoError('unknown_outcome', { operation: save, faults: [{ path: 'hash', code: 'not_found' }] })
      }
      return { what, id: survivor, merged: others, hash: merge.hash, before }
    },
    async undo(merge, options = {}) {
      const { hash } = checked(UNMERGE, hashShape, { hash: merge.hash })
      let jobId: number
      try {
        jobId = startedJob(UNMERGE, await transport.send(UNMERGE, { body: { hash } }))
      } catch (error) {
        /* 400: a hash amo does not know, or one it has undone already. */
        if (!isAmoError(error, 'invalid') || error.status !== 400) throw error
        throw new AmoError('not_found', {
          operation: UNMERGE,
          status: 400,
          faults: [{ path: 'hash', code: 'not_found' }],
        })
      }
      await background(UNMERGE, jobId, options)
      if (!('before' in merge)) return
      for (const card of merge.before) {
        // oxlint-disable-next-line no-await-in-loop -- one card after the other: a company moves from one to another
        await settle(transport, merge.what, card, true)
      }
    },
  }
}
