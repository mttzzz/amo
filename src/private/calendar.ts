import { z } from '#zod'

import { readBody } from '../answers.ts'
import { AmoError } from '../errors.ts'
import type { Page } from '../pages.ts'
import { checked } from '../requests.ts'
import type { Scalar, Transport } from '../transport.ts'
import { readPeople } from './account.ts'
import { cardsById } from './cards.ts'
import { momentReader } from './moments.ts'
import { idShape, mapOf, unescaped } from './shapes.ts'

/* THE CALENDAR OF THE PAGE'S TASKS: a day's tasks with the names of their cards and people in one answer. It takes one
   day (several come as the first one, a week in pieces of each half hour), and no more than 1000 tasks of it. */

const DAY = 'POST /ajax/todo/calendar/day/'
const ACCOUNT = 'GET /api/v4/account'

export interface CalendarTask {
  id: number
  /** Seconds. */
  complete_till: number
  duration: number
  text: string
  task_type_id: number
  is_completed: boolean
  responsible: { id: number; name: string }
  /** The card it stands on; `null`: on none. */
  entity: { type: 'leads' | 'contacts' | 'companies' | 'customers'; id: number; name: string } | null
}

export interface CalendarDay extends Page<CalendarTask> {
  /** `2026-12-31`, by the clock of the account. */
  day: string
}

export interface CalendarOptions {
  /** The first day, `2026-12-31`, and the last, the same one by default. */
  from: string
  to?: string
  responsible_user_id?: number | readonly number[]
  task_type_id?: number | readonly number[]
  /** Only the tasks of deals that stand in these stages. */
  statuses?: readonly { pipeline_id: number; status_id: number }[]
  /** `false` by default: the open ones. */
  is_completed?: boolean | 'any'
}

const id = z.int().positive()
const some = z.union([id, z.array(id).readonly()]).optional()
const day = z.iso.date()
const optionsShape = z.strictObject({
  from: day,
  to: day.optional(),
  responsible_user_id: some,
  task_type_id: some,
  statuses: z
    .array(z.strictObject({ pipeline_id: id, status_id: id }))
    .readonly()
    .optional(),
  is_completed: z.union([z.boolean(), z.literal('any')]).optional(),
})

const ENTITY_TYPES = { 1: 'contacts', 2: 'leads', 3: 'companies', 12: 'customers' } as const
const taskShape = z.object({
  id: idShape,
  /** `31.12.2026 17:30`, in the format and the zone of the account. */
  date: z.string(),
  duration: z.coerce.number().int(),
  params: z.object({
    type: z.coerce.number().int(),
    text: z.string(),
    /* amo's spelling. */
    complate: z.boolean(),
    main_user: z.object({ id: idShape, name: z.string().transform(unescaped) }),
  }),
  linked: z.union([
    z.object({
      id: idShape,
      name: z.string().transform(unescaped),
      element_type: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(12)]),
    }),
    z.tuple([]).transform(() => null),
  ]),
})
const answerShape = z.object({
  response: z.object({ items: z.array(z.unknown()), count_by_days: mapOf(z.int()) }),
})

const settingsShape = z.object({
  _embedded: z.object({ datetime_settings: z.object({ timezone: z.string(), date_pattern: z.string() }) }),
})
const typesShape = z.object({ _embedded: z.object({ task_types: z.array(z.object({ id: z.int() })) }) })

type Form = Record<string, Scalar | readonly Scalar[]>

/** What one request of a day is asked by. `null`: an empty list of somebody or something, which finds nothing. */
function formOf({ responsible_user_id, task_type_id, statuses, is_completed = false }: CalendarOptions): Form | null {
  const users = responsible_user_id === undefined ? undefined : [responsible_user_id].flat()
  const types = task_type_id === undefined ? undefined : [task_type_id].flat()
  if ([users, types, statuses].some((list) => list?.length === 0)) return null
  const form: Form = { useFilter: 'y' }
  form['filter[status][]'] = is_completed === 'any' ? ['uncompl', 'compl'] : [is_completed ? 'compl' : 'uncompl']
  if (users) form['filter[main_user][]'] = users
  if (types) form['filter[task_type][]'] = types
  for (const pipeline of new Set(statuses?.map(({ pipeline_id }) => pipeline_id))) {
    const stages = statuses?.filter(({ pipeline_id }) => pipeline_id === pipeline) ?? []
    form[`filter[pipe][${pipeline}][]`] = stages.map(({ status_id }) => status_id)
  }
  return form
}

const dealShape = z.looseObject({ id: z.int(), status_id: z.int(), pipeline_id: z.int() })

const among = (asked: number | readonly number[] | undefined, value: number): boolean =>
  asked === undefined || [asked].flat().includes(value)

function* daysFrom(from: string, to: string): Generator<string> {
  for (let at = Date.parse(from); at <= Date.parse(to); at += 86_400_000) yield new Date(at).toISOString().slice(0, 10)
}

