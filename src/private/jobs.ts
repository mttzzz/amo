import { z } from '#zod'

import { readBody } from '../answers.ts'
import type { Directory } from '../directory.ts'
import { AmoError, type Fault } from '../errors.ts'
import { encodeFields, type FieldInputs, type WriteOptions } from '../fields.ts'
import { Draft } from '../inputs.ts'
import { pagesOf } from '../pages.ts'
import { afterWrite, checked, checkId } from '../requests.ts'
import { softObject } from '../shapes/soft.ts'
import type { Parts, Scalar, Transport } from '../transport.ts'
import { readPeople } from './account.ts'
import { cardsById, idOnly, type Listed } from './cards.ts'
import { holds, isJobField, jobValues } from './job-fields.ts'
import { awaitJob, type JobStatus, jobStatus, type WaitOptions } from './job.ts'
import { startedJob } from './shapes.ts'

/* MANY CARDS AT ONCE, IN THE BACKGROUND: what amo's page does with the ticked rows of a list, or with all that its filter
   takes. A job is «done» also when nothing was changed, so the cards named are read again afterwards. Never type 8 of this
   address: it writes to people. */

/* The stages every pipeline closes its deals in. */
const WON = 142
const LOST = 143
const SET = 'POST /ajax/v1/multiactions/set'
const COUNT = 'POST /ajax/leads/list/'
const ENTITY: Readonly<Record<Listed, number>> = { contacts: 1, leads: 2, companies: 3, tasks: 4 }
const ACTION = { responsible: 1, stage: 3, remove: 4, tags: 7, fields: 15 } as const
/* A form of 1501 ids was taken whole; what stands past that nobody has tried. */
const MOST = 1500

export type Cards = 'leads' | 'contacts' | 'companies'

/** amo's filter of the list of deals. Only these obey: what it does not know it ignores, and the job takes everybody. So
 *  a **job** needs `statuses` or `responsible_user_id`, which the official list can check, and is not started when the
 *  page counts more deals than that list has. **The deals among the incoming requests are deals too**: a job that moves,
 *  gives away or removes them accepts or declines the requests. */
export interface LeadFilter {
  /** The stages the deals stand in. Without them only the **open** deals are taken, by a job and by `count`. */
  statuses?: readonly { pipeline_id: number; status_id: number }[]
  responsible_user_id?: number | readonly number[]
  /** Deals that bear any of these tags, by their ids. */
  tags?: readonly number[]
}

/** The cards by their ids, or (deals only) all that a filter takes. */
export type JobTarget = readonly number[] | { filter: LeadFilter }

export interface JobOutcome extends JobStatus {
  /** Of the ids named: those whose card does not show the change. Empty for a job by a filter, whose cards amo does not
   *  name. */
  unchanged: number[]
}

export interface Job {
  readonly id: number
  /** `null`: amo does not know it any more. */
  status: () => Promise<JobStatus | null>
  /** Until the job is over, then the cards named are read again. A job amo calls failed, with nothing done, is `invalid`
   *  (an id that is not there, a name of nothing); one by a filter that takes nobody may end so too, with `total` 0. */
  wait: (options?: WaitOptions) => Promise<JobOutcome>
}

export interface StageMove {
  pipeline_id: number
  status_id: number
  /** Close the open tasks of the deals. `false` by default. */
  close_tasks?: boolean
  /** Why it is lost, with the stage 143. */
  loss_reason_id?: number
}

export interface TagChange {
  add?: readonly string[]
  remove?: readonly string[]
}

/** Every method starts a job and resolves with it at once; `null`: nobody was named, or nothing to change, and nothing was
 *  sent. A job of deals among the incoming requests that moves or gives them away **accepts the requests**. */
export interface Jobs {
  stage: (target: JobTarget, to: StageMove) => Promise<Job | null>
  responsible: (what: Listed, target: JobTarget, userId: number) => Promise<Job | null>
  /** Adds and takes off tags; the others stay. */
  tags: (what: Cards, target: JobTarget, change: TagChange) => Promise<Job | null>
  /** Texts, links, numbers, dates, a checkbox and lists of options; `null` clears. Phones, addresses by parts, files and
   *  the rest a job cannot write: `invalid`. */
  fields: (what: Cards, target: JobTarget, fields: FieldInputs, options?: WriteOptions) => Promise<Job | null>
  /** Deals, contacts and companies go to the bin, tasks for good. */
  remove: (what: Listed, target: JobTarget) => Promise<Job | null>
  /** How many deals the filter takes, as amo's list counts them. */
  count: (filter: LeadFilter) => Promise<number>
  /** The state of a job started before. */
  get: (jobId: number) => Promise<JobStatus | null>
}

