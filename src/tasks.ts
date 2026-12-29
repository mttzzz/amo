import { z } from 'zod'

import { readBody } from './answers.ts'
import type { WriteOptions } from './fields.ts'
import { Draft, seconds, TASK_LIMIT } from './inputs.ts'
import { type Page, pagesOf } from './pages.ts'
import { type EntityType, type Task, taskShape } from './shapes.ts'
import type { Transport } from './transport.ts'

const taskInput = z.strictObject({
  text: z.string().min(1),
  /** Seconds. */
  complete_till: seconds,
  entity_type: z.enum(['leads', 'contacts', 'companies']).optional(),
  entity_id: z.int().positive().optional(),
  /** 1 a call, 2 a meeting, others are the account's own. */
  task_type_id: z.int().positive().optional(),
  responsible_user_id: z.int().positive().optional(),
  created_by: z.int().nonnegative().optional(),
  /** Seconds. */
  duration: z.int().nonnegative().optional(),
})
export type TaskInput = z.input<typeof taskInput>

export interface TaskOptions {
  entity_type: EntityType
  entity_id: readonly number[]
  is_completed?: boolean
}

export interface Tasks {
  create: (input: TaskInput, options?: WriteOptions) => Promise<{ id: number }>
  /** The tasks of these cards. */
  pages: (options: TaskOptions) => AsyncGenerator<Page<Task>, void, void>
}

const ADD = 'POST /api/v4/tasks'
const LIST = 'GET /api/v4/tasks'
const added = z.object({ _embedded: z.object({ tasks: z.tuple([z.object({ id: z.int().positive() })]) }) })

export function createTasks(transport: Transport): Tasks {
  return {
    async create(input, options) {
      const draft = new Draft(ADD, options)
      const task = draft.read(taskInput, input)
      const body = [task && { ...task, text: draft.text(task.text, TASK_LIMIT, 'text') }]
      draft.finish()
      return readBody(added, ADD, await transport.send(ADD, { body }))._embedded.tasks[0]
    },
    pages({ entity_type, entity_id, is_completed }) {
      const asked = new Set(entity_id)
      return pagesOf(transport, {
        operation: LIST,
        key: 'tasks',
        shape: taskShape,
        parts: {
          query: {
            'filter[entity_type]': entity_type,
            'filter[entity_id][]': entity_id,
            'filter[is_completed]': is_completed === undefined ? undefined : Number(is_completed),
            'order[id]': 'asc',
          },
        },
        fits: (task) =>
          asked.has(task.entity_id ?? 0) &&
          task.entity_type === entity_type &&
          (is_completed ?? task.is_completed) === task.is_completed,
      })
    },
  }
}
