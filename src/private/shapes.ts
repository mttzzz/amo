import { z } from '#zod'

import { readBody } from '../answers.ts'
import { AmoError } from '../errors.ts'
import { softObject } from '../shapes/soft.ts'
import type { Answer } from '../transport.ts'

/** A list with keys. amo is PHP: an empty one comes as `[]`. */
export const mapOf = <T extends z.ZodType>(shape: T) =>
  z.union([z.record(z.string(), shape), z.tuple([]).transform((): Record<string, z.output<T>> => ({}))])

/** `"501"` or `501`. */
export const idShape = z.coerce.number().int().nonnegative()

const SIGNS: Readonly<Record<string, string>> = { quot: '"', lt: '<', gt: '>', amp: '&', '#039': "'" }

/** What the page shows as HTML comes with its signs written as entities. */
export const unescaped = (text: string): string =>
  text.replaceAll(/&(?<name>quot|lt|gt|amp|#039);/gu, (_, name: string) => SIGNS[name] ?? '')

/* Every address that leaves its work to the background answers so: the job it has made, or a number of its refusal. */
const startedShape = z.object({
  response: z.object({
    multiactions: z.object({
      set: z.object({
        errors: z.array(softObject({ code: z.union([z.int(), z.string()]) })),
        data: z.array(z.object({ job_id: idShape })),
      }),
    }),
  }),
})

/** The id of the job amo has started. A refusal comes behind a 200, or a 202, told by a number alone. */
export function startedJob(operation: string, answer: Answer): number {
  const { errors, data } = readBody(startedShape, operation, answer).response.multiactions.set
  const [job] = data
  if (job) return job.job_id
  const faults = errors.map(({ code }) => ({ path: '', code: `error_${code}` }))
  throw new AmoError(faults.length > 0 ? 'invalid' : 'unknown_outcome', { operation, status: answer.status, faults })
}