const id = z.int().positive()
const someIds = z.array(id).readonly()
const filterShape = z.strictObject({
  statuses: z
    .array(z.strictObject({ pipeline_id: id, status_id: id }))
    .readonly()
    .optional(),
  responsible_user_id: z.union([id, someIds]).optional(),
  tags: someIds.optional(),
})
const tagShape = z.strictObject({ add: z.array(z.string()).optional(), remove: z.array(z.string()).optional() })
const stageShape = z.strictObject({
  pipeline_id: id,
  status_id: id,
  close_tasks: z.boolean().optional(),
  loss_reason_id: id.optional(),
})
/* amo takes a reason only with a lost deal, and passes over it elsewhere. */
const stageMoveShape = stageShape.refine((to) => to.loss_reason_id === undefined || to.status_id === 143, {
  path: ['loss_reason_id'],
})

const cardShape = softObject({
  id,
  responsible_user_id: z.int(),
  status_id: z.int().optional(),
  pipeline_id: z.int().optional(),
  loss_reason_id: z.int().nullish(),
  custom_fields_values: z
    .array(
      softObject({
        field_id: z.int(),
        values: z.array(softObject({ value: z.unknown(), enum_id: z.int().nullish() })),
      }),
    )
    .nullish(),
  _embedded: softObject({ tags: z.array(softObject({ id: z.int(), name: z.string() })).nullish() }).optional(),
})
type CardRead = z.infer<typeof cardShape>

type Form = Record<string, Scalar | readonly Scalar[]>

const isList = (target: JobTarget): target is readonly number[] => Array.isArray(target)

/** `data` as a form of PHP: `[data][custom_fields_values][0][id]`; a list of numbers is one key repeated. */
function fill(form: Form, key: string, value: unknown): void {
  if (Array.isArray(value)) {
    if (value.every((item) => typeof item !== 'object')) form[`${key}[]`] = value.map(Number)
    else for (const [index, item] of value.entries()) fill(form, `${key}[${index}]`, item)
  } else if (typeof value === 'object' && value !== null) {
    for (const [inner, item] of Object.entries(value)) fill(form, `${key}[${inner}]`, item)
  } else form[key] = typeof value === 'number' ? value : String(value)
}

/** The keys of amo's filter of deals. `null`: a list of nothing, which takes nobody (amo would leave it out). */
function filterForm(operation: string, input: LeadFilter): Form | null {
  const { statuses, responsible_user_id, tags } = checked(operation, filterShape, input)
  const users = responsible_user_id === undefined ? undefined : [responsible_user_id].flat()
  if ([statuses, users, tags].some((list) => list?.length === 0)) return null
  const form: Form = {}
  for (const pipeline of new Set(statuses?.map(({ pipeline_id }) => pipeline_id))) {
    const stages = statuses?.filter(({ pipeline_id }) => pipeline_id === pipeline) ?? []
    form[`filter[pipe][${pipeline}][]`] = stages.map(({ status_id }) => status_id)
  }
  if (users) form['filter[main_user][]'] = users
  if (tags) Object.assign(form, { 'filter[tags][]': tags, 'filter[tags_logic]': 'or' })
  /* Without a word the job would take every deal of the account. */
  if (Object.keys(form).length === 0) {
    throw new AmoError('invalid', { operation, faults: [{ path: 'filter', code: 'empty' }] })
  }
  return form
}

