import { z } from '#zod'

import { readBody } from './answers.ts'
import { bounded, pagesByIds } from './by-ids.ts'
import { AmoError, isAmoError } from './errors.ts'
import type { WriteOptions } from './fields.ts'
import { Draft, seconds, TASK_LIMIT } from './inputs.ts'
import { inRange, type Page, pagesOf, rangeQuery, type TimeRange } from './pages.ts'
import { type Changed, changeMany, checkId, getOne, saysNothing, writeMany, writeOne } from './requests.ts'
import { type Task, taskShape } from './shapes/task.ts'
import { sleep } from './time.ts'
import type { Transport } from './transport.ts'

/* TASKS. A task may hang on a card or on nothing. There is no official way to delete one (`/private`). */

/** What a task may hang on. `customers` only where the account sells to buyers. */
export type TaskEntity = 'leads' | 'contacts' | 'companies' | 'customers'

const id = z.int().positive()
const entity = z.enum(['leads', 'contacts', 'companies', 'customers'])
/* A result completes the task, whatever else is said, so «not done» beside one would be a lie. */
const result = z.strictObject({ text: z.string().min(1) })

const common = {
  text: z.string().min(1),
  /** Seconds: the term. */
  complete_till: seconds,
  /** 1 «Follow-up», 2 «Meeting», others are the account's own. One of another integration is refused. */
  task_type_id: id,
  responsible_user_id: id,
  /** Seconds, how long it takes. */
  duration: z.int().nonnegative(),
  is_completed: z.boolean(),
  /** Text of the result; it completes the task. */
  result,
  created_by: z.int().nonnegative(),
  updated_by: z.int().nonnegative(),
  created_at: seconds,
  /* Both or neither: amo takes one alone, and then the card is not the one that was meant, or nothing changes. */
  entity_type: entity,
  entity_id: id,
}

const taskInput = z
  .strictObject({ ...common })
  .partial()
  .required({ text: true, complete_till: true })
/* A change keeps `updated_at`; a creation amo gives the moment of its own. */
const changeable = { ...common, updated_at: seconds }
const taskChange = z.strictObject(changeable).partial()
const changeWithId = z.strictObject(changeable).partial().extend({ id })

/* The card of a task is named by both its halves or by neither: `check` says so to whoever is not held by the types. */
type TaskCard = { entity_type: TaskEntity; entity_id: number } | { entity_type?: never; entity_id?: never }
export type TaskInput = Omit<z.input<typeof taskInput>, keyof TaskCard> & TaskCard
export type TaskChange = Omit<z.input<typeof taskChange>, keyof TaskCard> & TaskCard

export interface TaskOptions {
  /** More than 250 are asked in parts when the order is by id, else `too_many`. */
  id?: readonly number[]
  entity_type?: TaskEntity
  /** The cards, of the kind `entity_type` names: it has to be named, for amo would take a card of any kind. 250 at most. */
  entity_id?: readonly number[]
  is_completed?: boolean
  /** **For a person who is not in the account amo ignores the filter and gives everybody's tasks**: the page fails
   *  (`filter_ignored`). */
  responsible_user_id?: number | readonly number[]
  /** A type amo does not know refuses the whole request (`invalid` at `filter.task_type`). */
  task_type?: readonly number[]
  created_by?: number | readonly number[]
  /** Seconds, both ends included. */
  updated?: TimeRange
  /** The term, seconds, both ends included. */
  complete_till?: TimeRange
  /** `id` by default. amo takes one order: rows of one moment may be lost or told twice at the seam of two pages by
   *  another; `/walk` reads them all. */
  order?: 'id' | 'created_at' | 'complete_till'
  /** `asc` by default. */
  direction?: 'asc' | 'desc'
  /** 250 by default, amo gives no more. */
  limit?: number
  /** This page alone, by one request: for whoever keeps his place himself. It comes also when nothing on it is what was
   *  asked (`count` tells how many there were), an empty one does not. */
  page?: number
}

export interface TaskWritten {
  id: number
  updated_at: number
}

