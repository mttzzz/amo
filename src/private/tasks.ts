import { z } from '#zod'

import { readBody } from '../answers.ts'
import { afterWrite, checkId } from '../requests.ts'
import { softObject } from '../shapes/soft.ts'
import type { Transport } from '../transport.ts'
import { type CalendarDay, type CalendarOptions, createCalendar } from './calendar.ts'
import { cardsById, inTurn } from './cards.ts'
import type { Jobs } from './jobs.ts'
import type { Removable } from './remove.ts'

/* MANY TASKS AT ONCE, and the calendar of the page. */

const CLOSE = 'POST /ajax/todo/multiple/close/'
const REASSIGN = 'POST /ajax/v1/multiactions/set'
const AT_ONCE = 100
const REASSIGNED_AT_ONCE = 1500

export interface PageTasks {
  /** The tasks day by day, with the names of their cards and people: `for await (const { day, items } of …)`. A day of
   *  more than 1000 tasks is asked in pieces; one that cannot be had whole is `unavailable`. */
  calendar: (options: CalendarOptions) => AsyncGenerator<CalendarDay>
  /** Closes them without a word of result (`tasks.update` writes one). Resolves with the ids that are **not** closed: no
   *  right to them, or not there. */
  close: (ids: readonly number[]) => Promise<number[]>
  /** To another person, by a background job. Resolves with the ids that have not passed to him. */
  reassign: (ids: readonly number[], userId: number) => Promise<number[]>
  /** `remove('tasks', ids)`. */
  remove: (ids: readonly number[]) => Promise<number[]>
}

const closedShape = z.object({ status: z.enum(['success', 'fail']) })
const taskShape = softObject({ id: z.int().positive(), is_completed: z.boolean() })

export function createPageTasks(
  transport: Transport,
  jobs: Jobs,
  remove: (what: Removable, ids: readonly number[]) => Promise<number[]>,
): PageTasks {
  return {
    calendar: createCalendar(transport),
    async close(ids) {
      for (const id of ids) checkId(CLOSE, id, 'ids')
      const sent = [...new Set(ids)]
      if (sent.length === 0) return []
      await inTurn(CLOSE, sent, AT_ONCE, async (chunk) => {
        /* «fail» is also what amo says of tasks that are closed already. */
        readBody(closedShape, CLOSE, await transport.send(CLOSE, { form: { 'ID[]': chunk } }))
        return []
      })
      const tasks = await afterWrite(CLOSE, () => cardsById(transport, 'tasks', sent, taskShape))
      return sent.filter((id) => tasks.get(id)?.is_completed !== true)
    },
    reassign: (ids, userId) =>
      inTurn(REASSIGN, ids, REASSIGNED_AT_ONCE, async (chunk) => {
        const job = await jobs.responsible('tasks', chunk, userId)
        return job ? (await job.wait()).unchanged : []
      }),
    remove: (ids) => remove('tasks', ids),
  }
}
