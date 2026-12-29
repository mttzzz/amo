import { z } from '#zod'

import { readBody } from '../answers.ts'
import { AmoError, isAmoError } from '../errors.ts'
import { everyOf } from '../pages.ts'
import { afterWrite, checkId } from '../requests.ts'
import { softObject } from '../shapes/soft.ts'
import type { Parts, Transport } from '../transport.ts'
import { inTurn } from './cards.ts'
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
  errors: mapOf(softObject({ code: z.union([z.string(), z.number()]) })),
})

export function createRemove(transport: Transport): (what: Removable, ids: readonly number[]) => Promise<number[]> {
  /* An element that cannot be read is a failure: a card must not pass for gone because of its shape. */
  async function present(operation: string, key: string, ids: number[]): Promise<number[]> {
    const request = { operation, key, shape: cardShape, parts: { query: { 'filter[id][]': ids } } }
    const fits = ({ id }: { id: number }): boolean => ids.includes(id)
    return (await everyOf(transport, { ...request, fits })).map(({ id }) => id)
  }

  async function cards(what: keyof typeof CARDS, ids: number[]): Promise<number[]> {
    const { list, remove } = CARDS[what]
    /* `contacts` would delete a company with this id as well, and `companies` a contact. */
    const there = await present(list, what, ids)
    if (there.length === 0) return []
    let failure: unknown
    try {
      await transport.send(remove, { form: { 'ID[]': there } })
    } catch (error) {
      if (!isAmoError(error, 'unknown_outcome')) throw error
      failure = error
    }
    const left = await afterWrite(remove, () => present(list, what, there))
    /* A contact of a removed buyer, while buyers are off, is answered with 500 and deleted all the same. */
    if (failure !== undefined && left.length > 0) throw failure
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
    const shape = z.object({ response: z.object({ [section]: z.object({ delete: softObject({}) }) }) })
    const answer = await transport.send(operation, { form })
    const told = readBody(shape, operation, answer).response[section]?.delete
    const { deleted, errors } = readBody(removedShape, operation, {
      ...answer,
      body: { ...told, deleted: told?.[section] },
    })
    const gone = readBody(mapOf(z.unknown()), operation, { ...answer, body: deleted })
    /* An answer that says nothing of an id says nothing: neither that it is gone nor that it is kept. */
    const unnamed = ids.filter((id) => !(id in gone) && !(id in errors))
    if (unnamed.length > 0) {
      const faults = unnamed.map((id) => ({ path: String(id), code: 'not_told' }))
      throw new AmoError('unknown_outcome', { operation, status: answer.status, faults })
    }
    return ids.filter((id) => !(id in gone) && String(errors[id]?.code) !== '404')
  }

  async function tags(ids: number[]): Promise<number[]> {
    const answer = await transport.send(TAGS, { query: { 'filter[id][]': ids } })
    /* Only 204 is «none of them was there»: a 202 with nothing has deleted nothing yet. */
    if (answer.status !== 204) readBody(z.object({ deleted: z.literal(true) }), TAGS, answer)
    return []
  }

  return async (what, ids) => {
    switch (what) {
      case 'notes':
        for (const id of ids) checkId(NOTE, id, 'ids')
        return inTurn(NOTE, ids, 1, ([id = 0]) => note(id))
      case 'catalogs':
      case 'catalog_elements':
      case 'customers': {
        const operation = `POST /ajax/v1/${what}/set/`
        for (const id of ids) checkId(operation, id, 'ids')
        /* A list of catalogs in one request is a 500. */
        if (what === 'catalogs') {
          return inTurn(operation, ids, 1, (one) => ofLists(what, one, { 'request[catalogs][delete]': one }))
        }
        return inTurn(operation, ids, AT_ONCE, (some) => ofLists(what, some, { [`request[${what}][delete][]`]: some }))
      }
      case 'tags':
        for (const id of ids) checkId(TAGS, id, 'ids')
        return inTurn(TAGS, ids, AT_ONCE, tags)
      default:
        for (const id of ids) checkId(CARDS[what].remove, id, 'ids')
        return inTurn(CARDS[what].remove, ids, AT_ONCE, (some) => cards(what, some))
    }
  }
}
