import { z } from '#zod'

import { readBody } from '../answers.ts'
import type { Directory } from '../directory.ts'
import { AmoError } from '../errors.ts'
import { everyOf } from '../pages.ts'
import { checkId } from '../requests.ts'
import { softObject } from '../shapes/soft.ts'
import { keepable } from '../text.ts'
import type { Transport } from '../transport.ts'
import { type AccountAtOnce, type Employee, readAccount, readPeople } from './account.ts'
import { createPageChats, type PageChats } from './chats.ts'
import { createDuplicates, type Duplicates } from './duplicates.ts'
import { createJobs, type Jobs } from './jobs.ts'
import { createPageMail, type PageMail } from './mail.ts'
import { createOldLists, type OldLists } from './old-lists.ts'
import { readAvatar } from './photo.ts'
import { type Binned, createRemove, type Removable } from './remove.ts'
import { createSetup, type Setup } from './setup.ts'
import { mapOf } from './shapes.ts'
import { createTabs, type Tabs } from './tabs.ts'
import { createPageTasks, type PageTasks } from './tasks.ts'
import { createIncomingBatch, type IncomingBatch } from './unsorted.ts'

/* WHAT AMO'S OWN PAGE USES AND NO DOCUMENT PROMISES. An integration's key opens it all. It may change any day: then the
   answer does not fit its shape and the call fails aloud. When each was last seen working: docs/private.md. */

const found = z
  .object({
    /** How many there are; `items` holds the first five. */
    total: z.number(),
    items: z.array(softObject({ id: z.int().positive(), name: z.string().nullable() })),
  })
  /* Found but not told is a changed shape, not nothing. */
  .refine(({ total, items }) => total === 0 || items.length > 0, { path: ['items'] })
const FOUND_NOTHING = { total: 0, items: [] }
const foundShape = z.object({
  response: z
    .object({
      count: z.object({ leads: z.object({ total: z.number() }), contacts: z.number(), companies: z.number() }),
      items: mapOf(z.unknown()),
    })
    .transform(({ count, items }) => ({
      leads: {
        total: count.leads.total,
        items: z.object({ other: z.unknown() }).safeParse(items.leads).data?.other ?? [],
      },
      contacts: { total: count.contacts, items: items.contacts ?? [] },
      companies: { total: count.companies, items: items.companies ?? [] },
    }))
    .pipe(z.object({ leads: found, contacts: found, companies: found })),
})
export type Found = z.infer<typeof foundShape>['response']

const sumsShape = z.object({
  leads_by_status: z.array(
    z.union([
      z.object({ status: z.int(), count: z.int(), total_price: z.number() }),
      /* Of a stage that is not in this pipeline amo says no more than «0 ₽». */
      z.object({ status: z.undefined().optional() }),
    ]),
  ),
})
export interface Sum {
  count: number
  /** Whole units of the account's currency. */
  total_price: number
}

const limit = z.object({ current: z.number(), limit: z.number() })
const limitsShape = z.object({
  /** Open deals. */
  leads: limit,
  /** Contacts and companies together. */
  contacts: limit,
  users: limit,
  custom_fields: limit,
  pipelines: limit,
})
/** `limit` -1: there is none. */
export type Limits = z.infer<typeof limitsShape>

export interface Private extends Setup {
  /** Find duplicates, merge them losing nothing, undo a merge. */
  duplicates: Duplicates
  /** Many cards at once in the background. */
  jobs: Jobs
  /** The calendar of tasks, and closing and handing over many. */
  tasks: PageTasks
  /** Accept or decline many incoming requests. */
  unsorted: IncomingBatch
  /** The old lists: 500 rows a page, only what has changed. */
  old: OldLists
  /** The history of chats. */
  chats: PageChats
  /** The letters of mail. */
  mail: PageMail
  /** The names of the tabs of a card. */
  tabs: Tabs
  /** The picture at `avatar` of `people()`; `null`: there is none. */
  avatar: (address: string) => Promise<Response | null>
  /** Deletes for good or into the bin, see docs/private.md. Resolves with the ids amo has **kept** (no right to them), an
   *  empty list when all are gone; who was gone before is no fault. May be sent again. */
  remove: (what: Removable, ids: readonly number[]) => Promise<number[]>
  /** Out of the bin, where a deleted card lies for 30 days. Resolves with the number that came back. */
  restore: (what: Binned, ids: readonly number[]) => Promise<number>
  /** The search of amo's own header: deals, contacts and companies at once. It finds a phone with another prefix as well
   *  (`80…` for `+375…`), which `query` does not. */
  search: (term: string) => Promise<Found>
  /** How many deals stand in these stages and for how much, without reading them. */
  sums: (pipelineId: number, statusIds: readonly number[]) => Promise<Map<number, Sum>>
  /** What the plan allows and what is used up: why amo answers `over_plan`. */
  limits: () => Promise<Limits>
  /** The people of the account in one quick answer; those switched off are not in it. */
  people: () => Promise<Employee[]>
  /** People, departments, fields, pipelines and kinds of tasks in one request instead of ten. Fields come without their
   *  group and the order of their options. */
  account: () => Promise<AccountAtOnce>
  /** Also a source amo has made itself, of which the official method says that there is none. */
  renameSource: (id: number, name: string) => Promise<void>
}

