import { z } from '#zod'

import { AmoError } from './errors.ts'
import type { WriteOptions } from './fields.ts'
import { Draft, NAME_LIMIT } from './inputs.ts'
import { type Page, pagesOf } from './pages.ts'
import { checked, writeMany } from './requests.ts'
import { extra, softObject } from './shapes/soft.ts'
import type { Transport } from './transport.ts'

/* THE TAGS OF AN ACCOUNT. Deals and buyers have their own, **contacts and companies share one list**. A tag is put on a card
   and taken off it by `update`; only `private.remove` takes it out of the account. */

export type TagsOf = 'leads' | 'contacts' | 'companies' | 'customers'

/** The colours a tag of a deal may have. */
export const TAG_COLORS = [
  'EBEBEB',
  'D0D0D0',
  'F2DDF7',
  'D1A4DC',
  'FF8F92',
  'FFC8C8',
  'C7DB8C',
  'DDEBB5',
  '8699DA',
  'AABDFF',
  'FFCE5A',
  'FFE193',
  '90CDB0',
  'C6F4DE',
  'A9A5D7',
  'D8D5FF',
  '86C0FC',
  '832161',
  '6A0F49',
  '0C7C59',
  '10599D',
  '9D2B32',
  '247BA0',
] as const
export type TagColor = (typeof TAG_COLORS)[number]

const tagShape = softObject({
  id: z.int().positive(),
  name: z.string(),
  /** Only of the tags of deals. */
  color: extra(z.string().nullable()),
})
export type Tag = z.infer<typeof tagShape>

/** A name, or a name with a colour (of deals only). */
export type TagInput = string | { name: string; color?: TagColor }

export interface TagOptions {
  /** A part of the name, whatever the case. */
  query?: string
  /** The whole name, whatever the case; amo takes one. */
  name?: string
  id?: readonly number[]
  limit?: number
}

export interface Tags {
  pages: (options?: TagOptions) => AsyncGenerator<Page<Tag>, void, void>
  /** A tag that is there is answered as it is, its colour kept: this may be sent again. */
  create: (input: TagInput, options?: WriteOptions) => Promise<Tag>
  /** 250 at most. One name twice is one tag. In the order given. */
  createMany: (inputs: readonly TagInput[], options?: WriteOptions) => Promise<Tag[]>
}

const LIST = 'GET /api/v4/{entity_type}/tags'
const ADD = 'POST /api/v4/{entity_type}/tags'
const tagInput = z.union([
  z.string().min(1),
  z.strictObject({ name: z.string().min(1), color: z.enum(TAG_COLORS).optional() }),
])
/* PHP takes "0" for nothing: amo would leave the filter out and give every tag. */
const NOTHING = '0'
const tagOptions = z.strictObject({
  query: z.string().min(1).optional(),
  name: z.string().min(1).optional(),
  id: z.array(z.int().positive()).readonly().optional(),
  limit: z.int().positive().optional(),
})

export function createTags(transport: Transport, entity_type: TagsOf): Tags {
  async function createMany(inputs: readonly TagInput[], options?: WriteOptions): Promise<Tag[]> {
    const draft = new Draft(ADD, options)
    const wanted = inputs.map((input, index) => {
      const given = draft.read(tagInput, input, `${index}.`)
      const { name = '', color } = typeof given === 'string' ? { name: given } : (given ?? {})
      /* amo takes an empty name and keeps a tag without one; and it cuts a long one in silence. */
      const kept = given === undefined ? '' : draft.text(name, NAME_LIMIT, `${index}.name`)
      if (color !== undefined && entity_type !== 'leads') draft.fault(`${index}.color`, 'not_for_these')
      return { name: kept, color }
    })
    /* amo answers one name named twice once. */
    const unique = new Map<string, { name: string; color?: TagColor }>()
    for (const [index, tag] of wanted.entries()) {
      const before = unique.get(tag.name)
      if (before?.color && tag.color && before.color !== tag.color) draft.fault(`${index}.color`, 'twice')
      unique.set(tag.name, { name: tag.name, color: before?.color ?? tag.color })
    }
    draft.finish()
    const body = [...unique.values()]
    const made = await writeMany(transport, ADD, {
      key: 'tags',
      shape: tagShape,
      path: { entity_type },
      body,
      isBatch: true,
      /* A fault of amo's is named by the first of those who gave the name. */
      placeOf: (element) => wanted.findIndex(({ name }) => name === body[element]?.name),
    })
    const byName = new Map(body.map(({ name }, index) => [name, made[index]]))
    return wanted.map(({ name }) => {
      const tag = byName.get(name)
      if (!tag) throw new AmoError('unknown_outcome', { operation: ADD })
      return tag
    })
  }

  return {
    pages(options = {}) {
      const { query, name, id, limit } = checked(LIST, tagOptions, options)
      const nothing = Object.entries({ query, name }).filter(([, text]) => text === NOTHING)
      if (nothing.length > 0) {
        throw new AmoError('invalid', {
          operation: LIST,
          faults: nothing.map(([path]) => ({ path, code: 'too_short' })),
        })
      }
      const asked = id && new Set(id)
      return pagesOf(transport, {
        operation: LIST,
        key: 'tags',
        shape: tagShape,
        parts: { path: { entity_type }, query: { query, 'filter[name]': name, 'filter[id][]': id } },
        limit,
        fits: (tag) =>
          (asked?.has(tag.id) ?? true) && (name === undefined || tag.name.toLowerCase() === name.toLowerCase()),
      })
    },

    async create(input, options) {
      const [tag] = await createMany([input], options)
      if (!tag) throw new AmoError('unknown_outcome', { operation: ADD })
      return tag
    },

    createMany,
  }
}