export interface Tasks {
  /** `null`: there is none with this id. */
  get: (id: number) => Promise<Task | null>
  /** A task of a card that is not there is `not_found`. */
  create: (input: TaskInput, options?: WriteOptions) => Promise<{ id: number }>
  /** All of them or none, in the order of the input. */
  createMany: (inputs: readonly TaskInput[], options?: WriteOptions) => Promise<{ id: number }[]>
  /** Changes what is named; `null`: that was nothing, and nothing was sent. **amo does not check the card a task is moved
   *  to.** A missing task is `not_found`. */
  update: (id: number, change: TaskChange, options?: WriteOptions) => Promise<TaskWritten | null>
  /** `missing`: there is no task with this id, the others are written. A wrong value writes none; one id twice is refused. */
  updateMany: (changes: readonly (TaskChange & { id: number })[], options?: WriteOptions) => Promise<Changed[]>
  /** Done, with the result if there is one. **On a task that is done it replaces the result a person has written.** */
  complete: (id: number, text?: string, options?: WriteOptions) => Promise<TaskWritten>
  /** Open again; the result is gone. */
  reopen: (id: number) => Promise<TaskWritten>
  /** A change that takes a task out of the filter shifts the pages, and others are passed over: **collect the ids first,
   *  then change**. */
  pages: (options?: TaskOptions) => AsyncGenerator<Page<Task>, void, void>
}

const ADD = 'POST /api/v4/tasks'
const LIST = 'GET /api/v4/tasks'
const GET = 'GET /api/v4/tasks/{id}'
const EDIT = 'PATCH /api/v4/tasks'
const EDIT_ONE = 'PATCH /api/v4/tasks/{id}'

const added = z.object({ id })
const addedOne = z.object({ _embedded: z.object({ tasks: z.tuple([added]) }) })
const written = z.object({ id, updated_at: z.int() })

type Fields = z.output<typeof taskChange>

/* What no shape of one field says: a card by both its halves, and a result that is no «not done». */
function check(operation: string, at: string, task: Fields): void {
  const faults = []
  if ((task.entity_type === undefined) !== (task.entity_id === undefined))
    faults.push({ path: `${at}${task.entity_type === undefined ? 'entity_type' : 'entity_id'}`, code: 'missing' })
  if (task.result && task.is_completed === false) faults.push({ path: `${at}result`, code: 'not_completed' })
  if (faults.length > 0) throw new AmoError('invalid', { operation, faults })
}

/* Tasks in their shape, their texts cleaned; every fault of a shape is told at once. */
function drafted<T extends Fields>(
  operation: string,
  shape: z.ZodType<T>,
  inputs: readonly unknown[],
  options: WriteOptions | undefined,
): T[] {
  const draft = new Draft(operation, options)
  const tasks = inputs.flatMap((input, index) => {
    const at = inputs.length === 1 ? '' : `${index}.`
    const task = draft.read(shape, input, at)
    if (!task) return []
    return [
      {
        ...task,
        ...(task.text !== undefined && { text: draft.text(task.text, TASK_LIMIT, `${at}text`) }),
        ...(task.result && { result: { text: draft.text(task.result.text, TASK_LIMIT, `${at}result.text`) } }),
      },
    ]
  })
  draft.finish()
  for (const [index, task] of tasks.entries()) check(operation, inputs.length === 1 ? '' : `${index}.`, task)
  return tasks
}

/* A result for a task done within this very second amo refuses («Task not modified») and writes nothing of it; a second
   later it takes it. */
const NEXT_SECOND_MS = 1100

const isSame = (error: unknown) =>
  isAmoError(error, 'invalid') && error.faults.some(({ code }) => code === 'not_modified')

/* The body of a change of one task, every fault of it told. */
function edited(taskId: number, change: TaskChange, options: WriteOptions | undefined): Fields {
  checkId(EDIT_ONE, taskId)
  const [body = {}] = drafted(EDIT_ONE, taskChange, [change], options)
  return body
}

