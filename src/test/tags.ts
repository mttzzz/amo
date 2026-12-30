// The tags of an account. Deals and buyers have their own lists, contacts and companies share one.

import { badBody, batch } from './cards.ts'
import { readFilters } from './list.ts'
import {
  type Ctx,
  fail,
  type FieldError,
  isNothing,
  isObject,
  type ItemErrors,
  link,
  NO_CONTENT,
  problem,
  refused,
  type Reply,
  requestId,
} from './reply.ts'
import type { EntityType, Tag } from './types.ts'
import { cutShort } from './values.ts'
import { nextId, tagList } from './world.ts'

type Kind = EntityType | 'customers'

const COLORS = new Set(
  (
    'EBEBEB D0D0D0 F2DDF7 D1A4DC FF8F92 FFC8C8 C7DB8C DDEBB5 8699DA AABDFF FFCE5A FFE193 90CDB0 C6F4DE A9A5D7 D8D5FF ' +
    '86C0FC 832161 6A0F49 0C7C59 10599D 9D2B32 247BA0'
  ).split(' '),
)
const AT_ONCE = 250
const DEFAULT_LIMIT = 250

/** Only the tags of deals have a colour, and only theirs are shown with one. */
const view = (kind: Kind, { id, name, color }: Tag) =>
  kind === 'leads' ? { id, name, color: color ?? null } : { id, name }

export function listTags(ctx: Ctx): Reply {
  const kind = ctx.params[0] as Kind
  const filters = ctx.noFilters ? new Map() : readFilters(ctx.query)
  let tags = [...ctx.world.tags[tagList(kind)]]
  for (const [name, parts] of filters) {
    const values: string[] = parts.map((part: { value: string }) => part.value)
    const [value = ''] = values
    if (isNothing(value)) for (const { param } of parts) ctx.ignore(param)
    else if (name === 'id') tags = tags.filter((tag) => values.includes(String(tag.id)))
    else if (name === 'name')
      // One name; a list of them finds nothing.
      tags = parts[0].keys.length > 0 ? [] : tags.filter((tag) => tag.name.toLowerCase() === value.toLowerCase())
    else if (name === 'query') tags = tags.filter((tag) => tag.name.toLowerCase().includes(value.toLowerCase()))
    else for (const part of parts) ctx.ignore(part.param)
  }
  // A blank is searched for here, unlike in the lists of cards.
  const query = ctx.query.get('query') ?? ''
  if (query === '0') ctx.ignore('query=0')
  else if (query) tags = tags.filter((tag) => tag.name.toLowerCase().includes(query.toLowerCase()))
  tags = tags.toSorted((a, b) => a.id - b.id)

  const limit = Math.min(Number(ctx.query.get('limit')) || DEFAULT_LIMIT, AT_ONCE)
  const page = ctx.firstPage ? 1 : Number(ctx.query.get('page')) || 1
  const shown = tags.slice((page - 1) * limit, page * limit)
  if (shown.length === 0) return NO_CONTENT
  const next = tags.length > page * limit ? link(ctx, `${kind}/tags`).self : undefined
  return {
    status: 200,
    list: 'tags',
    json: {
      _page: page,
      _links: { ...link(ctx, `${kind}/tags`), next },
      _embedded: { tags: shown.map((tag) => view(kind, tag)) },
    },
  }
}

export function createTags(ctx: Ctx): Reply {
  const kind = ctx.params[0] as Kind
  const items = batch(ctx)
  if (!items) return badBody(ctx)
  if (items.length > AT_ONCE) return problem(400, `Request data  should contain ${AT_ONCE} elements or less`)
  const faults: ItemErrors[] = []
  for (const [index, item] of items.entries()) {
    const errors: FieldError[] = []
    if (item.name === undefined) fail(errors, 'FieldMissing', 'name')
    // A colour is of deals; of the others amo does not look at it.
    const color = isObject(item) ? item.color : undefined
    if (kind === 'leads' && color !== undefined && color !== null && !(typeof color === 'string' && COLORS.has(color)))
      fail(errors, 'NotSupportedChoice', 'color')
    if (errors.length > 0) faults.push({ request_id: requestId(item, index), errors })
  }
  if (faults.length > 0) return refused(faults)

  const tags = ctx.world.tags[tagList(kind)]
  const answered = new Map<number, unknown>()
  for (const [index, item] of items.entries()) {
    // Cut at a four-byte character and at 255; an empty name is taken.
    const name = Array.from(cutShort(String(item.name)))
      .slice(0, 255)
      .join('')
    let tag = tags.find((one) => one.name === name)
    if (!tag) {
      const color = kind === 'leads' && typeof item.color === 'string' ? item.color : null
      tag = { id: nextId(ctx.world, new Set(tags.map((one) => one.id))), name, color }
      tags.push(tag)
    }
    // One name named twice is answered once; a tag that is there keeps its colour.
    if (!answered.has(tag.id)) answered.set(tag.id, { ...view(kind, tag), request_id: requestId(item, index) })
  }
  const made = [...answered.values()]
  return { status: 200, list: 'tags', json: { _total_items: made.length, _embedded: { tags: made } } }
}
