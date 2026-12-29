import { z } from '#zod'

import { AmoError, type Fault } from './errors.ts'
import type { Answer } from './transport.ts'

/* READING AN ANSWER. Whatever is not what was asked for is a failure and never «nothing found». */

const listShape = z.object({
  _embedded: z.record(z.string(), z.unknown()),
  _links: z.object({ next: z.unknown().optional() }).optional(),
})

const nonsense = (operation: string, { status, isRead }: Answer, faults: Fault[]): AmoError =>
  new AmoError(isRead ? 'unavailable' : 'unknown_outcome', { operation, status, faults })

export const faultsOf = (error: z.ZodError): Fault[] =>
  error.issues.map((issue) => {
    /* A misspelt key is told by its name. */
    const names = issue.code === 'unrecognized_keys' ? [issue.keys.join()] : []
    return { path: [...issue.path, ...names].join('.'), code: issue.code }
  })

/** The body of the answer in the shape asked for. */
export function readBody<T>(shape: z.ZodType<T>, operation: string, answer: Answer): T {
  const parsed = shape.safeParse(answer.body)
  if (!parsed.success) throw nonsense(operation, answer, faultsOf(parsed.error))
  return parsed.data
}

export interface List {
  elements: unknown[]
  hasNext: boolean
}

/** The list `key` of the answer; `null` is 204, the only «nothing» amo gives without the list. */
export function readList(key: string, operation: string, answer: Answer): List {
  if (answer.body === null) return { elements: [], hasNext: false }
  const { _embedded, _links } = readBody(listShape, operation, answer)
  const elements = _embedded[key]
  if (!Array.isArray(elements)) throw nonsense(operation, answer, [{ path: `_embedded.${key}`, code: 'no_list' }])
  return { elements, hasNext: _links?.next !== undefined }
}

/** Every element, or a failure: for dictionaries, where a missing one would pass for a removed one. */
export function readAll<T>(shape: z.ZodType<T>, operation: string, answer: Answer, elements: unknown[]): T[] {
  return elements.map((element) => readBody(shape, operation, { ...answer, body: element }))
}