export function createTasks(transport: Transport): Tasks {
  async function write(taskId: number, body: object): Promise<TaskWritten> {
    const once = () => writeOne(transport, EDIT_ONE, written, { path: { id: taskId }, body })
    try {
      return await once()
    } catch (error) {
      if (!isSame(error)) throw error
      await sleep(NEXT_SECOND_MS)
      return once()
    }
  }

  async function changeSeveral(body: z.output<typeof changeWithId>[]): Promise<Changed[]> {
    try {
      return await changeMany(transport, EDIT, { key: 'tasks', body })
    } catch (error) {
      /* When none of them is there amo says so of all at once, naming none; so only a refusal does. */
      if (!isAmoError(error, 'not_found') || error.status !== 400 || error.faults.length > 0) throw error
      return body.map(({ id: taskId, ...change }) => ({
        id: taskId,
        outcome: saysNothing(change) ? 'nothing' : 'missing',
        updated_at: null,
      }))
    }
  }

  const listed = ({
    id: ids,
    entity_type,
    entity_id,
    is_completed,
    responsible_user_id,
    task_type,
    created_by,
    updated,
    complete_till,
    order = 'id',
    direction = 'asc',
    limit,
    page,
  }: TaskOptions) => {
    const responsible = responsible_user_id === undefined ? undefined : [responsible_user_id].flat()
    const authors = created_by === undefined ? undefined : [created_by].flat()
    return pagesOf(transport, {
      operation: LIST,
      key: 'tasks',
      shape: taskShape,
      parts: {
        query: {
          'filter[id][]': ids,
          'filter[entity_type]': entity_type,
          'filter[entity_id][]': entity_id,
          'filter[is_completed]': is_completed === undefined ? undefined : Number(is_completed),
          'filter[responsible_user_id][]': responsible,
          'filter[task_type][]': task_type,
          'filter[created_by][]': authors,
          ...rangeQuery(LIST, 'updated_at', bounded(updated)),
          ...rangeQuery(LIST, 'complete_till', bounded(complete_till)),
          [`order[${order}]`]: direction,
        },
      },
      limit,
      page,
      fits: (task, slack) =>
        (ids?.includes(task.id) ?? true) &&
        (entity_type === undefined || task.entity_type === entity_type) &&
        (entity_id?.includes(task.entity_id ?? 0) ?? true) &&
        (is_completed ?? task.is_completed) === task.is_completed &&
        (responsible?.includes(task.responsible_user_id) ?? true) &&
        (task_type?.includes(task.task_type_id ?? 0) ?? true) &&
        (authors?.includes(task.created_by ?? -1) ?? true) &&
        inRange(task.updated_at, updated, slack) &&
        inRange(task.complete_till, complete_till, slack),
    })
  }

  return {
    async get(taskId) {
      checkId(GET, taskId)
      return getOne(transport, GET, taskShape, { path: { id: taskId } })
    },
    async create(input, options) {
      const body = drafted(ADD, taskInput, [input], options)
      return readBody(addedOne, ADD, await transport.send(ADD, { body }))._embedded.tasks[0]
    },
    async createMany(inputs, options) {
      const body = drafted(ADD, taskInput, inputs, options)
      return writeMany(transport, ADD, { key: 'tasks', shape: added, body })
    },
    async update(taskId, change, options) {
      const body = edited(taskId, change, options)
      return saysNothing(body) ? null : write(taskId, body)
    },
    async updateMany(changes, options) {
      const body = drafted(EDIT, changeWithId, changes, options)
      const told = await changeSeveral(body)
      /* One result «not modified» and amo writes the others, but does not say which of them are there. */
      const isRefused = (change: (typeof body)[number], index: number) =>
        change.result !== undefined && told[index]?.outcome === 'refused'
      if (!body.some(isRefused)) return told
      await sleep(NEXT_SECOND_MS)
      const open = new Set(
        told.flatMap(({ id: taskId, outcome }) => (outcome === 'refused' || outcome === 'unknown' ? [taskId] : [])),
      )
      const second = await changeSeveral(body.filter((change) => open.has(change.id)))
      return told.map((one) => second.find((other) => other.id === one.id) ?? one)
    },
    async complete(taskId, text, options) {
      const change = { is_completed: true, ...(text !== undefined && { result: { text } }) }
      return write(taskId, edited(taskId, change, options))
    },
    async reopen(taskId) {
      return write(taskId, edited(taskId, { is_completed: false }, undefined))
    },
    pages(options = {}) {
      if (options.entity_id && options.entity_type === undefined)
        throw new AmoError('invalid', { operation: LIST, faults: [{ path: 'entity_type', code: 'missing' }] })
      return pagesByIds(LIST, options, (options.order ?? 'id') === 'id', listed)
    },
  }
}