export function createCalendar(transport: Transport): (options: CalendarOptions) => AsyncGenerator<CalendarDay> {
  /* What a day too large for one answer is asked in pieces by: its people, then the kinds of its tasks. */
  const PARTS = [
    { key: 'filter[main_user][]', all: async () => (await readPeople(transport)).map((person) => person.id) },
    {
      key: 'filter[task_type][]',
      all: async () => {
        const answer = await transport.send(ACCOUNT, { query: { with: 'task_types' } })
        return readBody(typesShape, ACCOUNT, answer)._embedded.task_types.map((type) => type.id)
      },
    },
  ]

  /** Every task of one day, or a failure: never a part of them. */
  async function whole(date: string, form: Form, depth = 0): Promise<unknown[]> {
    const answer = await transport.send(DAY, {
      form: { ...form, filter_date_from: date, filter_date_to: date },
      isRead: true,
    })
    const { items, count_by_days } = readBody(answerShape, DAY, answer).response
    const cut = new AmoError('unavailable', { operation: DAY, faults: [{ path: date, code: 'cut' }] })
    /* Rows without their count may be a part of the day. */
    const [year, month, dayOfMonth] = date.split('-')
    const count = count_by_days[`${dayOfMonth}-${month}-${year}`] ?? (items.length > 0 ? undefined : 0)
    if (count === undefined) throw cut
    if (items.length >= count) return items
    const part = PARTS[depth]
    if (!part) throw cut
    const named = form[part.key]
    const values = Array.isArray(named) ? named : await part.all()
    const found = new Map<string, unknown>()
    for (const value of values) {
      // oxlint-disable-next-line no-await-in-loop -- one piece after the other
      for (const item of await whole(date, { ...form, [part.key]: [value] }, depth + 1)) {
        found.set(String(readBody(taskShape.pick({ id: true }), DAY, { ...answer, body: item }).id), item)
      }
    }
    /* Somebody whose tasks no piece has asked for: a person switched off, a kind removed. */
    if (found.size < count) throw cut
    return [...found.values()]
  }

  return async function* calendar(input) {
    const options = checked(DAY, optionsShape, input)
    const form = formOf(options)
    const { from, to = from } = options
    if (to < from) throw new AmoError('invalid', { operation: DAY, faults: [{ path: 'to', code: 'before_from' }] })
    if (!form) return
    const answer = await transport.send(ACCOUNT, { query: { with: 'datetime_settings' } })
    const { timezone, date_pattern } = readBody(settingsShape, ACCOUNT, answer)._embedded.datetime_settings
    const momentOf = momentReader(date_pattern, timezone)
    const dayIn = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
    /* A task does not tell the stage of its deal: the deals are asked. */
    const standAsAsked = async (items: readonly CalendarTask[]): Promise<boolean> => {
      if (options.statuses === undefined) return true
      const ids = items.map((task) => task.entity!.id)
      const deals = await cardsById(transport, 'leads', ids, dealShape)
      return ids.every((dealId) => {
        const deal = deals.get(dealId)
        return options.statuses!.some(
          (one) => one.status_id === deal?.status_id && one.pipeline_id === deal.pipeline_id,
        )
      })
    }
    /* amo passes over what it does not understand and gives other days, or everybody's. */
    const isAsked = (date: string, task: CalendarTask): boolean =>
      dayIn.format(task.complete_till * 1000) === date &&
      among(options.responsible_user_id, task.responsible.id) &&
      among(options.task_type_id, task.task_type_id) &&
      (options.is_completed === 'any' || task.is_completed === (options.is_completed ?? false)) &&
      (options.statuses === undefined || task.entity?.type === 'leads')
    for (const date of daysFrom(from, to)) {
      const items: CalendarTask[] = []
      const rejected: unknown[] = []
      // oxlint-disable-next-line no-await-in-loop -- the next day is asked for when the caller has taken this one
      for (const element of await whole(date, form)) {
        const task = taskShape.safeParse(element).data
        const complete_till = task && momentOf(task.date)
        if (!task || complete_till === undefined || complete_till === null) {
          rejected.push(element)
          continue
        }
        const { params, linked } = task
        items.push({
          id: task.id,
          complete_till,
          duration: task.duration,
          text: params.text,
          task_type_id: params.type,
          is_completed: params.complate,
          responsible: params.main_user,
          entity: linked && { type: ENTITY_TYPES[linked.element_type], id: linked.id, name: linked.name },
        })
      }
      if (items.length === 0 && rejected.length > 0) {
        throw new AmoError('unavailable', { operation: DAY, faults: [{ path: 'response.items', code: 'unreadable' }] })
      }
      // oxlint-disable-next-line no-await-in-loop -- one day after the other
      if (!items.every((task) => isAsked(date, task)) || !(await standAsAsked(items))) {
        throw new AmoError('unavailable', { operation: DAY, faults: [{ path: date, code: 'filter_ignored' }] })
      }
      yield { day: date, items, rejected, count: items.length + rejected.length, hasNext: date < to }
    }
  }
}
