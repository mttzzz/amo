import { z } from '#zod'

import { readBody } from '../answers.ts'
import type { Directory } from '../directory.ts'
import { createTurns, type Turns } from '../entities.ts'
import { AmoError, isAmoError } from '../errors.ts'
import { afterWrite, checked, checkId } from '../requests.ts'
import { softObject } from '../shapes/soft.ts'
import { sorted } from '../sorted.ts'
import type { Transport } from '../transport.ts'
import { cardsById } from './cards.ts'
import { awaitJob, type WaitOptions } from './job.ts'
import { writeBack } from './merge-back.ts'
import { type CardSnapshot, type Mergeable, snapshots } from './merge-card.ts'
import { expectedCard, infoShape, mergeForm, type MergePrefer } from './merge-form.ts'
import { idShape, startedJob } from './shapes.ts'

/* DUPLICATES: amo finds them, merges them and undoes a merge, all by its page's addresses alone. Its merge writes only
   what the form holds, and drops some things even so: the cards are read before, what it has dropped is written back. */

const DOUBLES = 'GET /ajax/v4/doubles/contacts'
const LEAD_DOUBLES = 'GET /ajax/v4/leads/doubles/{id}'
const UNMERGE = 'POST /ajax/v2/double/unmerge'
/* A stage of this type is the one of the incoming requests. */
const INCOMING = 1
/* An entry of the feed of this type is a merge. */
const MERGED = 92
const FEED_PAGES = 50

export interface DuplicateGroup {
  /** How many groups there are; `contacts` is the first of them, amo gives no other until this one is gone. */
  total: number
  contacts: number[]
}

/** A merge and the cards as they were before it. Plain JSON: store it, and whoever wants a value back has it. */
export interface MergeReceipt {
  what: Mergeable
  /** The card that is left. */
  id: number
  /** Those that have gone into it. Their tasks and notes are now its own, under **new ids**. */
  merged: number[]
  /** amo's mark of this merge. A receipt given before the merge has none yet: `undo` finds it. */
  hash?: string | undefined
  /** The cards as they were. */
  before: CardSnapshot[]
  /** Marks of merges that stood in the feed before this one: they are not this one's. */
  earlier: string[]
}

export interface PastMerge {
  hash: string
  merged: number[]
  /** Seconds. */
  at: number
}

export interface MergeOptions extends WaitOptions {
  prefer?: MergePrefer
  /** Called and awaited **before** amo is asked to merge: store the receipt here. Whatever is lost afterwards, an answer
   *  or the process, `undo` takes it and the cards' values stand in it. An error here and nothing is merged. */
  onReceipt?: (receipt: MergeReceipt) => void | Promise<void>
}

