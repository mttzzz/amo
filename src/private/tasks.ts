import { z } from 'zod'

import { readBody } from '../answers.ts'
import { checkId } from '../requests.ts'
import type { Transport } from '../transport.ts'
import { type CalendarDay, type CalendarOptions, createCalendar } from './calendar.ts'
import { cardsById, chunksOf } from './cards.ts'
import type { Jobs } from './jobs.ts'
import type { Removable } from './remove.ts'

/* MANY TASKS AT ONCE, and the calendar of the page. */

const CLOSE = 'POST /ajax/todo/multiple/close/'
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
const taskShape = z.looseObject({ id: z.int().positive(), is_completed: z.boolean() })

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
      for (const chunk of chunksOf(sent, AT_ONCE)) {
        // oxlint-disable-next-line no-await-in-loop -- one part after the other
        const answer = await transport.send(CLOSE, { form: { 'ID[]': chunk } })
        /* «fail» is also what amo says of tasks that are closed already. */
        readBody(closedShape, CLOSE, answer)
      }
      const tasks = await cardsById(transport, 'tasks', sent, taskShape)
      return sent.filter((id) => tasks.get(id)?.is_completed !== true)
    },
    async reassign(ids, userId) {
      const kept: number[] = []
      for (const chunk of chunksOf([...new Set(ids)], REASSIGNED_AT_ONCE)) {
        // oxlint-disable-next-line no-await-in-loop -- one job after the other
        const job = await jobs.responsible('tasks', chunk, userId)
        // oxlint-disable-next-line no-await-in-loop -- the next one begins when this one is over
        if (job) kept.push(...(await job.wait()).unchanged)
      }
      return kept
    },
    remove: (ids) => remove('tasks', ids),
  }
}
