// Ties between deals, contacts, companies and elements of lists, and who follows a deal.

import { badBody, batch, cardsOf, ONE, priceOfList } from './cards.ts'
import { readFilters } from './list.ts'
import {
  fail,
  isInt,
  isObject,
  link,
  NO_CONTENT,
  problem,
  refused,
  requestId,
  type Ctx,
  type FieldError,
  type ItemErrors,
  type Reply,
} from './reply.ts'
import type { EntityType } from './types.ts'
import { addLink, emit, ENTITY_TYPES, exists, linksOf, removeLink, type Ref, type Tied } from './world.ts'

/** What amo says of a tie it cannot make, beside whatever it has made of the others. */
const invalid = () => problem(400, 'Invalid request')
const AT_ONCE = 250
const RANK: Record<string, number> = { catalog_elements: 0, contacts: 1, companies: 2, leads: 3 }
const IDS_AT_ONCE = 50
const KINDS = new Set(['leads', 'contacts', 'companies', 'customers', 'catalog_elements'])
const METADATA = new Set(['quantity', 'price_id', 'catalog_id', 'is_main', 'updated_by'])

/** One end of a tie as the list of links shows it. */
interface Shown {
  to_entity_id: number
  to_entity_type: string
  metadata: Record<string, unknown> | null
}

/** Everything a card is tied to: cards, then elements of lists. */
function tiesOf(ctx: Ctx, ref: Ref): Shown[] {
  const cards: Shown[] = linksOf(ctx.world, ref)
    .filter((one: Tied) => exists(ctx.world, one))
    .map((one) => ({ to_entity_id: one.id, to_entity_type: one.type, metadata: one.metadata }))
  const elements: Shown[] = ctx.world.elementLinks
    .filter((one) => one.entity_type === ref.type && one.entity_id === ref.id)
    .filter((one) => ctx.world.catalogElements.has(one.element_id))
    .map(({ element_id, catalog_id, quantity, price_id }) => ({
      to_entity_id: element_id,
      to_entity_type: 'catalog_elements',
      metadata: { quantity, catalog_id, price_id },
    }))
  return [...elements, ...cards]
}

/**
 * `filter[to_catalog_id]`, and `filter[to_entity_type]` with `filter[to_entity_id]`: one without the other is not looked
 * at, and an element is found only with its list named too.
 */
function narrowed(ctx: Ctx, ties: Shown[]): Shown[] {
  const filters = readFilters(ctx.query)
  const asked = (name: string) => {
    const [part, ...more] = filters.get(name) ?? []
    return part && more.length === 0 && part.keys.length === 0 ? part.value : undefined
  }
  const [type, id, catalog] = [asked('to_entity_type'), asked('to_entity_id'), asked('to_catalog_id')]
  for (const [name, parts] of filters) {
    const isPair = (name === 'to_entity_type' || name === 'to_entity_id') && type !== undefined && id !== undefined
    if (name !== 'entity_id' && name !== 'to_catalog_id' && !isPair) for (const part of parts) ctx.ignore(part.param)
  }
  if (ctx.noFilters) return ties
  let found = ties
  if (catalog !== undefined) found = found.filter((tie) => String(tie.metadata?.catalog_id) === catalog)
  if (type !== undefined && id !== undefined) {
    if (type === 'catalog_elements' && catalog === undefined) return []
    found = found.filter((tie) => tie.to_entity_type === type && String(tie.to_entity_id) === id)
  }
  return found
}

const answer = (ctx: Ctx, path: string, links: unknown[]): Reply => ({
  status: 200,
  list: 'links',
  json: { _links: link(ctx, path), _embedded: { links } },
})

export function getLinks(ctx: Ctx): Reply {
  const [type, id] = ctx.params as [EntityType, string]
  // Nothing tied is an empty list here, not 204, and so is a card that is not there.
  return answer(ctx, `${type}/${id}/links`, narrowed(ctx, tiesOf(ctx, { type, id: Number(id) })))
}

export function getManyLinks(ctx: Ctx): Reply {
  const [type] = ctx.params as [EntityType]
  let ids = [...new Set((readFilters(ctx.query).get('entity_id') ?? []).map((part) => Number(part.value)))]
  if (ctx.noFilters) ids = [...cardsOf(ctx, type).keys()]
  else if (ids.length === 0) return problem(400, 'Entity id filter not specified')
  else if (ids.length > IDS_AT_ONCE) return problem(400, 'Entity id filter too large')
  // One id that amo does not know empties the whole answer.
  const known = ids.every((id) => exists(ctx.world, { type, id }))
  const links = (known ? ids : []).flatMap((id) =>
    narrowed(ctx, tiesOf(ctx, { type, id })).map((tie) => ({ entity_id: id, entity_type: type, ...tie })),
  )
  return answer(ctx, `${type}/links`, links)
}