export function createJobs(transport: Transport, directory: Directory): Jobs {
  /* The ids that do not show what was asked, `shows` says it of a card. */
  const unchanged =
    (what: Listed, shows: (card: CardRead) => boolean) =>
    async (ids: readonly number[]): Promise<number[]> => {
      const cards = await cardsById(transport, what, ids, cardShape)
      return ids.filter((card) => {
        const read = cards.get(card)
        return !read || !shows(read)
      })
    }

  function jobOf(
    jobId: number,
    ids: readonly number[] | null,
    check: (of: readonly number[]) => Promise<number[]>,
    { most, left = [] }: { most?: number; left?: readonly number[] },
  ): Job {
    return {
      id: jobId,
      status: () => jobStatus(transport, jobId),
      async wait(options) {
        const status = await afterWrite(SET, () => awaitJob(transport, jobId, options))
        if (status.state === 'failed' && (ids || status.total > 0)) {
          /* amo says no more of a failed job than that it failed, and counts every card it went through: the cards
             themselves tell whether any of them was changed. */
          const isUntouched = ids
            ? (await afterWrite(SET, () => check(ids))).length === ids.length
            : status.processed === 0
          const kind = isUntouched ? 'invalid' : 'unknown_outcome'
          throw new AmoError(kind, { operation: SET, faults: [{ path: 'job', code: 'failed' }] })
        }
        if (most !== undefined && status.total > most) {
          const faults = [{ path: 'filter', code: 'more_than_asked' }]
          throw new AmoError('unknown_outcome', { operation: SET, faults })
        }
        return { ...status, unchanged: ids ? [...(await afterWrite(SET, () => check(ids))), ...left] : [] }
      },
    }
  }

  async function count(input: LeadFilter): Promise<number> {
    const form = filterForm(COUNT, input)
    if (!form) return 0
    const parts: Parts = { query: { only_count: 'Y' }, form: { useFilter: 'y', ...form }, isRead: true }
    return readBody(softObject({ count: z.int() }), COUNT, await transport.send(COUNT, parts)).count
  }

  /* How many deals the official list has under the conditions of the filter: what it cannot ask for (tags, and, without
     a stage, only the open ones) is chosen here. */
  async function official({ statuses, responsible_user_id, tags }: LeadFilter): Promise<number> {
    const users = responsible_user_id === undefined ? undefined : [responsible_user_id].flat()
    const query: Record<string, Scalar | readonly Scalar[]> = {}
    for (const [index, { pipeline_id, status_id }] of (statuses ?? []).entries()) {
      query[`filter[statuses][${index}][pipeline_id]`] = pipeline_id
      query[`filter[statuses][${index}][status_id]`] = status_id
    }
    if (users) query['filter[responsible_user_id][]'] = users
    const request = {
      operation: 'GET /api/v4/leads',
      key: 'leads',
      shape: cardShape,
      parts: { query },
      fits: (card: CardRead): boolean =>
        (!users || users.includes(card.responsible_user_id)) &&
        (!statuses || statuses.some((one) => one.status_id === card.status_id && one.pipeline_id === card.pipeline_id)),
    }
    let found = 0
    const takes = (card: CardRead): boolean =>
      (statuses !== undefined || (card.status_id !== WON && card.status_id !== LOST)) &&
      (tags === undefined || (card._embedded?.tags ?? []).some((tag) => tags.includes(tag.id)))
    for await (const { items, rejected } of pagesOf(transport, request)) {
      found += items.filter(takes).length + rejected.length
    }
    return found
  }

  /* A filter amo would drop a condition of takes more than was asked for, «every open deal» at the worst. */
  async function checkedFilter(filter: LeadFilter): Promise<number | null> {
    const { statuses, responsible_user_id } = filter
    if (statuses === undefined && responsible_user_id === undefined) {
      throw new AmoError('invalid', { operation: SET, faults: [{ path: 'filter', code: 'needs_stage_or_person' }] })
    }
    for (const { pipeline_id, status_id } of statuses ?? []) {
      // oxlint-disable-next-line no-await-in-loop -- the dictionary is remembered
      if (!(await directory.stage(pipeline_id, status_id))) {
        const faults = [{ path: 'filter.statuses', code: 'not_found' }]
        throw new AmoError('not_found', { operation: SET, faults })
      }
    }
    /* Somebody switched off may still have deals to hand over: the dictionary of people knows him. */
    for (const user of responsible_user_id === undefined ? [] : [responsible_user_id].flat()) {
      // oxlint-disable-next-line no-await-in-loop -- the dictionary is remembered
      if (!(await directory.person(user))) {
        const faults = [{ path: 'filter.responsible_user_id', code: 'not_found' }]
        throw new AmoError('not_found', { operation: SET, faults })
      }
    }
    const taken = await count(filter)
    const most = await official(filter)
    /* More than asked is a condition amo has dropped; nobody where the list has deals is a count that does not hold. */
    if (taken > most || (taken === 0 && most > 0)) {
      throw new AmoError('invalid', { operation: SET, faults: [{ path: 'filter', code: 'not_obeyed' }] })
    }
    return taken === 0 ? null : most
  }

  async function start(
    what: Listed,
    action: number,
    data: unknown,
    target: JobTarget,
    check: (of: readonly number[]) => Promise<number[]>,
  ): Promise<Job | null> {
    const base = 'request[multiactions][add][0]'
    const form: Form = { [`${base}[entity_type]`]: ENTITY[what], [`${base}[multiaction_type]`]: action }
    fill(form, `${base}[data]`, data)
    let ids: number[] | null = null
    const limits: { most?: number; left?: readonly number[] } = {}
    /* Not `'filter' in target`: a list has a `filter` of its own. */
    if (!isList(target)) {
      if (what !== 'leads') {
        throw new AmoError('invalid', { operation: SET, faults: [{ path: 'filter', code: 'deals_only' }] })
      }
      const filter = filterForm(SET, target.filter)
      if (!filter) return null
      const most = await checkedFilter(target.filter)
      if (most === null) return null
      limits.most = most
      /* The keys of the list's own request, one level down. */
      for (const [key, value] of Object.entries(filter))
        form[`${base}[filter][filter]${key.slice('filter'.length)}`] = value
      Object.assign(form, { [`${base}[filter][useFilter]`]: 'y', [`${base}[term]`]: '' })
    } else {
      for (const card of target) checkId(SET, card, 'ids')
      ids = [...new Set(target)]
      if (ids.length === 0) return null
      if (ids.length > MOST) {
        throw new AmoError('invalid', { operation: SET, faults: [{ path: 'ids', code: 'too_many', max: MOST }] })
      }
      /* To amo contacts and companies are one table: a job over contacts would take a company of that id. */
      if (what === 'contacts' || what === 'companies') {
        const there = await cardsById(transport, what, ids, idOnly)
        if (action !== ACTION.remove) limits.left = ids.filter((card) => !there.has(card))
        ids = ids.filter((card) => there.has(card))
        if (ids.length === 0) return null
      }
      form[`${base}[ids][]`] = ids
    }
    return jobOf(startedJob(SET, await transport.send(SET, { form })), ids, check, limits)
  }

  return {
    async stage(target, to) {
      const { pipeline_id, status_id, close_tasks = false, loss_reason_id } = checked(SET, stageMoveShape, to)
      /* amo calls the job failed and does not say why. */
      if (!(await directory.stage(pipeline_id, status_id))) {
        throw new AmoError('not_found', { operation: SET, faults: [{ path: 'status_id', code: 'not_found' }] })
      }
      const data = {
        STATUS_ID: status_id,
        PIPELINE_ID: pipeline_id,
        close_tasks: close_tasks ? 1 : 0,
        ...(loss_reason_id !== undefined && { LOSS_REASON_ID: loss_reason_id }),
      }
      const moved = (card: CardRead): boolean =>
        card.status_id === status_id &&
        card.pipeline_id === pipeline_id &&
        (loss_reason_id === undefined || card.loss_reason_id === loss_reason_id)
      return start('leads', ACTION.stage, data, target, unchanged('leads', moved))
    },
    async responsible(what, target, userId) {
      checkId(SET, userId, 'responsible_user_id')
      if (!(await readPeople(transport)).some((person) => person.id === userId)) {
        const faults = [{ path: 'responsible_user_id', code: 'not_found' }]
        throw new AmoError('not_found', { operation: SET, faults })
      }
      const given = (card: CardRead): boolean => card.responsible_user_id === userId
      return start(what, ACTION.responsible, { responsible_user_id: userId }, target, unchanged(what, given))
    },
    async tags(what, target, change) {
      const { add = [], remove = [] } = checked(SET, tagShape, change)
      const draft = new Draft(SET)
      const added = draft.tags(add, 'add')
      const removed = draft.tags(remove, 'remove')
      draft.finish()
      if (added.length + removed.length === 0) return null
      const data = { tags: [...added, ...removed.map((tag) => ({ ...tag, deleted: true }))] }
      const tagged = (card: CardRead): boolean => {
        /* amo may hold a tag in another case than it was named. */
        const have = new Set(card._embedded?.tags?.map(({ name }) => name.toLowerCase()))
        const isThere = ({ name }: { name: string }): boolean => have.has(name.toLowerCase())
        return added.every(isThere) && !removed.some(isThere)
      }
      return start(what, ACTION.tags, data, target, unchanged(what, tagged))
    },
    async fields(what, target, inputs, options) {
      /* A job does not refuse a field or an option that has been removed: it passes over it and calls itself done. So
         it goes by the lists as they are now, not as remembered. */
      await directory.forget('fields', what)
      const faults: Fault[] = [...(await directory.check(what, inputs, options)).problems]
      const known = await directory.fields(what)
      const { encoded } = encodeFields(known, inputs, options)
      const values = encoded.map(({ field_id, values: written }) => {
        const field = known.find((one) => one.id === field_id)
        if (!field || !isJobField(field))
          faults.push({ path: `fields.${field_id}`, code: 'not_in_job', ...(field && { name: field.name }) })
        return { field, written }
      })
      if (faults.length > 0) throw new AmoError('invalid', { operation: SET, faults })
      if (values.length === 0) return null
      const data = {
        custom_fields_values: values.flatMap(({ field, written }) =>
          field ? [{ id: field.id, values: jobValues(field, written) }] : [],
        ),
      }
      const filled = (card: CardRead): boolean =>
        values.every(({ field, written }) => {
          const read = card.custom_fields_values?.find(({ field_id }) => field_id === field?.id)
          return field !== undefined && holds(field, written, read?.values)
        })
      return start(what, ACTION.fields, data, target, unchanged(what, filled))
    },
    async remove(what, target) {
      const present = async (ids: readonly number[]): Promise<number[]> => [
        ...(await cardsById(transport, what, ids, cardShape.pick({ id: true }))).keys(),
      ]
      return start(what, ACTION.remove, { data: { ACTION: 'DELETE' } }, target, present)
    },
    count,
    get: (jobId) => jobStatus(transport, jobId),
  }
}
