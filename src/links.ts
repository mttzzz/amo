import { z } from '#zod'

import { readAll, readBody, readList } from './answers.ts'
import { mapByIds } from './by-ids.ts'
import { AmoError, type Fault, isAmoError } from './errors.ts'
import { Draft } from './inputs.ts'
import { everyOf, pagesOf } from './pages.ts'
import { checked, checkId, placed } from './requests.ts'
import { extra, softObject } from './shapes/soft.ts'
import type { Answer, Transport } from './transport.ts'

/* TIES BETWEEN CARDS: deals, contacts, companies, buyers, elements of lists. What amo does with a request it dislikes differs
   between linking and everything else, and between its two ways of being refused (docs/facts.md). */

export type LinkOwner = 'leads' | 'contacts' | 'companies' | 'customers'
export type LinkedType = LinkOwner | 'catalog_elements'

const metadataShape = softObject({
  /** Of a contact of a deal or company. */
  main_contact: z.boolean().optional(),
  /** Of an element of a list: how many, a fraction is kept. */
  quantity: z.number().optional(),
  catalog_id: z.int().optional(),
  /** The price field of the list chosen for this card. */
  price_id: z.int().nullish(),
  updated_by: extra(z.int()),
})
export type LinkMetadata = z.infer<typeof metadataShape>

const linkShape = softObject({
  to_entity_id: z.int(),
  to_entity_type: z.string(),
  metadata: metadataShape.nullish().transform((metadata) => metadata ?? null),
})
export type Link = z.infer<typeof linkShape>
const ofCardShape = linkShape.extend({ entity_id: z.int() })

/** A contact by its id, or said to be the main one of the card (or not to be). */
export type ContactLink = number | { id: number; is_main: boolean }

/** An element of a list. `quantity` above 0, `price_id` of the price field to use. **Without `quantity` amo makes it 1, on a
 *  link that is there too**: name it whenever a tie is sent again. */
export interface ElementLink {
  id: number
  catalog_id: number
  quantity?: number
  price_id?: number
}

export interface Linked {
  contacts?: readonly ContactLink[]
  companies?: readonly number[]
  leads?: readonly number[]
  customers?: readonly number[]
  catalog_elements?: readonly ElementLink[]
}

export interface Unlinked {
  contacts?: readonly number[]
  companies?: readonly number[]
  leads?: readonly number[]
  customers?: readonly number[]
  /** Without its `catalog_id` amo answers that all is well and unties nothing. */
  catalog_elements?: readonly { id: number; catalog_id: number }[]
}

export interface LinkFilter {
  to_entity_type?: LinkedType
  to_entity_id?: number
  to_catalog_id?: number
}

export interface Links {
  /**
   * Links what exists. A link that is there already is no fault and is brought to what is said now: the quantity of an
   * element, which contact is the main one. A deal has one company, a new one takes the old one's place.
   * With several in one request and one that amo dislikes (a card or element that is not there, a wrong list) **the others are
   * linked all the same**: `unknown_outcome`, look with `links`. amo names nothing, so the cards of a refused request are
   * asked for: the faults name those that are not there where they were given (`contacts.1`, `id` for this card itself),
   * and when nothing could be tied it is `invalid`.
   */
  link: (id: number, to: Linked) => Promise<void>
  /** Unties. What was not tied, or does not exist, is no fault: amo says nothing of it. */
  unlink: (id: number, from: Unlinked) => Promise<void>
  /** Everything tied to one card. **A card that does not exist has nothing tied**, amo does not tell the two apart. */
  links: (id: number, filter?: LinkFilter) => Promise<Link[]>
  /** The same for many cards, 50 a request. Who does not exist is not in the map. */
  linksOf: (ids: readonly number[], filter?: LinkFilter) => Promise<Map<number, Link[]>>
  /** `link` for many cards in one request, 250 ties at most. The same halfway rule as `link`. */
  linkMany: (ties: readonly (Linked & { id: number })[]) => Promise<void>
  unlinkMany: (ties: readonly (Unlinked & { id: number })[]) => Promise<void>
}