const RESTORE = 'POST /ajax/restore/{what}/'
const SEARCH = 'GET /ajax/v1/elements/list'
const SUMS = 'POST /ajax/leads/sum/{pipeline_id}/'
const LIMITS = 'GET /ajax/v4/help/limits'
const SOURCE = 'PATCH /ajax/v4/sources/{id}'

/* Companies are contacts to amo, and tasks are «todo». */
const IN_BIN: Readonly<Record<Binned, string>> = { leads: 'leads', contacts: 'contacts', companies: 'contacts' }

/** `createPrivate(amo)`, or `createPrivate(amo.with({ … }))` in another manner. */
export function createPrivate({ transport, directory }: { transport: Transport; directory: Directory }): Private {
  const remove = createRemove(transport)
  const jobs = createJobs(transport, directory)
  return {
    ...createSetup(transport, directory),
    duplicates: createDuplicates(transport, directory),
    jobs,
    tasks: createPageTasks(transport, jobs, remove),
    unsorted: createIncomingBatch(transport, directory),
    old: createOldLists(transport),
    chats: createPageChats(transport),
    mail: createPageMail(transport),
    tabs: createTabs(transport),
    avatar: (address) => readAvatar(transport, address),
    remove,
    async restore(what, ids) {
      if (ids.length === 0) return 0
      for (const id of ids) checkId(RESTORE, id, 'ids')
      /* To amo contacts and companies are one table: only those lying in the bin of this kind are brought back. */
      const binned = await everyOf(transport, {
        operation: `GET /api/v4/${what}`,
        key: what,
        shape: softObject({ id: z.int() }),
        parts: { query: { with: 'only_deleted', 'filter[id][]': ids } },
        fits: ({ id }: { id: number }) => ids.includes(id),
      })
      if (binned.length === 0) return 0
      const form = { 'IDS[]': binned.map(({ id }) => id) }
      const answer = await transport.send(RESTORE, { path: { what: IN_BIN[what] }, form })
      return readBody(z.object({ status: z.literal('OK'), count: z.int() }), RESTORE, answer).count
    },
    async search(term) {
      if (term.trim() === '') return { leads: FOUND_NOTHING, contacts: FOUND_NOTHING, companies: FOUND_NOTHING }
      return readBody(foundShape, SEARCH, await transport.send(SEARCH, { query: { term } })).response
    },
    async sums(pipeline_id, statusIds) {
      if (statusIds.length === 0) return new Map()
      const form = { leads_by_status: 'Y', useFilter: 'y', [`filter[pipe][${pipeline_id}][]`]: statusIds }
      const answer = await transport.send(SUMS, { path: { pipeline_id }, form, isRead: true })
      const { leads_by_status } = readBody(sumsShape, SUMS, answer)
      const known = leads_by_status.filter((sum) => sum.status !== undefined)
      const sums = new Map(known.map(({ status, ...sum }) => [status, sum]))
      /* A stage amo does not name is not one without deals: it stands in another pipeline, or nowhere. */
      const faults = statusIds.filter((id) => !sums.has(id)).map((id) => ({ path: String(id), code: 'unknown_stage' }))
      if (faults.length > 0) throw new AmoError('not_found', { operation: SUMS, status: answer.status, faults })
      return sums
    },
    limits: async () => readBody(limitsShape, LIMITS, await transport.send(LIMITS)),
    people: () => readPeople(transport),
    account: () => readAccount(transport),
    async renameSource(id, name) {
      const wanted = keepable(name)
      const answer = await transport.send(SOURCE, { path: { id }, body: { name: wanted } })
      readBody(z.object({ id: z.literal(id), name: z.literal(wanted) }), SOURCE, answer)
    },
  }
}

export type { AccountAtOnce, Employee } from './account.ts'
export type { CalendarDay, CalendarOptions, CalendarTask } from './calendar.ts'
export type { ChatHistoryMessage, ChatSession, PageChats } from './chats.ts'
export type { DuplicateGroup, Duplicates, MergeOptions, MergeReceipt, PastMerge } from './duplicates.ts'
export type { JobState, JobStatus, WaitOptions } from './job.ts'
export type { Cards, Job, JobOutcome, Jobs, JobTarget, LeadFilter, StageMove, TagChange } from './jobs.ts'
export type { MailMessage, MailThread, PageMail } from './mail.ts'
export type { CardSnapshot, Mergeable } from './merge-card.ts'
export type { MergePrefer } from './merge-form.ts'
export type { OldFilters, OldLists } from './old-lists.ts'
export type { OldList, OldRows } from './old-rows.ts'
export type { Binned, Removable } from './remove.ts'
export type { CardLook, CardLookInput, CardPlace, Setup, TaskTypeInput } from './setup.ts'
export type { Tab, Tabs, TabsOf } from './tabs.ts'
export type { PageTasks } from './tasks.ts'
export type { AcceptTo, IncomingBatch } from './unsorted.ts'
