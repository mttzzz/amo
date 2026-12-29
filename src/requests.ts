import { z } from 'zod'

import { faultsOf, readBody, readList } from './answers.ts'
import { AmoError, isAmoError } from './errors.ts'
import type { Parts, Transport } from './transport.ts'

/* WHAT MOST METHODS OF AMO ARE: one thing by its id, several new ones, a change. A section of the API is made of these, of
   `pagesOf` for its lists, and of its own shapes. */

export function checkId(operation: string, id: number, path = 'id'): void {
  /* `GET /leads/0` answers with the list of all deals. */
  if (Number.isSafeInteger(id) && id > 0) return
  throw new AmoError('invalid', { operation, faults: [{ path, code: 'wrong_kind' }] })
}

/** What a write takes, in its shape. amo swallows a key it does not know in silence, so the shapes are strict. */
export function checked<T>(operation: string, shape: z.ZodType<T>, input: unknown): T {
  const { success, data, error } = shape.safeParse(input)
  if (!success) throw new AmoError('invalid', { operation, faults: faultsOf(error) })
  return data
}

/** A thing by its id. `null`: there is none; some methods of amo say so by 204, some by 404. */
export async function getOne<T>(
  transport: Transport,
  operation: string,
  shape: z.ZodType<T>,
  parts: Parts,
): Promise<T | null> {
  try {
    const answer = await transport.send(operation, parts)
    return answer.body === null ? null : readBody(shape, operation, answer)
  } catch (error) {
    if (isAmoError(error, 'not_found')) return null
    throw error
  }
}

/** A write whose answer is the thing itself. */
export const writeOne = async <T>(
  transport: Transport,
  operation: string,
  shape: z.ZodType<T>,
  parts: Parts,
): Promise<T> => readBody(shape, operation, await transport.send(operation, parts))

/* amo takes no more at once. For cards its gateway gives up after 20 seconds: 50 are wiser (docs/facts.md). */
const MOST = 250
const marked = z.looseObject({ request_id: z.coerce.number().int() })

/**
 * Several new or changed things in one request, `key` is their list in the answer. All of them or none: one bad element
 * refuses the whole request (`invalid`, its faults name it by its place, `1.name`). They come back in the order of `body`.
 */
export async function writeMany<T>(
  transport: Transport,
  operation: string,
  { key, shape, path, body }: { key: string; shape: z.ZodType<T>; path?: Parts['path']; body: readonly object[] },
): Promise<T[]> {
  if (body.length === 0) return []
  if (body.length > MOST)
    throw new AmoError('invalid', { operation, faults: [{ path: '', code: 'too_many', max: MOST }] })
  const answer = await transport.send(operation, { path, body })
  const { elements } = readList(key, operation, answer)
  if (elements.length !== body.length) {
    throw new AmoError('unknown_outcome', {
      operation,
      status: answer.status,
      faults: [{ path: key, code: 'not_all' }],
    })
  }
  /* amo marks each with its place in the request, and does not promise the order. */
  const places = elements.map((element, index) => marked.safeParse(element).data?.request_id ?? index)
  const inOrder = elements
    .map((element, index) => ({ element, place: places[index] ?? index }))
    .toSorted((a, b) => a.place - b.place)
  return inOrder.map(({ element }) => readBody(shape, operation, { ...answer, body: element }))
}

/** Taken away: true, or false when there was nothing any more. */
export async function removeOne(transport: Transport, operation: string, parts: Parts): Promise<boolean> {
  try {
    await transport.send(operation, parts)
    return true
  } catch (error) {
    if (isAmoError(error, 'not_found')) return false
    throw error
  }
}