/** What the shape of one element of a request must be; anything wrong here and nothing is written. */
function shapeErrors(ctx: Ctx, item: Record<string, unknown>, isMany: boolean): FieldError[] {
  const errors: FieldError[] = []
  if (isMany && !isInt(item.entity_id)) fail(errors, 'FieldMissing', 'entity_id')
  if (!isInt(item.to_entity_id)) fail(errors, 'FieldMissing', 'to_entity_id')
  if (!KINDS.has(String(item.to_entity_type))) fail(errors, 'NotSupportedChoice', 'to_entity_type')
  const metadata = isObject(item.metadata) ? item.metadata : {}
  const { quantity, price_id } = metadata
  for (const key of Object.keys(metadata).filter((one) => !METADATA.has(one)))
    errors.push({ code: 'FieldNotExpected', path: `metadata.${key}`, detail: 'This field was not expected.' })
  if (quantity !== undefined && !(Number(quantity) > 0))
    errors.push({
      code: 'TooLow',
      path: 'metadata.quantity',
      detail: 'This value should be greater than 0.',
    })
  // Of the price fields of a list only its own is modelled: that one and 0 are taken, any other is unknown.
  const listPrice = () => priceOfList(ctx.world, Number(metadata.catalog_id))
  if (price_id !== undefined && price_id !== 0 && price_id !== null && price_id !== listPrice())
    errors.push({ code: 'EntityNotFound', path: 'metadata.price_id', detail: 'Field with given price_id not found' })
  for (const key of Object.keys(item)) {
    if (!['to_entity_id', 'to_entity_type', 'metadata', 'entity_id'].includes(key)) ctx.ignore(key)
  }
  return errors
}

interface Tie {
  source: Ref
  to: string
  id: number
  metadata: Record<string, unknown>
}

/** The ties of a `link` or `unlink`, in the body of one card or of many; a `Reply` when the request is refused whole. */
function read(ctx: Ctx): Tie[] | Reply {
  const [type, own] = ctx.params as [EntityType, string | undefined]
  const items = batch(ctx)
  if (!items) return badBody(ctx)
  if (items.length > AT_ONCE) return problem(400, `Request data  should contain ${AT_ONCE} elements or less`)
  const faults: ItemErrors[] = []
  for (const [index, item] of items.entries()) {
    const errors = shapeErrors(ctx, item, own === undefined)
    if (errors.length > 0) faults.push({ request_id: requestId(item, index), errors })
  }
  if (faults.length > 0) return refused(faults)
  return items.map((item) => ({
    source: { type, id: Number(own ?? item.entity_id) },
    to: String(item.to_entity_type),
    id: Number(item.to_entity_id),
    metadata: isObject(item.metadata) ? item.metadata : {},
  }))
}

const isCard = (to: string): to is EntityType => (ENTITY_TYPES as string[]).includes(to)

/* A tie moves no `updated_at` of either card; each of the two hears of it by an event of its own. */
function changed(ctx: Ctx, type: 'entity_linked' | 'entity_unlinked', source: Ref, target: Ref): void {
  for (const [one, other] of [
    [source, target],
    [target, source],
  ] as const) {
    const values = [{ link: { entity: { type: ONE[other.type].toLowerCase(), id: other.id } } }]
    emit(ctx.world, type, one, ctx.now, type === 'entity_linked' ? { after: values } : { before: values })
  }
}

/* The card's event names the element with `type: false`, the element's own event names the card. */
function tellElement(ctx: Ctx, type: 'entity_linked' | 'entity_unlinked', source: Ref, element: number): void {
  const tell = (entity: Parameters<typeof emit>[2], other: { type: string | false; id: number }) => {
    const values = [{ link: { entity: other } }]
    emit(ctx.world, type, entity, ctx.now, type === 'entity_linked' ? { after: values } : { before: values })
  }
  tell(source, { type: false, id: element })
  tell({ type: 'catalog_elements', id: element }, { type: ONE[source.type].toLowerCase(), id: source.id })
}

/* A tie with an element of a list, unlike one between cards, moves the card's `updated_at`. */
function changedElement(ctx: Ctx, type: 'entity_linked' | 'entity_unlinked', source: Ref, element: number): void {
  tellElement(ctx, type, source, element)
  const card = ctx.world[source.type].get(source.id)
  if (card) card.updated_at = ctx.now
}

/** Takes an element away, by itself or with its list. Its ties go, which only their events tell: no `updated_at` moves. */
export function dropElement(ctx: Ctx, id: number): void {
  const { world } = ctx
  for (const { entity_type, entity_id, element_id } of world.elementLinks)
    if (element_id === id) tellElement(ctx, 'entity_unlinked', { type: entity_type, id: entity_id }, id)
  world.elementLinks = world.elementLinks.filter((one) => one.element_id !== id)
  world.catalogElements.delete(id)
}

