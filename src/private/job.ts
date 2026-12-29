import { setTimeout as sleep } from 'node:timers/promises'

import { z } from 'zod'

import { readBody } from '../answers.ts'
import { AmoError } from '../errors.ts'
import type { Transport } from '../transport.ts'
import { idShape } from './shapes.ts'

/* WHAT AMO DOES IN THE BACKGROUND: a job is queued, runs and is done. Some stay queued for a quarter of a minute. */

const STATUS = 'GET /ajax/v1/multiactions/status'

export type JobState = 'queued' | 'running' | 'done' | 'failed'

export interface JobStatus {
  state: JobState
  /** Cards the job takes, and how many of them it has gone through: one it does not know is counted too. */
  total: number
  processed: number
  /** How many it could not do, by amo's reasons (`not_enough_rights`, `not_found`, `required_fields`); empty: none. */
  errors: Record<string, number>
}

const STATES: Readonly<Record<number, JobState>> = { 1: 'queued', 2: 'running', 3: 'done', 4: 'failed' }

const statusShape = z.object({
  response: z.object({
    multiactions: z.object({
      status: z.object({
        /* An id amo does not know: `{ code: 204 }`, and no `data`. */
        errors: z.array(z.looseObject({ code: z.union([z.int(), z.string()]) })).optional(),
        data: z
          .array(
            z.object({
              job_id: idShape,
              status: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
              total: z.int(),
              processed_count: z.int(),
              errors: z.array(z.object({ type: z.string(), count: z.int() })).optional(),
            }),
          )
          .optional(),
      }),
    }),
  }),
})

/** `null`: amo does not know the job. */
export async function jobStatus(transport: Transport, jobId: number): Promise<JobStatus | null> {
  const answer = await transport.send(STATUS, { query: { 'request[multiactions][status][0][job_id]': jobId } })
  const { errors, data } = readBody(statusShape, STATUS, answer).response.multiactions.status
  const job = data?.find(({ job_id }) => job_id === jobId)
  if (!job) {
    if (errors?.some(({ code }) => Number(code) === 204)) return null
    throw new AmoError('unavailable', {
      operation: STATUS,
      status: answer.status,
      faults: [{ path: 'data', code: 'no_job' }],
    })
  }
  const counted = (job.errors ?? []).filter(({ count }) => count > 0)
  return {
    state: STATES[job.status] ?? 'failed',
    total: job.total,
    processed: job.processed_count,
    errors: Object.fromEntries(counted.map(({ type, count }) => [type, count])),
  }
}

export interface WaitOptions {
  /** How long to wait for a job that is not over, 2 minutes by default. The client's `signal` ends the wait too. */
  timeoutMs?: number
}

const PAUSE_MS = 250
const PAUSE_MOST_MS = 3000

/** Until the job is over. One that is not after `timeoutMs` may still be done: `unknown_outcome`. */
export async function awaitJob(transport: Transport, jobId: number, options: WaitOptions = {}): Promise<JobStatus> {
  const { signal } = transport
  const deadline = performance.now() + (options.timeoutMs ?? 120_000)
  for (let pause = PAUSE_MS; ; pause = Math.min(pause * 1.5, PAUSE_MOST_MS)) {
    // oxlint-disable-next-line no-await-in-loop -- one question after the other until the job is over
    const status = await jobStatus(transport, jobId)
    if (status?.state === 'done' || status?.state === 'failed') return status
    if (!status || performance.now() >= deadline) {
      const faults = [{ path: 'job_id', code: status ? 'still_running' : 'unknown_job' }]
      throw new AmoError('unknown_outcome', { operation: STATUS, faults })
    }
    try {
      // oxlint-disable-next-line no-await-in-loop -- the pause between two questions
      await sleep(pause, undefined, { signal })
    } catch (error) {
      /* His own reason and not the timer's. */
      signal?.throwIfAborted()
      throw error
    }
  }
}