const TYPES = ['leads', 'contacts', 'companies', 'customers', 'catalog_elements'] as const
/* amo gives no more ids to the bulk list, and takes no more ties in one request. */
const IDS_AT_ONCE = 50
const TIES_AT_ONCE = 250

const id = z.int().positive()
const ids = z.array(id).readonly().optional()
const contactLink = z.union([id, z.strictObject({ id, is_main: z.boolean() })])
const element = z.strictObject({
  id,
  catalog_id: id,
  quantity: z.number().positive().optional(),
  price_id: z.int().nonnegative().optional(),
})
const linkedShape = z.strictObject({
  contacts: z.array(contactLink).readonly().optional(),
  companies: ids,
  leads: ids,
  customers: ids,
  catalog_elements: z.array(element).readonly().optional(),
})
const unlinkedShape = z.strictObject({
  contacts: ids,
  companies: ids,
  leads: ids,
  customers: ids,
  catalog_elements: z
    .array(z.strictObject({ id, catalog_id: id }))
    .readonly()
    .optional(),
})
const filterShape = z.strictObject({
  to_entity_type: z.enum(TYPES).optional(),
  to_entity_id: id.optional(),
  to_catalog_id: id.optional(),
})

const written = z.object({
  _embedded: z.object({
    links: z.array(softObject({ entity_id: z.int().optional(), to_entity_id: z.int(), to_entity_type: z.string() })),
  }),
})
const thereShape = softObject({ id: z.int() })

interface Tie {
  entity_id?: number
  to_entity_id: number
  to_entity_type: LinkedType
  metadata?: Record<string, number | boolean>
}

const tiesOfType = (to_entity_type: LinkedType, cards: readonly number[] = []): Tie[] =>
  cards.map((to_entity_id) => ({ to_entity_id, to_entity_type }))

function tiesOf(to: z.infer<typeof linkedShape>): Tie[] {
  const contacts: Tie[] = (to.contacts ?? []).map((one) =>
    typeof one === 'number'
      ? { to_entity_id: one, to_entity_type: 'contacts' }
      : { to_entity_id: one.id, to_entity_type: 'contacts', metadata: { is_main: one.is_main } },
  )
  const elements: Tie[] = (to.catalog_elements ?? []).map(({ id: to_entity_id, ...metadata }) => ({
    to_entity_id,
    to_entity_type: 'catalog_elements',
    metadata,
  }))
  return [
    ...contacts,
    ...tiesOfType('companies', to.companies),
    ...tiesOfType('leads', to.leads),
    ...tiesOfType('customers', to.customers),
    ...elements,
  ]
}

function untiesOf(from: z.infer<typeof unlinkedShape>): Tie[] {
  const elements: Tie[] = (from.catalog_elements ?? []).map(({ id: to_entity_id, catalog_id }) => ({
    to_entity_id,
    to_entity_type: 'catalog_elements',
    metadata: { catalog_id },
  }))
  return [
    ...tiesOfType('contacts', from.contacts),
    ...tiesOfType('companies', from.companies),
    ...tiesOfType('leads', from.leads),
    ...tiesOfType('customers', from.customers),
    ...elements,
  ]
}

/* What the filter leaves to us: amo ignores `to_entity_type` alone and finds no element without its list. */
function queryOf({ to_entity_type: type, to_entity_id, to_catalog_id }: LinkFilter) {
  const isAsked =
    type !== undefined && to_entity_id !== undefined && (type !== 'catalog_elements' || to_catalog_id !== undefined)
  return {
    'filter[to_entity_type]': isAsked ? type : undefined,
    'filter[to_entity_id]': isAsked ? to_entity_id : undefined,
    'filter[to_catalog_id]': to_catalog_id,
  }
}

