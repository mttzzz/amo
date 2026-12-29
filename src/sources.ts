import { z } from '#zod'

import { AmoError, type Fault } from './errors.ts'
import { everyOf } from './pages.ts'
import {
  afterWrite,
  type Changed,
  changeMany,
  checked,
  checkId,
  getOne,
  removeMany,
  removeOne,
  writeMany,
  writeOne,
} from './requests.ts'
import { selfLinks } from './shapes/common.ts'
import { extra, softObject } from './shapes/soft.ts'
import type { Transport } from './transport.ts'

/* SOURCES: the ways in of an integration's chats and incoming requests, each tied to a pipeline. Only an integration with a
   widget may make them (`switched_off`, `widget`), and each sees its own alone: not those amo has made for it. */

const id = z.int().positive()

const serviceShape = softObject({
  type: z.string(),
  params: z.unknown().optional(),
  pages: z.array(softObject({ id: z.string(), name: z.string().nullish(), link: z.string().nullish() })).optional(),
})

export const sourceShape = softObject({
  id,
  name: z.string(),
  pipeline_id: id,
  external_id: z.string(),
  /** At most one of the integration's: a new one takes the mark from the old. */
  default: z.boolean().optional(),
  origin_code: extra(z.string().nullable()),
  services: z.array(serviceShape).optional(),
  is_error: extra(z.boolean()),
  supports_comments: extra(z.boolean()),
  _links: selfLinks,
})
export type Source = z.infer<typeof sourceShape>

const service = z.strictObject({
  /** `whatsapp` is the one amo documents. It takes others and shows them nowhere. */
  type: z.string().min(1),
  params: z
    .strictObject({
      /** A WhatsApp Business number: templates of chats may be submitted to it. */
      waba: z.boolean().optional(),
      is_supports_list_message: z.boolean().optional(),
    })
    .optional(),
  /** What may be chosen in a button for a site. amo asks for the key even when there is nothing to choose. */
  pages: z
    .array(z.strictObject({ id: z.string().min(1), name: z.string().min(1), link: z.string().min(1) }))
    .readonly(),
})

const common = {
  name: z.string().min(1).max(128),
  /** The main pipeline when none is named. */
  pipeline_id: id.optional(),
  default: z.boolean().optional(),
  origin_code: z.string().min(1).optional(),
  services: z.array(service).readonly().optional(),
}
const sourceInput = z.strictObject({
  ...common,
  /** Your own name for it, unique for the integration and never changed: up to 40 printable ASCII characters. */
  external_id: z.string().regex(/^[\u0020-\u007E]{1,40}$/u),
})
const sourceChange = z.strictObject({ ...common, name: common.name.optional() })

export type SourceInput = z.input<typeof sourceInput>
export type SourceChange = z.input<typeof sourceChange>

export interface SourceFilter {
  external_id?: string | readonly string[]
}

export interface Sources {
  /** All of the integration's: amo gives at most 100 and knows no pages of them. */
  all: (filter?: SourceFilter) => Promise<Source[]>
  get: (id: number) => Promise<Source | null>
  /**
   * A second one with the same `external_id` is `invalid` (`0.external_id`, `SourceAlreadyExists`). After a removal the
   * same `external_id` brings the old source back with its old id **and its old name**, while amo answers with the new one:
   * so what was made is read back, put right and returned as stored. `unknown_outcome`: it is made, or may be, and may
   * still be called by its old name.
   */
  create: (input: SourceInput) => Promise<Source>
  /** At most 50. */
  createMany: (inputs: readonly SourceInput[]) => Promise<Source[]>
  /** `null`: nothing was named, nothing sent. `external_id` cannot be changed, amo would ignore it in silence. */
  update: (id: number, change: SourceChange) => Promise<Source | null>
  /** At most 50. */
  updateMany: (changes: readonly (SourceChange & { id: number })[]) => Promise<Changed[]>
  remove: (id: number) => Promise<boolean>
  /** At most 50; resolves with the ids amo did not have. */
  removeMany: (ids: readonly number[]) => Promise<number[]>
}

