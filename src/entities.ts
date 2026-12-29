import { z } from 'zod'

import { readBody, readList } from './answers.ts'
import type { FieldEncoder } from './directory.ts'
import { AmoError } from './errors.ts'
import type { FieldInputs, WriteOptions } from './fields.ts'
import { Draft, tagNames } from './inputs.ts'
import { createNotes, type Notes } from './notes.ts'
import { inRange, type ListRequest, type Page, pagesOf, rangeQuery, type TimeRange } from './pages.ts'
import { checkId } from './requests.ts'
import type { EntityType } from './shapes.ts'
import type { Transport } from './transport.ts'

/* DEALS, CONTACTS AND COMPANIES. The three have the same methods and differ in what is linked to them. */

interface Card {
  id: number
  updated_at: number
  _embedded: object
}

/** A card with the lists that were asked for: they are there, even when empty. */
export type Embedding<T extends Card, K extends keyof T['_embedded']> = T & {
  _embedded: { [P in K]-?: NonNullable<T['_embedded'][P]> }
}

export interface With<K> {
  /** What is linked to the card. amo leaves it out unless asked. */
  with?: readonly K[]
}

export interface PageOptions<K> extends With<K> {
  /** amo's search: names, phones, mails, fields. A phone goes by its digits, also by its end, not by another prefix. */
  query?: string
  updated?: TimeRange
  /** `id` by default: by `updated_at` a card changed meanwhile moves to another page. In either order a deletion shifts
   *  the rest by one, and a card at the border of two pages may be missed. */
  order?: 'id' | 'updated_at'
  /** 250 by default, amo gives no more. */
  limit?: number
}

export interface Written {
  id: number
  updated_at: number
}

export interface Linked {
  contacts?: readonly number[]
  companies?: readonly number[]
  leads?: readonly number[]
}

export interface Entities<T extends Card, Embeds extends keyof T['_embedded'], New, Change> {
  /** `null`: there is none, or it is deleted. */
  get: <K extends Embeds = never>(id: number, options?: With<K>) => Promise<Embedding<T, K> | null>
  /** By their ids; whoever is not in the map does not exist. */
  byIds: <K extends Embeds = never>(ids: readonly number[], options?: With<K>) => Promise<Map<number, Embedding<T, K>>>
  /** A list, page by page, asked for as it is read. */
  pages: <K extends Embeds = never>(options?: PageOptions<K>) => AsyncGenerator<Page<Embedding<T, K>>, void, void>
  create: (input: New, options?: WriteOptions) => Promise<{ id: number }>
  /** Changes only what is named; `null`: that was nothing, and nothing was sent. **On a deal among the incoming requests
   *  any change accepts the request** (`directory.isIncoming`); a note does not. */
  update: (id: number, change: Change, options?: WriteOptions) => Promise<Written | null>
  /** Links what exists; a link that is there already is no fault. */
  link: (id: number, to: Linked) => Promise<void>
  notes: (id: number) => Notes
}

interface NewCard {
  name?: string
  fields?: FieldInputs
  tags?: readonly string[]
  contacts?: readonly number[]
  company?: number
}
interface CardChange {
  name?: string
  fields?: FieldInputs
  tags?: { add?: readonly string[]; remove?: readonly string[] }
}

export interface EntityKind<T extends Card, New, Change> {
  type: EntityType
  operations: { list: string; get: string; add: string; edit: string }
  shape: z.ZodType<T>
  newShape: z.ZodType<New>
  changeShape: z.ZodType<Change>
}

const LINK = 'POST /api/v4/{entity}/{entity_id}/link'
const IDS_AT_ONCE = 250

const created = z.object({ id: z.int().positive() })
const links = z.object({ _embedded: z.object({ links: z.array(z.object({ to_entity_id: z.int() })) }) })
const written = z.object({ id: z.int().positive(), updated_at: z.int() })

const withQuery = (keys: readonly string[]) => ({ with: keys.length === 0 ? undefined : keys.join(',') })

export function createEntities<
  T extends Card,
  Embeds extends keyof T['_embedded'] & string,
  New extends NewCard,
  Change extends CardChange,
