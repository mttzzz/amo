import { z } from '#zod'

import { everyOf } from '../pages.ts'
import { afterWrite } from '../requests.ts'
import { softObject } from '../shapes/soft.ts'
import type { Transport } from '../transport.ts'

/* CARDS READ BACK BY THEIR IDS, with the official lists: amo's word about a write of its page means little. */

export type Listed = 'leads' | 'contacts' | 'companies' | 'tasks'

const LISTS: Readonly<Record<Listed, string>> = {
  leads: 'GET /api/v4/leads',
  contacts: 'GET /api/v4/contacts',
  companies: 'GET /api/v4/companies',
  tasks: 'GET /api/v4/tasks',
}

/** A list of ids longer than this makes a longer address than is wise. */
const IDS_AT_ONCE = 250

export const chunksOf = <T>(items: readonly T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size))

/** A write in parts, one after the other. From the second part on something is written: a failure is `unknown_outcome`. */
export async function inTurn<T>(
  operation: string,
  ids: readonly number[],
  size: number,
  write: (chunk: number[]) => Promise<T[]>,
): Promise<T[]> {
  const found: T[] = []
  for (const [index, chunk] of chunksOf([...new Set(ids)], size).entries()) {
    const step = () => write(chunk)
    // oxlint-disable-next-line no-await-in-loop -- whoever writes in parallel makes amo wait for its own locks
    found.push(...(index === 0 ? await step() : await afterWrite(operation, step)))
  }
  return found
}

/** Those of the ids that are there, each in the shape asked for; one that cannot be read is a failure. */
export async function cardsById<T extends { id: number }>(
  transport: Transport,
  what: Listed,
  ids: readonly number[],
  shape: z.ZodType<T>,
  query?: Readonly<Record<string, string>>,
): Promise<Map<number, T>> {
  const found = new Map<number, T>()
  for (const chunk of chunksOf([...new Set(ids)], IDS_AT_ONCE)) {
    const request = {
      operation: LISTS[what],
      key: what,
      shape,
      parts: { query: { ...query, 'filter[id][]': chunk } },
      fits: ({ id }: T): boolean => chunk.includes(id),
    }
    // oxlint-disable-next-line no-await-in-loop -- one part of the list after the other
    for (const card of await everyOf(transport, request)) found.set(card.id, card)
  }
  return found
}

export const idOnly = softObject({ id: z.int().positive() })