const LIST = 'GET /api/v4/sources'
const GET = 'GET /api/v4/sources/{id}'
const ADD = 'POST /api/v4/sources'
const EDIT = 'PATCH /api/v4/sources/{id}'
const EDIT_MANY = 'PATCH /api/v4/sources'
const REMOVE = 'DELETE /api/v4/sources/{id}'
const REMOVE_MANY = 'DELETE /api/v4/sources'
const MOST = 50

const notStored = (faults: Fault[]) => new AmoError('unknown_outcome', { operation: ADD, faults })

export function createSources(transport: Transport): Sources {
  function all({ external_id }: SourceFilter = {}): Promise<Source[]> {
    const many = typeof external_id === 'object'
    const asked = external_id === undefined ? undefined : new Set(many ? external_id : [external_id])
    return everyOf(transport, {
      operation: LIST,
      key: 'sources',
      shape: sourceShape,
      parts: { query: { [many ? 'filter[external_id][]' : 'filter[external_id]']: external_id } },
      fits: (source) => asked?.has(source.external_id) ?? true,
    })
  }
  /* A revived source keeps the name it had, while the answer shows the new one: what was made is read back, put right, and
     told as amo has it stored. */
  async function asStored(made: Source[], wanted: readonly z.output<typeof sourceInput>[]): Promise<Source[]> {
    const found = await all({ external_id: made.map((source) => source.external_id) })
    const stored = new Map(found.map((source) => [source.id, source]))
    const kept = made.map((source, place) => {
      const one = stored.get(source.id)
      if (!one) throw notStored([{ path: String(place), code: 'not_read_back' }])
      return one
    })
    const stale = kept.flatMap((source, place) => {
      const { name, pipeline_id } = wanted[place]!
      const isAsAsked = source.name === name && (pipeline_id === undefined || source.pipeline_id === pipeline_id)
      /* A pipeline nobody has asked for is left as it is. */
      return isAsAsked ? [] : [{ id: source.id, name, ...(pipeline_id !== undefined && { pipeline_id }) }]
    })
    if (stale.length === 0) return kept
    const written = await changeMany(transport, EDIT_MANY, { key: 'sources', body: stale, most: MOST, isWhole: true })
    const lost = written.filter(({ outcome }) => outcome !== 'written')
    if (lost.length > 0)
      throw notStored(lost.map(({ id: lostId, outcome }) => ({ path: String(lostId), code: outcome })))
    const put = new Map(stale.map((change) => [change.id, change]))
    return kept.map((source) => ({ ...source, ...put.get(source.id) }))
  }
  async function createMany(inputs: readonly SourceInput[]): Promise<Source[]> {
    const body = inputs.map((input) => checked(ADD, sourceInput, input))
    const made = await writeMany(transport, ADD, { key: 'sources', shape: sourceShape, body, most: MOST })
    if (made.length === 0) return made
    return afterWrite(ADD, () => asStored(made, body))
  }
  return {
    all,
    async get(sourceId) {
      checkId(GET, sourceId)
      return getOne(transport, GET, sourceShape, { path: { id: sourceId } })
    },
    async create(input) {
      const [made] = await createMany([input])
      return sourceShape.parse(made)
    },
    createMany,
    async update(sourceId, change) {
      checkId(EDIT, sourceId)
      const body = checked(EDIT, sourceChange, change)
      /* amo refuses an empty change. */
      if (Object.values(body).every((value) => value === undefined)) return null
      return writeOne(transport, EDIT, sourceShape, { path: { id: sourceId }, body })
    },
    async updateMany(changes) {
      const body = changes.map(({ id: sourceId, ...change }) => ({
        id: sourceId,
        ...checked(EDIT_MANY, sourceChange, change),
      }))
      return changeMany(transport, EDIT_MANY, { key: 'sources', body, most: MOST, isWhole: true })
    },
    async remove(sourceId) {
      checkId(REMOVE, sourceId)
      return removeOne(transport, REMOVE, { path: { id: sourceId } })
    },
    removeMany: (ids) => removeMany(transport, REMOVE_MANY, ids, { most: MOST }),
  }
}