const fits = (link: Link, { to_entity_type, to_entity_id, to_catalog_id }: LinkFilter): boolean =>
  (to_entity_type === undefined || link.to_entity_type === to_entity_type) &&
  (to_entity_id === undefined || link.to_entity_id === to_entity_id) &&
  (to_catalog_id === undefined || link.metadata?.catalog_id === to_catalog_id)

function listed<T>(shape: z.ZodType<T>, key: string, operation: string, answer: Answer): T[] {
  const { elements, hasNext } = readList(key, operation, answer)
  /* amo gives every tie of a card at once (seen with 60): what stood on a next page would be dropped in silence. */
  if (hasNext && key === 'links') {
    throw new AmoError('unavailable', { operation, faults: [{ path: '_links.next', code: 'more_pages' }] })
  }
  return readAll(shape, operation, answer, elements)
}

const ONE = 'POST /api/v4/{entity}/{entity_id}/link'
const UNDO = 'POST /api/v4/{entity}/{entity_id}/unlink'
const LIST = 'GET /api/v4/{entity}/{entity_id}/links'
const MANY = 'POST /api/v4/{entity_type}/link'
const MANY_UNDO = 'POST /api/v4/{entity_type}/unlink'
const BULK = 'GET /api/v4/{entity_type}/links'
const THERE = 'GET /api/v4/{entity}'
const ELEMENTS = 'GET /api/v4/catalogs/{list_id}/elements'

/* One end of a tie: which card, or element of which list, and where the caller has named it. */
interface End {
  type: LinkedType
  list: number | undefined
  id: number
  path: string
}

/* One tie as a request says it and as the answer does. */
const keyOf = ({
  entity_id,
  to_entity_type,
  to_entity_id,
}: {
  entity_id?: number
  to_entity_type: string
  to_entity_id: number
}) => `${entity_id ?? ''}:${to_entity_type}:${to_entity_id}`

function checkAmount(operation: string, body: readonly Tie[]): void {
  if (body.length <= TIES_AT_ONCE) return
  throw new AmoError('invalid', { operation, faults: [{ path: '', code: 'too_many', max: TIES_AT_ONCE }] })
}

/** The ties of many cards in one body: faults are named by the card's place in `ties`. */
function manyOf<S>(
  operation: string,
  ties: readonly { id: number }[],
  shape: z.ZodType<S>,
  of: (to: S) => Tie[],
): { body: Tie[]; placeOf: (element: number) => number } {
  const draft = new Draft(operation)
  const body: Tie[] = []
  const places: number[] = []
  for (const [place, { id: entity_id, ...rest }] of ties.entries()) {
    if (!id.safeParse(entity_id).success) draft.fault(`${place}.id`, 'wrong_kind')
    const read = draft.read(shape, rest, `${place}.`)
    for (const one of read ? of(read) : []) {
      body.push({ entity_id, ...one })
      places.push(place)
    }
  }
  draft.finish()
  return { body, placeOf: (tie) => places[tie] ?? tie }
}

