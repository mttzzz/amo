import { z } from '#zod'

import { faultsOf, readAll, readBody, readList } from './answers.ts'
import type { Directory } from './directory.ts'
import { AmoError, isAmoError } from './errors.ts'
import { reasonOf } from './never-sent.ts'
import { elementOf } from './refusal.ts'
import { softObject } from './shapes/soft.ts'
import { sorted } from './sorted.ts'
import type { Parts, Transport } from './transport.ts'

/* WHAT MOST METHODS OF AMO ARE: one thing by its id, several new ones, a change. A section of the API is made of these, of
   `pagesOf` for its lists, and of its own shapes. */

export function checkId(operation: string, id: number, path = 'id'): void {
  /* `GET /leads/0` answers with the list of all deals. */
  if (Number.isSafeInteger(id) && id > 0) return
  throw new AmoError('invalid', { operation, faults: [{ path, code: 'wrong_kind' }] })
}

/** A key given as `undefined` names nothing. An empty PATCH is no idle one: it accepts an incoming request. */
export const saysNothing = (body: object): boolean => Object.values(body).every((value) => value === undefined)

/** What a write takes, in its shape. amo swallows a key it does not know in silence, so the shapes are strict. */
export function checked<T>(operation: string, shape: z.ZodType<T>, input: unknown): T {
  const { success, data, error } = shape.safeParse(input)
  if (!success) throw new AmoError('invalid', { operation, faults: faultsOf(error) })
  return data
}

/* A field or an option of a field, wherever in the request it stands. */
const FIELD_PATH = /(?:^|\.)custom_fields_values\.\d+\./u

/**
 * A write of custom fields, built from the lists of fields as they are remembered. When amo refuses a field or an option
 * in it (seen: nothing of such a request is written, however many it holds), the lists are forgotten, the body is built
 * anew and, if that makes another one, sent once more: somebody has changed the fields since they were read.
 */
export async function writeFresh<B, T>(
  directory: Pick<Directory, 'forget'>,
  build: () => Promise<B>,
  send: (body: B) => Promise<T>,
): Promise<T> {
  const body = await build()
  try {
    return await send(body)
  } catch (error) {
    const isStale =
      isAmoError(error, 'invalid') &&
      error.faults.some(({ path, code }) => code === 'NotSupportedChoice' && FIELD_PATH.test(path))
    if (!isStale) throw error
    await directory.forget('fields')
    const anew = await build()
    if (JSON.stringify(anew) === JSON.stringify(body)) throw error
    return send(anew)
  }
}

/** A thing by its id. `null`: there is none, which most methods of amo say by 204. A 404 there is a fault of amo's. */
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
    if (isAmoError(error, 'not_found')) throw new AmoError('unavailable', { operation, status: error.status })
    throw error
  }
}

