import { z } from '#zod'

import { readBody } from '../answers.ts'
import type { Directory } from '../directory.ts'
import { AmoError, isAmoError } from '../errors.ts'
import { afterWrite, checked, checkId } from '../requests.ts'
import { softObject } from '../shapes/soft.ts'
import { sorted } from '../sorted.ts'
import type { Transport } from '../transport.ts'
import { cardsById } from './cards.ts'
import { awaitJob, type WaitOptions } from './job.ts'
import { type CardSnapshot, type Mergeable, snapshots } from './merge-card.ts'
import { expectedCard, infoShape, mergeForm, type MergePrefer } from './merge-form.ts'
import { settle, since } from './merge-settle.ts'
import { idShape, startedJob } from './shapes.ts'

/* DUPLICATES: amo finds them, merges them and undoes a merge, all by its page's addresses alone. Its merge writes only
   what the form holds, and loses some things even so: the cards are read before, the kept one is made whole after. */

const DOUBLES = 'GET /ajax/v4/doubles/contacts'
const LEAD_DOUBLES = 'GET /ajax/v4/leads/doubles/{id}'
const UNMERGE = 'POST /ajax/v2/double/unmerge'
/* A stage of this type is the one of the incoming requests. */
const INCOMING = 1
const FEED_PAGES = 50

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
  /** amo's mark of this merge; absent when the feed could not be read, `undo` looks it up then. */
  hash?: string | undefined
  /** The cards as they were. */
  before: CardSnapshot[]
  /** What the kept card holds after the merge: `undo` tells later writes by it. */
  expected: CardSnapshot
  /** Put here by `undo`: what the kept card held when it was first asked to undo, before amo wrote over it. One that
   *  has failed is called again with **this** receipt, or those writes are not known any more. */
  had?: CardSnapshot
}

export interface PastMerge {
  hash: string
  merged: number[]
  /** Seconds. */
  at: number
}

export interface MergeOptions extends WaitOptions {
  prefer?: MergePrefer
  /** Called and awaited as soon as amo has merged, **before** what it has lost is written back: store the receipt here.
   *  An error after this loses nothing: `undo` with the receipt brings the cards back. */
  onMerged?: (receipt: MergeReceipt) => void | Promise<void>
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
   * it is done and read back. **Refused beforehand**: a card with a masked value, a deal among the incoming requests.
   */
  merge: (what: Mergeable, ids: readonly number[], options?: MergeOptions) => Promise<MergeReceipt>
  /** With the receipt the cards come back as they were, but for what has been written to the kept card since the merge:
   *  that stays, and `changed` names it. One that has failed in the middle is called again. With the hash alone only
   *  amo's own undoing is done: the kept card keeps the name and the options it was given, and files fall off both. */
  undo: (merge: MergeReceipt | { hash: string }, options?: WaitOptions) => Promise<{ changed: string[] }>
  /** The merges written in the feed of the card, the latest first. */
  history: (what: Mergeable, id: number) => Promise<PastMerge[]>
}

const found = z.object({
  double: z.object({ contacts: z.array(idShape) }),
  total: z.int(),
})
const ofLeadShape = z.object({ doubles: z.array(idShape) })
const leadShape = softObject({
  id: z.int(),
  _embedded: softObject({ contacts: z.array(z.unknown()) }),
})
const feedShape = z.object({
  _embedded: z.object({
    items: z.array(softObject({ date_create: z.int().optional(), data: z.unknown() })),
  }),
  _links: softObject({ prev: z.object({ href: z.string() }).optional() }).optional(),
})
/* Only the entry of a merge has these in its data. */
const mergeEntry = softObject({
  params: softObject({
    unmerge_hash: z.string().min(1),
    doubles: softObject({ base_fields: softObject({ id: idShape }) }),
  }),
})
const hashShape = z.strictObject({ hash: z.string().min(1) })