/** Ties one thing, and tells how amo shows it in the answer; `undefined`: amo cannot, and says so of the whole. */
function make(ctx: Ctx, { source, to, id, metadata }: Tie): Shown | undefined {
  if (!exists(ctx.world, source)) return undefined
  if (isCard(to)) {
    if (to === source.type || !exists(ctx.world, { type: to, id })) return undefined
    const target = { type: to, id }
    /* A card without a main contact makes one of the first tied, even when told it is not. */
    addLink(ctx.world, source, target, metadata.is_main === true || undefined)
    changed(ctx, 'entity_linked', source, target)
    return { to_entity_id: id, to_entity_type: to, metadata: null }
  }
  // The account has no buyers.
  if (to !== 'catalog_elements') return undefined
  const element = ctx.world.catalogElements.get(id)
  if (!element || element.catalog_id !== metadata.catalog_id) return undefined
  /* A link that names no quantity has one, a link that was there too. */
  const quantity = Number(metadata.quantity ?? 1)
  const price_id = typeof metadata.price_id === 'number' ? metadata.price_id : undefined
  const before = ctx.world.elementLinks.length
  ctx.world.elementLinks = ctx.world.elementLinks.filter(
    (one) => !(one.entity_type === source.type && one.entity_id === source.id && one.element_id === id),
  )
  if (ctx.world.elementLinks.length === before) changedElement(ctx, 'entity_linked', source, id)
  ctx.world.elementLinks.push({
    entity_type: source.type,
    entity_id: source.id,
    element_id: id,
    catalog_id: element.catalog_id,
    quantity,
    price_id,
  })
  // The answer to a link cuts the fraction off; what is kept has it.
  const shown = Math.trunc(quantity)
  return {
    to_entity_id: id,
    to_entity_type: to,
    metadata: { quantity: shown, catalog_id: element.catalog_id, price_id },
  }
}

export function createLinks(ctx: Ctx): Reply {
  const ties = read(ctx)
  if (!Array.isArray(ties)) return ties
  const [type, id] = ctx.params as [EntityType, string | undefined]
  const made = new Map<string, Shown>()
  let failed = false
  // What can be tied is tied; one that cannot refuses the whole request all the same.
  for (const tie of ties) {
    const shown = make(ctx, tie)
    if (!shown) failed = true
    else {
      const whose = id === undefined ? { entity_id: tie.source.id, entity_type: tie.source.type } : {}
      made.set(`${tie.source.id}:${tie.to}:${tie.id}`, { ...whose, ...shown })
    }
  }
  if (failed) return invalid()
  // Elements first, then contacts, companies and deals, whatever the order of the request.
  const links = [...made.values()].toSorted((a, b) => RANK[a.to_entity_type]! - RANK[b.to_entity_type]!)
  return answer(ctx, id === undefined ? `${type}/links` : `${type}/${id}/links`, links)
}

export function removeLinks(ctx: Ctx): Reply {
  const ties = read(ctx)
  if (!Array.isArray(ties)) return ties
  // amo says nothing of what was not tied or is not there.
  for (const { source, to, id, metadata } of ties) {
    if (!exists(ctx.world, source)) continue
    if (isCard(to)) {
      if (exists(ctx.world, { type: to, id }) && removeLink(ctx.world, source, { type: to, id }))
        changed(ctx, 'entity_unlinked', source, { type: to, id })
    } else {
      const before = ctx.world.elementLinks.length
      ctx.world.elementLinks = ctx.world.elementLinks.filter(
        (one) =>
          !(
            one.entity_type === source.type &&
            one.entity_id === source.id &&
            one.element_id === id &&
            one.catalog_id === metadata.catalog_id
          ),
      )
      if (ctx.world.elementLinks.length < before) changedElement(ctx, 'entity_unlinked', source, id)
    }
  }
  return NO_CONTENT
}

export function getSubscriptions(ctx: Ctx): Reply {
  const [type, id] = ctx.params as [string, string]
  // Of a buyer: the account has none.
  if (type !== 'leads' || !exists(ctx.world, { type: 'leads', id: Number(id) })) return problem(404, 'Entity not found')
  const subscriptions = ctx.world.subscriptions.get(Number(id)) ?? []
  if (subscriptions.length === 0) return NO_CONTENT
  return {
    status: 200,
    list: 'subscriptions',
    json: {
      _total_items: subscriptions.length,
      _page: 1,
      _page_count: 1,
      _links: link(ctx, `leads/${id}/subscriptions`),
      _embedded: { subscriptions },
    },
  }
}
