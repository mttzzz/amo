// Ties between deals, contacts and companies.

import { badBody, batch, cardsOf } from './cards.ts'
import { readFilters } from './list.ts'
import { isInt, isObject, link, NO_CONTENT, problem, type Ctx, type Reply } from './reply.ts'
import type { EntityType } from './types.ts'
import { addLink, emit, ENTITY_TYPES, exists, linksOf, removeLink, type Ref, type Tied } from './world.ts'

const invalid = () => problem(400, 'Invalid request')

/** `filter[to_entity_type]` and `filter[to_entity_id]`. */
function narrowed(ctx: Ctx, refs: Tied[]) {
  let found = refs.filter((ref) => exists(ctx.world, ref))
  for (const [name, parts] of readFilters(ctx.query)) {
    if (name === 'entity_id') continue
    const wanted = new Set(parts.map((part) => part.value))
    if (!ctx.noFilters && name === 'to_entity_type') found = found.filter((ref) => wanted.has(ref.type))
    else if (!ctx.noFilters && name === 'to_entity_id') found = found.filter((ref) => wanted.has(String(ref.id)))
    else for (const part of parts) ctx.ignore(part.param)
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
  const links = narrowed(ctx, linksOf(ctx.world, { type, id: Number(id) })).map((ref) => ({
    to_entity_id: ref.id,
    to_entity_type: ref.type,
    metadata: ref.metadata,
  }))
  // Nothing tied is an empty list here, not 204.
  return answer(ctx, `${type}/${id}/links`, links)
}

export function getManyLinks(ctx: Ctx): Reply {
  const [type] = ctx.params as [EntityType]
  let ids = (readFilters(ctx.query).get('entity_id') ?? []).map((part) => Number(part.value))
  if (ctx.noFilters) ids = [...cardsOf(ctx, type).keys()]
  else if (ids.length === 0) return invalid()
  else if (ids.length > 50) return problem(400, 'Entity id filter too large')
  // One id that amo does not know empties the whole answer.
  const known = ids.every((id) => exists(ctx.world, { type, id }))
  const links = (known ? ids : []).flatMap((id) =>
    narrowed(ctx, linksOf(ctx.world, { type, id })).map((ref) => ({
      entity_id: id,
      entity_type: type,
      to_entity_id: ref.id,
      to_entity_type: ref.type,
      metadata: ref.metadata,
    })),
  )
  return answer(ctx, `${type}/links`, links)
}

/** The source and the targets of a `link` or `unlink`, or nothing if any of them is wrong. */
function ties(ctx: Ctx): { source: Ref; targets: { ref: Ref; isMain?: boolean }[] } | undefined {
  const [type, id] = ctx.params as [EntityType, string]
  const source = { type, id: Number(id) }
  const items = batch(ctx)
  if (!items || !exists(ctx.world, source)) return undefined
  const targets: { ref: Ref; isMain?: boolean }[] = []
  for (const [index, item] of items.entries()) {
    const to = item.to_entity_type as EntityType
    if (!ENTITY_TYPES.includes(to) || to === type || !isInt(item.to_entity_id)) return undefined
    const ref = { type: to, id: item.to_entity_id }
    if (!exists(ctx.world, ref)) return undefined
    for (const key of Object.keys(item))
      if (!['to_entity_id', 'to_entity_type', 'metadata'].includes(key)) ctx.ignore(`${index}.${key}`)
    const isMain = isObject(item.metadata) ? item.metadata.is_main : undefined
    targets.push({ ref, isMain: typeof isMain === 'boolean' ? isMain : undefined })
  }
  return { source, targets }
}

function changed(ctx: Ctx, type: 'entity_linked' | 'entity_unlinked', source: Ref, target: Ref): void {
  for (const { type: of, id } of [source, target]) cardsOf(ctx, of).get(id)!.updated_at = ctx.now
  emit(ctx.world, type, source, ctx.now, { after: [{ link: { entity: { type: target.type, id: target.id } } }] })
}

export function createLinks(ctx: Ctx): Reply {
  if (!batch(ctx)) return badBody(ctx)
  const found = ties(ctx)
  if (!found) return invalid()
  const { source, targets } = found
  for (const { ref, isMain } of targets) {
    addLink(ctx.world, source, ref, isMain)
    changed(ctx, 'entity_linked', source, ref)
  }
  const links = targets.map(({ ref }) => ({ to_entity_id: ref.id, to_entity_type: ref.type, metadata: null }))
  return answer(ctx, `${source.type}/${source.id}/links`, links)
}

export function removeLinks(ctx: Ctx): Reply {
  const found = ties(ctx)
  if (!found) return invalid()
  for (const { ref } of found.targets)
    if (removeLink(ctx.world, found.source, ref)) changed(ctx, 'entity_unlinked', found.source, ref)
  return NO_CONTENT
}