export function createDuplicates(transport: Transport, directory: Directory): Duplicates {
  async function history(what: Mergeable, id: number): Promise<PastMerge[]> {
    const operation = `GET /ajax/v3/${what}/{id}/events_timeline`
    checkId(operation, id)
    const merges = new Map<string, PastMerge>()
    let query: Record<string, string> = { limit: '100' }
    for (let page = 0; page < FEED_PAGES; page += 1) {
      // oxlint-disable-next-line no-await-in-loop -- the older page is named by the newer one
      const answer = await transport.send(operation, { path: { id }, query })
      if (answer.body === null) break
      const { _embedded, _links } = readBody(feedShape, operation, answer)
      /* One entry for each card that has gone, all under one hash. */
      for (const { data, date_create = 0 } of _embedded.items) {
        const entry = mergeEntry.safeParse(data).data
        if (!entry) continue
        const { unmerge_hash: hash, doubles } = entry.params
        const merge = merges.get(hash) ?? { hash, merged: [], at: date_create }
        merge.merged.push(doubles.base_fields.id)
        merges.set(hash, merge)
      }
      const older = _links?.prev?.href
      if (!older) break
      query = Object.fromEntries(new URL(older, transport.origin).searchParams)
    }
    return sorted(merges.values(), (a, b) => b.at - a.at)
  }

  const hashOf = async (what: Mergeable, id: number, merged: readonly number[]) =>
    (await history(what, id)).find((past) => merged.every((card) => past.merged.includes(card)))?.hash

  async function refuseIncoming(save: string, cards: readonly CardSnapshot[]): Promise<void> {
    for (const card of cards) {
      // oxlint-disable-next-line no-await-in-loop -- the dictionary is remembered
      const stage = await directory.stage(card.pipeline_id!, card.status_id!)
      if (stage?.type === INCOMING) {
        throw new AmoError('invalid', { operation: save, faults: [{ path: 'ids', code: 'incoming' }] })
      }
    }
  }

  /* Are the merged cards alive again: then amo has undone the merge already. */
  async function areBack(what: Mergeable, ids: readonly number[]): Promise<boolean> {
    try {
      await snapshots(transport, what, ids)
      return true
    } catch (error) {
      if (isAmoError(error, 'not_found')) return false
      throw error
    }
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
    async merge(what, ids, { prefer = {}, onMerged, ...wait } = {}) {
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
      if (what === 'leads') await refuseIncoming(save, before)
      const info = `POST /ajax/merge/${what}/info/`
      const asked = await transport.send(info, { form: { 'id[]': ids }, isRead: true })
      const { response } = readBody(infoShape, info, asked)
      /* For an id it does not know amo answers success about the rest. */
      if (!ids.every((card) => response.elements.includes(card))) {
        throw new AmoError('not_found', { operation: info, faults: [{ path: 'ids', code: 'not_found' }] })
      }
      const expected = expectedCard(what, before, prefer)
      const form = mergeForm(what, response, before, prefer)
      const jobId = startedJob(save, await transport.send(save, { form }))
      const job = await afterWrite(save, () => awaitJob(transport, jobId, wait))
      if (job.state === 'failed') {
        const kind = job.processed > 0 ? 'unknown_outcome' : 'invalid'
        throw new AmoError(kind, { operation: save, faults: [{ path: 'job', code: 'failed' }] })
      }
      /* The cards that have gone are in the bin from here on. */
      return afterWrite(save, async () => {
        /* A feed that cannot be read must not keep the receipt from whoever has to store it. */
        const hash = await hashOf(what, survivor, others).catch(() => undefined)
        const receipt: MergeReceipt = { what, id: survivor, merged: others, hash, before, expected }
        try {
          await onMerged?.(receipt)
        } finally {
          /* Whatever has become of the caller's store, what amo has lost is written back. */
          await settle(transport, what, expected, false)
        }
        return receipt
      })
    },
    async undo(merge, options = {}) {
      const full = 'before' in merge ? merge : undefined
      const hash = merge.hash ?? (full && (await hashOf(full.what, full.id, full.merged)))
      checked(UNMERGE, hashShape, { hash })
      /* Read before amo undoes: its undoing writes over what has been written since. */
      const [now] = full ? await snapshots(transport, full.what, [full.id]) : []
      const isAgain = full?.had !== undefined
      if (full) full.had ??= now
      let jobId: number | undefined
      try {
        jobId = startedJob(UNMERGE, await transport.send(UNMERGE, { body: { hash } }))
      } catch (error) {
        /* 400: a hash amo does not know, or one it has undone already. */
        if (!isAmoError(error) || error.status !== 400) throw error
        if (!full || !(await areBack(full.what, full.merged))) {
          const faults = [{ path: 'hash', code: 'not_found' }]
          throw new AmoError('not_found', { operation: UNMERGE, status: 400, faults })
        }
      }
      return afterWrite(UNMERGE, async () => {
        if (jobId !== undefined) {
          const { state } = await awaitJob(transport, jobId, options)
          if (state === 'failed') {
            throw new AmoError('unknown_outcome', { operation: UNMERGE, faults: [{ path: 'job', code: 'failed' }] })
          }
        }
        if (!full) return { changed: [] }
        const was = full.before.find((card) => card.id === full.id)!
        const first = since(was, [full.expected], full.had!)
        let { target } = first
        const changed = new Set(first.changed)
        if (isAgain) {
          /* What has been written since the attempt that failed: neither as it was nor as it was to be. */
          const later = since(target, [was, full.expected], now!)
          target = later.target
          for (const path of later.changed) changed.add(path)
        }
        for (const card of full.before) {
          // oxlint-disable-next-line no-await-in-loop -- one card after the other: a company moves from one to another
          await settle(transport, full.what, card.id === full.id ? target : card, true)
        }
        return { changed: [...changed] }
      })
    },
  }
}