>(transport: Transport, directory: FieldEncoder, kind: EntityKind<T, New, Change>): Entities<T, Embeds, New, Change> {
  const { type, operations } = kind

  function embeds<K extends Embeds>(card: T, keys: readonly K[]): card is Embedding<T, K> {
    const linked = new Map(Object.entries(card._embedded))
    return keys.every((key) => linked.get(key) !== undefined)
  }
  /* amo ignores a word of `with` it does not know: what was asked for has to be there. */
  const shapeWith = <K extends Embeds>(keys: readonly K[]): z.ZodType<Embedding<T, K>> =>
    kind.shape.transform((card, context) => {
      if (embeds(card, keys)) return card
      context.addIssue({ code: 'custom', path: ['_embedded'], message: 'not all that was asked for' })
      return z.NEVER
    })
  async function chunkByIds<K extends Embeds>(ids: readonly number[], keys: readonly K[]) {
    const asked = new Set(ids)
    const found = new Map<number, Embedding<T, K>>()
    const request: ListRequest<Embedding<T, K>> = {
      operation: operations.list,
      key: type,
      shape: shapeWith(keys),
      parts: { query: { ...withQuery(keys), 'filter[id][]': ids } },
      limit: IDS_AT_ONCE,
      fits: ({ id }) => asked.has(id),
    }
    for await (const { items, rejected } of pagesOf(transport, request)) {
      /* Left out, it would pass for one that does not exist. */
      if (rejected.length > 0) {
        const faults = [{ path: `_embedded.${type}`, code: 'unreadable' }]
        throw new AmoError('unavailable', { operation: operations.list, faults })
      }
      for (const item of items) found.set(item.id, item)
      if (found.size === asked.size) break
    }
    return found
  }

  return {
    async get(id, { with: keys = [] } = {}) {
      checkId(operations.get, id)
      const answer = await transport.send(operations.get, { path: { id }, query: withQuery(keys) })
      return answer.body === null ? null : readBody(shapeWith(keys), operations.get, answer)
    },

    async byIds(ids, { with: keys = [] } = {}) {
      const all = [...new Set(ids)]
      for (const id of all) checkId(operations.list, id)
      const chunks = Array.from({ length: Math.ceil(all.length / IDS_AT_ONCE) }, (_, index) =>
        chunkByIds(all.slice(index * IDS_AT_ONCE, (index + 1) * IDS_AT_ONCE), keys),
      )
      return new Map((await Promise.all(chunks)).flatMap((found) => [...found]))
    },

    pages({ with: keys = [], query, updated, order = 'id', limit } = {}) {
      return pagesOf(transport, {
        operation: operations.list,
        key: type,
        shape: shapeWith(keys),
        parts: {
          query: {
            ...withQuery(keys),
            query,
            ...rangeQuery(operations.list, 'updated_at', updated),
            [`order[${order}]`]: 'asc',
          },
        },
        limit,
        fits: updated && ((item, slack) => inRange(item.updated_at, updated, slack)),
      })
    },

    async create(input, options) {
      const draft = new Draft(operations.add, options)
      const { contacts, company, ...plain }: NewCard = draft.read(kind.newShape, input) ?? {}
      const body = await draft.entity(directory, type, plain, '', {
        ...(contacts && { contacts: contacts.map((id, index) => ({ id, is_main: index === 0 })) }),
        ...(company !== undefined && { companies: [{ id: company }] }),
      })
      draft.finish()
      const answer = await transport.send(operations.add, { body: [body] })
      const [card] = readList(type, operations.add, answer).elements
      return readBody(created, operations.add, { ...answer, body: card })
    },

    async update(id, change, options) {
      checkId(operations.edit, id)
      const draft = new Draft(operations.edit, options)
      const { tags, ...plain }: CardChange = draft.read(kind.changeShape, change) ?? {}
      const add = tagNames(tags?.add ?? [])
      const remove = tagNames(tags?.remove ?? [])
      const body = {
        ...(await draft.entity(directory, type, plain)),
        ...(add.length > 0 && { tags_to_add: add }),
        ...(remove.length > 0 && { tags_to_delete: remove }),
      }
      draft.finish()
      if (Object.keys(body).length === 0) return null
      return readBody(written, operations.edit, await transport.send(operations.edit, { path: { id }, body }))
    },

    async link(id, to) {
      checkId(LINK, id)
      const body = (['contacts', 'companies', 'leads'] as const).flatMap((to_entity_type) =>
        (to[to_entity_type] ?? []).map((to_entity_id) => ({ to_entity_id, to_entity_type })),
      )
      if (body.length === 0) return
      const answer = await transport.send(LINK, { path: { entity: type, entity_id: id }, body })
      const linked = new Set(readBody(links, LINK, answer)._embedded.links.map(({ to_entity_id }) => to_entity_id))
      if (body.some(({ to_entity_id }) => !linked.has(to_entity_id))) {
        throw new AmoError('unknown_outcome', { operation: LINK, status: answer.status })
      }
    },

    notes(id) {
      checkId(operations.get, id)
      return createNotes(transport, type, id)
    },
  }
}