export function createLinks(transport: Transport, owner: LinkOwner): Links {
  /** Who of the cards of one kind, or of the elements of one list, are there. A list that is not there amo refuses to
   *  give: none of its elements is. */
  async function present(type: LinkedType, list: number | undefined, wanted: readonly number[]) {
    const [operation, key, path] =
      list === undefined ? [THERE, type, { entity: type }] : [ELEMENTS, 'elements', { list_id: list }]
    return mapByIds(operation, key, wanted, (chunk) =>
      pagesOf(transport, {
        operation,
        key,
        shape: thereShape,
        parts: { path, query: { 'filter[id][]': chunk } },
        fits: (card) => chunk.includes(card.id),
      }),
    ).catch((error: unknown) => {
      if (list !== undefined && isAmoError(error, 'not_found')) return new Map<number, unknown>()
      throw error
    })
  }

  /**
   * «Invalid request» of a link names nothing, so the cards and elements it has named are asked for. The faults stand where
   * the caller has named them: `contacts.1`, `id` for the card itself, `0.contacts.1` among many cards. `isNoneMade`: each
   * tie lacks an end, so none of them can have been written.
   */
  async function absent(body: readonly Tie[], cardOf: (tie: number) => { id: number; at: string }) {
    const places = new Map<string, number>()
    const ties = body.map((one, index): End[] => {
      const { id: card, at } = cardOf(index)
      const named = at + one.to_entity_type
      const place = places.get(named) ?? 0
      places.set(named, place + 1)
      const list = one.metadata?.catalog_id
      return [
        { type: owner, list: undefined, id: card, path: `${at}id` },
        {
          type: one.to_entity_type,
          list: list === undefined ? undefined : Number(list),
          id: one.to_entity_id,
          path: `${named}.${place}`,
        },
      ]
    })
    const ends = ties.flat()
    const kindOf = ({ type, list }: End): string => `${type} ${list}`
    const gone = new Set<End>()
    await Promise.all(
      [...new Set(ends.map(kindOf))].map(async (kind) => {
        const asked = ends.filter((end) => kindOf(end) === kind)
        const found = await present(
          asked[0]!.type,
          asked[0]!.list,
          asked.map((end) => end.id),
        )
        for (const end of asked) if (!found.has(end.id)) gone.add(end)
      }),
    )
    /* A card named by many ties is told once. */
    const paths = new Set(ends.filter((end) => gone.has(end)).map((end) => end.path))
    return {
      faults: [...paths].map((path): Fault => ({ path, code: 'not_found' })),
      isNoneMade: ties.every((both) => both.some((end) => gone.has(end))),
    }
  }

  /** amo writes what it can and then says «Invalid request» of the whole: then nobody knows what has been written. A request
   *  whose shape is wrong is named by its faults, and nothing of it is written. `placeOf`: whose tie each of a batch is. */
  async function tie(
    operation: string,
    path: Record<string, string | number>,
    body: Tie[],
    placeOf?: (element: number) => number,
  ): Promise<void> {
    if (body.length === 0) return
    checkAmount(operation, body)
    try {
      const answer = await transport.send(operation, { path, body })
      const isBulk = body.some(({ entity_id }) => entity_id !== undefined)
      const made = new Set(
        readBody(written, operation, answer)._embedded.links.map((link) =>
          keyOf(isBulk ? link : { ...link, entity_id: undefined }),
        ),
      )
      if (body.some((one) => !made.has(keyOf(one)))) {
        throw new AmoError('unknown_outcome', { operation, status: answer.status })
      }
    } catch (error) {
      if (!isAmoError(error, 'invalid') || error.faults.length > 0) throw placeOf ? placed(error, placeOf) : error
      /* The write is over: whatever becomes of the questions about it, its outcome is what is told. */
      const { faults, isNoneMade } = await absent(body, (index) =>
        placeOf ? { id: body[index]!.entity_id!, at: `${placeOf(index)}.` } : { id: Number(path.entity_id), at: '' },
      ).catch(() => ({ faults: [], isNoneMade: false }))
      /* A tie alone is not written when refused, neither are ties that each lack an end. */
      const kind = isNoneMade || body.length < 2 ? 'invalid' : 'unknown_outcome'
      throw new AmoError(kind, { operation, status: error.status, faults })
    }
  }

  async function untie(
    operation: string,
    path: Record<string, string | number>,
    body: Tie[],
    placeOf?: (element: number) => number,
  ): Promise<void> {
    if (body.length === 0) return
    checkAmount(operation, body)
    const answer = await transport.send(operation, { path, body }).catch((error: unknown) => {
      throw placeOf ? placed(error, placeOf) : error
    })
    /* Taken in and not done; amo answers 204 when it has untied. */
    if (answer.status === 202) throw new AmoError('unknown_outcome', { operation, status: answer.status })
  }

  async function bulk(asked: readonly number[], filter: LinkFilter) {
    const query = { 'filter[entity_id][]': asked, ...queryOf(filter) }
    const answer = await transport.send(BULK, { path: { entity_type: owner }, query })
    return listed(ofCardShape, 'links', BULK, answer)
  }

  async function ofChunk(chunk: readonly number[], filter: LinkFilter, found: Map<number, Link[]>): Promise<void> {
    const links = await bulk(chunk, filter)
    /* One id that amo does not know empties the whole answer, so an empty one has to be looked into. */
    if (links.length === 0) {
      const query = { 'filter[id][]': chunk, limit: 250 }
      const answer = await transport.send(THERE, { path: { entity: owner }, query })
      const there = new Set(listed(thereShape, owner, THERE, answer).map((card) => card.id))
      const left = chunk.filter((card) => there.has(card))
      /* Those that are there are looked into anew: one more of them may have gone meanwhile. */
      if (left.length < chunk.length) return left.length > 0 ? ofChunk(left, filter, found) : undefined
    }
    for (const card of chunk) found.set(card, [])
    for (const { entity_id, ...link } of links) if (fits(link, filter)) found.get(entity_id)?.push(link)
  }

  return {
    async link(card, to) {
      checkId(ONE, card)
      await tie(ONE, { entity: owner, entity_id: card }, tiesOf(checked(ONE, linkedShape, to)))
    },

    async unlink(card, from) {
      checkId(UNDO, card)
      await untie(UNDO, { entity: owner, entity_id: card }, untiesOf(checked(UNDO, unlinkedShape, from)))
    },

    async links(card, filter = {}) {
      checkId(LIST, card)
      const wanted = checked(LIST, filterShape, filter)
      const answer = await transport.send(LIST, { path: { entity: owner, entity_id: card }, query: queryOf(wanted) })
      return listed(linkShape, 'links', LIST, answer).filter((link) => fits(link, wanted))
    },

    async linksOf(cards, filter = {}) {
      const wanted = checked(BULK, filterShape, filter)
      const all = [...new Set(cards)]
      for (const card of all) checkId(BULK, card)
      const found = new Map<number, Link[]>()
      const chunks = Array.from({ length: Math.ceil(all.length / IDS_AT_ONCE) }, (_, index) =>
        ofChunk(all.slice(index * IDS_AT_ONCE, (index + 1) * IDS_AT_ONCE), wanted, found),
      )
      await Promise.all(chunks)
      return found
    },

    async linkMany(ties) {
      const { body, placeOf } = manyOf(MANY, ties, linkedShape, tiesOf)
      await tie(MANY, { entity_type: owner }, body, placeOf)
    },

    async unlinkMany(ties) {
      const { body, placeOf } = manyOf(MANY_UNDO, ties, unlinkedShape, untiesOf)
      await untie(MANY_UNDO, { entity_type: owner }, body, placeOf)
    },
  }
}

export interface Subscriber {
  subscriber_id: number
  type: 'user' | 'group'
}

const subscriberShape = softObject({ subscriber_id: z.int(), type: z.enum(['user', 'group']) })
const SUBSCRIBERS = {
  leads: 'GET /api/v4/leads/{id}/subscriptions',
  customers: 'GET /api/v4/customers/{id}/subscriptions',
} as const

/** Who follows a deal or a buyer. `null`: there is no such card. */
export async function subscribersOf(
  transport: Transport,
  owner: 'leads' | 'customers',
  card: number,
): Promise<Subscriber[] | null> {
  const operation = SUBSCRIBERS[owner]
  checkId(operation, card)
  try {
    return await everyOf(transport, {
      operation,
      key: 'subscriptions',
      shape: subscriberShape,
      parts: { path: { id: card } },
    })
  } catch (error) {
    if (isAmoError(error, 'not_found')) return null
    throw error
  }
}
