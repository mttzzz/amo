import { z } from 'zod'

import { readBody } from '../answers.ts'
import { isAmoError } from '../errors.ts'
import { pagesOf } from '../pages.ts'
import type { Parts, Transport } from '../transport.ts'
import { mapOf } from './shapes.ts'

/* DELETING. amo's answers do not say what has become of whom: «success» for what was not there, «fail» when all but one are
   gone, and one text for «no right» and «gone already». So the cards are looked for before and after. */

export type Binned = 'leads' | 'contacts' | 'companies'
export type Removable = Binned | 'tasks' | 'notes' | 'catalog_elements' | 'catalogs' | 'tags' | 'customers'

/* 300 deals take four seconds, and after twenty amo's gateway gives up in the middle. */
const AT_ONCE = 100

const CARDS = {
  leads: { list: 'GET /api/v4/leads', remove: 'POST /ajax/leads/multiple/delete/' },
  contacts: { list: 'GET /api/v4/contacts', remove: 'POST /ajax/contacts/multiple/delete/' },
  companies: { list: 'GET /api/v4/companies', remove: 'POST /ajax/companies/multiple/delete/' },
  tasks: { list: 'GET /api/v4/tasks', remove: 'POST /ajax/todo/multiple/delete/' },
} as const
const NOTE = 'POST /private/notes/edit2.php'
const TAGS = 'DELETE /ajax/v3/tags/'

const cardShape = z.object({ id: z.int().positive() })
const removedShape = z.object({
  deleted: z.unknown(),
  errors: mapOf(z.looseObject({ code: z.union([z.string(), z.number()]) })),
})

const chunksOf = (ids: readonly number[], size: number): number[][] =>
  Array.from({ length: Math.ceil(ids.length / size) }, (_, index) => ids.slice(index * size, (index + 1) * size))

/** One request after the other: whoever deletes in parallel makes amo wait for its own locks. */
async function keptOf(ids: readonly number[], size: number, remove: (chunk: number[]) => Promise<number[]>) {
  const kept: number[] = []
  // oxlint-disable-next-line no-await-in-loop -- one after the other, see above
  for (const chunk of chunksOf([...new Set(ids)], size)) kept.push(...(await remove(chunk)))
  return kept
}

export function createRemove(transport: Transport): (what: Removable, ids: readonly number[]) => Promise<number[]> {
  async function present(operation: string, key: string, ids: number[]): Promise<number[]> {
    const there: number[] = []
    const request = { operation, key, shape: cardShape, parts: { query: { 'filter[id][]': ids } } }
    const fits = ({ id }: { id: number }): boolean => ids.includes(id)
    for await (const { items } of pagesOf(transport, { ...request, fits })) there.push(...items.map(({ id }) => id))
    return there
  }

  async function cards(what: keyof typeof CARDS, ids: number[]): Promise<number[]> {
    const { list, remove } = CARDS[what]
    /* `contacts` would delete a company with this id as well, and `companies` a contact. */
    const there = await present(list, what, ids)
    if (there.length === 0) return []
    let lost: unknown
    try {
      await transport.send(remove, { form: { 'ID[]': there } })
    } catch (error) {
      if (!isAmoError(error, 'unknown_outcome')) throw error
      lost = error
    }
    /* amo may answer 500 and delete all the same: seen with a contact of a removed buyer while buyers are off. */
    const left = await present(list, what, there)
    if (lost && left.length > 0) throw lost
    return left
  }

  async function note(id: number): Promise<number[]> {
    try {
      const answer = await transport.send(NOTE, { form: { ID: id, ACTION: 'NOTE_DELETE' } })
      readBody(z.object({ status: z.enum(['ok', 'no note']) }), NOTE, answer)
      return []
    } catch (error) {
      /* 400 `fail`: a note of amo's own, which cannot be deleted. */
      if (isAmoError(error, 'invalid')) return [id]
      throw error
    }
  }

  /* Lists, their elements and buyers are removed by one kind of address and answer. */
  async function ofLists(section: 'catalogs' | 'catalog_elements' | 'customers', ids: number[], form: Parts['form']) {
    const operation = `POST /ajax/v1/${section}/set/`
    const shape = z.object({ response: z.object({ [section]: z.object({ delete: z.looseObject({}) }) }) })
    const answer = await transport.send(operation, { form })
    const told = readBody(shape, operation, answer).response[section]?.delete
    const { deleted, errors } = readBody(removedShape, operation, {
      ...answer,
      body: { ...told, deleted: told?.[section] },
    })
    const gone = readBody(mapOf(z.unknown()), operation, { ...answer, body: deleted })
    return ids.filter((id) => !(id in gone) && String(errors[id]?.code) !== '404')
  }

  async function tags(ids: number[]): Promise<number[]> {
    const answer = await transport.send(TAGS, { query: { 'filter[id][]': ids } })
    if (answer.body !== null) readBody(z.object({ deleted: z.literal(true) }), TAGS, answer)
    return []
  }

  return async (what, ids) => {
    switch (what) {
      case 'notes':
        return keptOf(ids, 1, ([id = 0]) => note(id))
      case 'catalogs':
        /* A list of them is a 500. */
        return keptOf(ids, 1, (one) => ofLists(what, one, { 'request[catalogs][delete]': one }))
      case 'catalog_elements':
        return keptOf(ids, AT_ONCE, (some) => ofLists(what, some, { 'request[catalog_elements][delete][]': some }))
      case 'customers':
        return keptOf(ids, AT_ONCE, (some) => ofLists(what, some, { 'request[customers][delete][]': some }))
      case 'tags':
        return keptOf(ids, AT_ONCE, tags)
      default:
        return keptOf(ids, AT_ONCE, (some) => cards(what, some))
    }
  }
}