/** The same of a thing whose absence amo tells by a 404 that names it: «Pipeline not found». */
export async function getNamed<T>(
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
const marked = softObject({ request_id: z.coerce.number().int() })
const idShape = softObject({ id: z.int() })

function checkSome(operation: string, body: readonly object[], most: number): void {
  if (body.length <= most) return
  throw new AmoError('invalid', { operation, faults: [{ path: '', code: 'too_many', max: most }] })
}

/**
 * The refusal of a write of several with the place of the element before the path of each fault (`2.name`), as in our own
 * faults. `placeOf` turns amo's count into the caller's.
 */
export function placed(error: unknown, placeOf: (element: number) => number = (element) => element): unknown {
  if (!isAmoError(error) || !error.faults.some((fault) => elementOf.has(fault))) return error
  const faults = error.faults.map((fault) => {
    const element = elementOf.get(fault)
    return element === undefined ? fault : { ...fault, path: `${placeOf(element)}.${fault.path}` }
  })
  return new AmoError(error.kind, { operation: error.operation, status: error.status, faults })
}

interface Several {
  /** The name of the list in `_embedded` of the answer. */
  key: string
  path?: Parts['path']
  /** How many amo takes at once, when that is not 250. */
  most?: number
  /** The caller gave a list: faults are named by the place in it. Left out: when there is more than one. */
  isBatch?: boolean
}

/**
 * Several new or changed things in one request, `key` is their list in the answer. All of them or none: one bad element
 * refuses the whole request (`invalid`, its faults name it by its place, `1.name`). They come back in the order of `body`.
 */
export async function writeMany<T>(
  transport: Transport,
  operation: string,
  {
    key,
    shape,
    path,
    query,
    body,
    most = MOST,
    isBatch = body.length > 1,
    placeOf,
  }: Several & {
    shape: z.ZodType<T>
    body: readonly object[]
    query?: Parts['query']
    placeOf?: (element: number) => number
  },
): Promise<T[]> {
  if (body.length === 0) return []
  checkSome(operation, body, most)
  const answer = await transport.send(operation, { path, query, body }).catch((error: unknown) => {
    throw isBatch ? placed(error, placeOf) : error
  })
  const { elements } = readList(key, operation, answer)
  if (elements.length !== body.length) {
    const made = elements.flatMap((element) => idShape.safeParse(element).data?.id ?? [])
    throw new AmoError('unknown_outcome', {
      operation,
      status: answer.status,
      faults: [...made.map((id) => ({ path: 'id', code: String(id) })), { path: key, code: 'not_all' }],
    })
  }
  /* amo marks each with its place in the request, and does not promise the order. */
  const places = elements.map((element, index) => marked.safeParse(element).data?.request_id ?? index)
  const marks = elements.map((element, index) => ({ element, place: places[index] ?? index }))
  const inOrder = sorted(marks, (a, b) => a.place - b.place)
  return inOrder.map(({ element }) => readBody(shape, operation, { ...answer, body: element }))
}

/** What has become of one thing among several that were to be changed. */
export interface Changed {
  id: number
  /** `missing`: there is none with this id. `refused`: no right to it, or the account is over its plan. `unknown`: amo
   *  refused another one for that and does not tell whether this one is written. `nothing`: no change was named, and none
   *  was sent. */
  outcome: 'written' | 'missing' | 'refused' | 'unknown' | 'nothing'
  /** `null` when amo has not told it. */
  updated_at: number | null
}

const changed = softObject({ id: z.int().positive(), updated_at: z.int().nullish() })

/** Whom a refusal of single ones names: an id, or a place in what was sent (`1.id`). */
function refusedId(path: string, sent: readonly { id: number }[]): number {
  const place = /^(?<place>\d+)\.id$/u.exec(path)?.groups?.place
  return place === undefined ? Number(path) : (sent[Number(place)]?.id ?? 0)
}

/**
 * Several changes in one request, told one by one in the order of `body`. An element with nothing but its id is not sent. For
 * an id that is not there amo refuses the whole request **and writes the others all the same**; for a wrong value it writes
 * nothing (`invalid`). An answer that names nobody (202, 204) is `unknown_outcome`.
 */
export async function changeMany(
  transport: Transport,
  operation: string,
  {
    key,
    path,
    body,
    most = MOST,
    isWhole = false,
    isBatch = body.length > 1,
  }: Several & {
    body: readonly (object & { id: number })[]
    /** amo writes nothing when it refuses one of them: the others are sent once more without it. */
    isWhole?: boolean
  },
): Promise<Changed[]> {
  for (const [index, { id }] of body.entries()) checkId(operation, id, isBatch ? `${index}.id` : 'id')
  checkSome(operation, body, most)
  /* amo takes one of the two and says nothing of the other. */
  const twice = body.findIndex(({ id }, index) => body.findIndex((other) => other.id === id) !== index)
  if (twice !== -1) throw new AmoError('invalid', { operation, faults: [{ path: `${twice}.id`, code: 'twice' }] })
  /* A key left `undefined` names nothing: it does not go out. */
  const told = body.filter((change) =>
    Object.entries(change).some(([name, value]) => name !== 'id' && value !== undefined),
  )
  const known = new Map<number, Changed>()
  try {
    if (told.length > 0) {
      const answer = await transport.send(operation, { path, body: told })
      /* 202 and 204 name nobody: none of them is known to be missing. */
      if (answer.body === null) throw new AmoError('unknown_outcome', { operation, status: answer.status })
      /* Of tasks amo names only those it has written, and says nothing of the others. */
      for (const { id } of told) known.set(id, { id, outcome: 'missing', updated_at: null })
      for (const { id, updated_at } of readAll(changed, operation, answer, readList(key, operation, answer).elements))
        known.set(id, { id, outcome: 'written', updated_at: updated_at ?? null })
    }
  } catch (error) {
    if (!isAmoError(error)) throw error
    /* Only a refusal of single ones has such paths. */
    const refused = new Map(error.faults.map((fault) => [refusedId(fault.path, told), fault.code]))
    if (refused.size === 0 || ![...refused.keys()].every((id) => told.some((change) => change.id === id))) {
      const inBody = (element: number) => {
        const change = told[element]
        return change ? body.indexOf(change) : element
      }
      throw isBatch ? placed(error, inBody) : error
    }
    if (isWhole) {
      const others = body.filter(({ id }) => !refused.has(id))
      const again = await changeMany(transport, operation, { key, path, most, isWhole, body: others })
      for (const one of again) known.set(one.id, one)
    }
    /* That amo writes the others is seen only where the refused ones are not there. */
    const rest = [...refused.values()].every((why) => why === 'not_found') ? 'written' : 'unknown'
    for (const { id } of told) {
      const why = refused.get(id)
      if (why === undefined && isWhole) continue
      const outcome = why === undefined ? rest : why === 'not_found' ? 'missing' : 'refused'
      known.set(id, { id, outcome, updated_at: null })
    }
  }
  return body.map(({ id }) => known.get(id) ?? { id, outcome: 'nothing', updated_at: null })
}

/**
 * Several taken away by one request `[{ id }]`; resolves with the ids amo did not have. Where one is missing amo takes
 * nothing away, so the others are sent once more.
 */
export async function removeMany(
  transport: Transport,
  operation: string,
  ids: readonly number[],
  { most = MOST }: { most?: number } = {},
): Promise<number[]> {
  for (const [index, id] of ids.entries()) checkId(operation, id, ids.length > 1 ? `${index}.id` : 'id')
  const sent = [...new Set(ids)].map((id) => ({ id }))
  if (sent.length === 0) return []
  checkSome(operation, sent, most)
  try {
    await transport.send(operation, { body: sent })
    return []
  } catch (error) {
    if (!isAmoError(error, 'not_found')) throw error
    const gone = new Set(error.faults.map((fault) => refusedId(fault.path, sent)))
    /* A refusal that names nobody of ours is not about them. */
    if (gone.size === 0 || ![...gone].every((id) => ids.includes(id))) throw error
    const left = sent.flatMap(({ id }) => (gone.has(id) ? [] : [id]))
    return [...gone, ...(await removeMany(transport, operation, left, { most }))]
  }
}

/**
 * The rest of a chain of writes: something is written already, so whatever fails from here on, the caller's own deadline
 * too, is `unknown_outcome` and never «nothing was done». `made` are the ids of what stands: each is a fault at `id`.
 */
export async function afterWrite<T>(
  operation: string,
  rest: () => Promise<T>,
  made: readonly (number | string)[] = [],
): Promise<T> {
  try {
    return await rest()
  } catch (error) {
    const named = made.map((id) => ({ path: 'id', code: String(id) }))
    if (!isAmoError(error)) throw new AmoError('unknown_outcome', { operation, faults: named, reason: reasonOf(error) })
    const { status, faults, kind, reason } = error
    const isOpen = kind === 'unknown_outcome'
    if (isOpen && named.length === 0) throw error
    throw new AmoError('unknown_outcome', {
      operation: isOpen ? error.operation : operation,
      status,
      faults: [...named, ...faults],
      reason: isOpen ? reason : kind,
    })
  }
}

/**
 * Taken away: true, or false when there was nothing any more. A 202 is «taken in» and proves nothing done
 * (`unknown_outcome`), unless the address is one that answers so when it has done it.
 */
export async function removeOne(
  transport: Transport,
  operation: string,
  parts: Parts,
  { done202 = false }: { done202?: boolean } = {},
): Promise<boolean> {
  try {
    const { status } = await transport.send(operation, parts)
    if (status === 202 && !done202) throw new AmoError('unknown_outcome', { operation, status })
    return true
  } catch (error) {
    if (isAmoError(error, 'not_found')) return false
    throw error
  }
}