export interface Duplicates {
  /** Contacts amo takes for one person by phone or mail. `null`: none. It does not know `80…` and `+375…` as one. */
  find: () => Promise<DuplicateGroup | null>
  /** The other deals of the contacts amo takes for this deal's. `null`: there is no such deal. */
  ofLead: (leadId: number) => Promise<number[] | null>
  /**
   * Merges the others into the first. **Nothing is lost by default**: values the first card lacks are taken from the
   * others, tags, contacts, several options, phones, products and files are united, and whatever amo's merge drops all
   * the same is written back, only where the kept card lacks it: a value set meanwhile stays. Of two values of one thing
   * the first card's stands; `prefer` says otherwise. Resolves when it is done and read back. One merge at a time goes
   * into a card within a client. **Refused beforehand**: a card with a masked value, a deal among the incoming requests.
   */
  merge: (what: Mergeable, ids: readonly number[], options?: MergeOptions) => Promise<MergeReceipt>
  /**
   * **amo's own undoing and nothing of ours after it**: the merged cards come back with their tasks and notes, the kept
   * card keeps the merged name, and files fall off both; what was, stands in the receipt's `before`. Not over in time, or
   * failed (another undoing of the same merge was running): `unknown_outcome`; a merge amo does not know or has undone:
   * `not_found`. Several merges into one card are undone the latest first.
   */
  undo: (merge: MergeReceipt | { hash: string }, options?: WaitOptions) => Promise<void>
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
    items: z.array(softObject({ type: z.int().optional(), date_create: z.int().optional(), data: z.unknown() })),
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

/* One queue of merges for a client, however many times `createPrivate` has been called with it. */
const queues = new WeakMap<Directory, Turns>()

export function createDuplicates(transport: Transport, directory: Directory): Duplicates {
  const turns = queues.get(directory) ?? createTurns()
  queues.set(directory, turns)

  /* Every card of a merge is held, in one order, so that two merges never wait for each other. */
  const holding = <T>(keys: readonly string[], work: () => Promise<T>): Promise<T> => {
    const [key, ...rest] = keys
    return key === undefined ? work() : turns(key, () => holding(rest, work), transport.signal)
  }

  async function history(what: Mergeable, id: number): Promise<PastMerge[]> {
    const operation = `GET /ajax/v3/${what}/{id}/events_timeline`
    checkId(operation, id)
    /* A feed that cannot be read to its end, or an entry of a merge of another shape, is not «no merges». */
    const failed = (code: string): AmoError =>
      new AmoError('unavailable', { operation, faults: [{ path: '_embedded.items', code }] })
    const merges = new Map<string, PastMerge>()
    let query: Record<string, string> = { limit: '100' }
    for (let page = 1; ; page += 1) {
      // oxlint-disable-next-line no-await-in-loop -- the older page is named by the newer one
      const answer = await transport.send(operation, { path: { id }, query })
      if (answer.body === null) break
      const { _embedded, _links } = readBody(feedShape, operation, answer)
      /* One entry for each card that has gone, all under one hash. */
      for (const { type, data, date_create = 0 } of _embedded.items) {
        const entry = mergeEntry.safeParse(data).data
        if (!entry) {
          if (type === MERGED) throw failed('unreadable')
          continue
        }
        const { unmerge_hash: hash, doubles } = entry.params
        const known = merges.get(hash) ?? { hash, merged: [], at: date_create }
        known.merged.push(doubles.base_fields.id)
        merges.set(hash, known)
      }
      const older = _links?.prev?.href
      if (!older) break
      if (page === FEED_PAGES) throw failed('incomplete')
      query = Object.fromEntries(new URL(older, transport.origin).searchParams)
    }
    return sorted(merges.values(), (a, b) => b.at - a.at)
  }

  /* The mark of the merge a receipt tells of: none that stood in the feed before it. */
  const hashOf = async ({ what, id, merged, earlier }: MergeReceipt): Promise<string | undefined> =>
    (await history(what, id)).find(
      (past) => !earlier.includes(past.hash) && merged.every((card) => past.merged.includes(card)),
    )?.hash

  async function refuseIncoming(save: string, cards: readonly CardSnapshot[]): Promise<void> {
    for (const card of cards) {
      // oxlint-disable-next-line no-await-in-loop -- the dictionary is remembered
      const stage = await directory.stage(card.pipeline_id!, card.status_id!)
      if (stage?.type === INCOMING) {
        throw new AmoError('invalid', { operation: save, faults: [{ path: 'ids', code: 'incoming' }] })
      }
    }
  }

  /* Are all of these cards alive? */
  async function areAlive(what: Mergeable, ids: readonly number[]): Promise<boolean> {
    try {
      await snapshots(transport, what, ids)
      return true
    } catch (error) {
      if (isAmoError(error, 'not_found')) return false
      throw error
    }
  }

  async function merge(
    what: Mergeable,
    ids: readonly number[],
    survivor: number,
    { prefer = {}, onReceipt, ...wait }: MergeOptions,
  ): Promise<MergeReceipt> {
    const save = `POST /ajax/merge/${what}/save`
    const others = ids.slice(1)
    const before = await snapshots(transport, what, ids)
    if (what === 'leads') await refuseIncoming(save, before)
    const info = `POST /ajax/merge/${what}/info/`
    const asked = await transport.send(info, { form: { 'id[]': ids }, isRead: true })
    const { response } = readBody(infoShape, info, asked)
    /* For an id it does not know amo answers success about the rest. */
    if (!ids.every((card) => response.elements.includes(card))) {
      throw new AmoError('not_found', { operation: info, faults: [{ path: 'ids', code: 'not_found' }] })
    }
    const wanted = expectedCard(what, before, prefer)
    const form = mergeForm(what, response, before, prefer)
    const earlier = (await history(what, survivor)).map((past) => past.hash)
    const receipt: MergeReceipt = { what, id: survivor, merged: others, before, earlier }
    await onReceipt?.({ ...receipt })
    const jobId = startedJob(save, await transport.send(save, { form }))
    const job = await afterWrite(save, () => awaitJob(transport, jobId, wait))
    if (job.state === 'failed') {
      /* A repeat of a merge that was still under way fails too: the cards are gone, and «nothing was done» would lie. */
      const isUntouched = job.processed === 0 && (await afterWrite(save, () => areAlive(what, others)))
      const kind = isUntouched ? 'invalid' : 'unknown_outcome'
      throw new AmoError(kind, { operation: save, faults: [{ path: 'job', code: 'failed' }] })
    }
    /* The cards that have gone are in the bin from here on. */
    return afterWrite(save, async () => {
      /* A feed that cannot be read now loses nothing: `undo` asks it again. */
      const hash = await hashOf(receipt).catch(() => undefined)
      await writeBack(transport, what, wanted, before[0]!)
      return { ...receipt, hash }
    })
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
    async merge(what, ids, options = {}) {
      const save = `POST /ajax/merge/${what}/save`
      for (const card of ids) checkId(save, card, 'ids')
      const [survivor] = ids
      if (survivor === undefined || ids.length < 2 || new Set(ids).size !== ids.length) {
        throw new AmoError('invalid', { operation: save, faults: [{ path: 'ids', code: 'two_or_more_different' }] })
      }
      const { fields = {}, ...named } = options.prefer ?? {}
      const strangers = Object.values({ ...named, ...fields }).filter((card) => !ids.includes(card))
      if (strangers.length > 0) {
        throw new AmoError('invalid', { operation: save, faults: [{ path: 'prefer', code: 'not_among_ids' }] })
      }
      const keys = sorted(ids.map((id) => `${what}:${id}`))
      return holding(keys, () => merge(what, ids, survivor, options))
    },
    async undo(receipt, options = {}) {
      const full = 'before' in receipt ? receipt : undefined
      const hash = receipt.hash ?? (full && (await hashOf(full)))
      if (full && hash === undefined) {
        throw new AmoError('not_found', { operation: UNMERGE, faults: [{ path: 'hash', code: 'not_found' }] })
      }
      checked(UNMERGE, hashShape, { hash })
      let jobId: number
      try {
        jobId = startedJob(UNMERGE, await transport.send(UNMERGE, { body: { hash } }))
      } catch (error) {
        /* 400: a hash amo does not know, or one it has undone already. While one undoing is queued it takes another,
           and one of the two jobs fails. */
        if (!isAmoError(error) || error.status !== 400) throw error
        const faults = [{ path: 'hash', code: 'not_found' }]
        throw new AmoError('not_found', { operation: UNMERGE, status: 400, faults })
      }
      await afterWrite(UNMERGE, async () => {
        const { state } = await awaitJob(transport, jobId, options)
        if (state !== 'failed') return
        throw new AmoError('unknown_outcome', { operation: UNMERGE, faults: [{ path: 'job', code: 'failed' }] })
      })
    },
  }
}
