import { z } from '#zod'

import type { Directory, FieldEncoder } from '../directory.ts'
import { AmoError, isAmoError } from '../errors.ts'
import type { FieldInputs, WriteOptions } from '../fields.ts'
import { Draft } from '../inputs.ts'
import { everyOf, type Page, pagesOf } from '../pages.ts'
import { STAGE_COLOURS } from '../pipelines.ts'
import { checkId, getNamed, removeOne, saysNothing, writeFresh, writeMany, writeOne } from '../requests.ts'
import { filledFieldShape, selfLinks } from '../shapes/common.ts'
import { extra, softObject } from '../shapes/soft.ts'
import { type BuyersSwitch, switchedOff } from './switch.ts'

/* STATUSES (the mode `periodicity`) AND SEGMENTS (the mode `segments`) OF BUYERS. */

const id = z.int().positive()
const whole = z.int().nonnegative()
const text = z.string().min(1)

export const statusShape = softObject({
  id,
  name: z.string(),
  sort: z.int(),
  /** One amo has made itself: it can be neither changed nor removed. */
  is_default: z.boolean(),
  color: extra(z.string().nullable()),
  /** 0 an ordinary one, 1 a purchase is expected, 2 no purchase, 3 closed, 4 bought lately. */
  type: z.int(),
  conditions: extra(z.array(z.unknown()).nullable()),
  account_id: extra(z.int()),
  _links: selfLinks,
})
export type CustomerStatus = z.infer<typeof statusShape>

/* amo puts the values of a segment at the top when it has some, and an empty list under `_embedded` when it has none. */
export const segmentShape = softObject({
  id,
  name: z.string(),
  color: extra(z.string().nullable()),
  created_at: z.int(),
  updated_at: z.int(),
  customers_count: extra(z.int().nullable()),
  account_id: extra(z.int()),
  _links: selfLinks,
  available_products_price_types: z.array(id).nullish(),
  bonus_points_conversion_rate: z.number().nullish(),
  bonus_points_max_discount: z.number().nullish(),
  custom_fields_values: z.array(filledFieldShape).nullish(),
  _embedded: softObject({ custom_fields_values: z.array(filledFieldShape).nullish() }).nullish(),
}).transform(({ custom_fields_values, _embedded, ...segment }) => {
  const values = custom_fields_values ?? _embedded?.custom_fields_values
  return { ...segment, custom_fields_values: values?.length ? values : null }
})
export type Segment = z.infer<typeof segmentShape>

/** The colours amo takes for a status (those of a stage of a pipeline), and for a segment (without `#`). */
export const STATUS_COLORS = STAGE_COLOURS
export const SEGMENT_COLORS = [
  '10599d',
  '2176ff',
  '006acc',
  '07a0c3',
  '247ba0',
  '177e89',
  '046e8f',
  '598381',
  '0c7c59',
  '495f41',
  '00a44b',
  '08605f',
  'bf2600',
  '06d6a0',
  'e14945',
  '79b473',
  'ae003f',
  'a2ad59',
  'cd0f53',
  '8e936d',
  '832161',
  '2e5339',
  'bf126f',
  '6f7c12',
  'ff5376',
  'dd1c1a',
  'bb304e',
  '631d76',
  '9d2b32',
  '4a001f',
  'b118c8',
  '6a0f49',
  '6610f2',
  'b38a58',
  '8963ba',
  '4b3666',
  '932f6d',
  '6b2d5c',
  '6461a0',
  '4f517d',
] as const

const statusInput = z.strictObject({ name: text.max(255), color: z.enum(STATUS_COLORS), sort: whole.optional() })
const statusChange = statusInput.partial()
export type StatusInput = z.input<typeof statusInput>
export type StatusChange = z.input<typeof statusChange>

const fields = z.custom<FieldInputs>((value) => typeof value === 'object' && value !== null).optional()
const segmentParts = {
  color: z.enum(SEGMENT_COLORS).optional(),
  /** The fields of the lists of the type «price» the segment may buy at. */
  available_products_price_types: z.array(id).readonly().optional(),
  bonus_points_conversion_rate: z.number().nonnegative().optional(),
  bonus_points_max_discount: z.number().nonnegative().optional(),
  fields,
}
const segmentInput = z.strictObject({ name: text, ...segmentParts })
const segmentChange = z.strictObject({ name: text.optional(), ...segmentParts })
export type SegmentInput = z.input<typeof segmentInput>
export type SegmentChange = z.input<typeof segmentChange>

export interface CustomerStatuses {
  /** Only in the mode `periodicity`. */
  all: () => Promise<CustomerStatus[]>
  get: (id: number) => Promise<CustomerStatus | null>
  create: (input: StatusInput) => Promise<{ id: number }>
  createMany: (inputs: readonly StatusInput[]) => Promise<{ id: number }[]>
  /** `null`: nothing was named. amo's own statuses and those that do not exist are refused alike (`invalid`, fault `id`). */
  update: (id: number, change: StatusChange) => Promise<CustomerStatus | null>
  /** `false`: there was none. amo moves the buyers of it elsewhere, in its own time. */
  remove: (id: number) => Promise<boolean>
}

export interface Segments {
  /** Only in the mode `segments`, as all of these. */
  pages: (options?: { limit?: number }) => AsyncGenerator<Page<Segment>, void, void>
  all: () => Promise<Segment[]>
  get: (id: number) => Promise<Segment | null>
  create: (input: SegmentInput, options?: WriteOptions) => Promise<Segment>
  createMany: (inputs: readonly SegmentInput[], options?: WriteOptions) => Promise<Segment[]>
  /** `null`: nothing was named. */
  update: (id: number, change: SegmentChange, options?: WriteOptions) => Promise<Segment | null>
  remove: (id: number) => Promise<boolean>
}

const STATUS_LIST = 'GET /api/v4/customers/statuses'
const STATUS = 'GET /api/v4/customers/statuses/{id}'
const STATUS_ADD = 'POST /api/v4/customers/statuses'
const STATUS_EDIT = 'PATCH /api/v4/customers/statuses/{id}'
const STATUS_DROP = 'DELETE /api/v4/customers/statuses/{id}'
const SEGMENT_LIST = 'GET /api/v4/customers/segments'
const SEGMENT = 'GET /api/v4/customers/segments/{id}'
const SEGMENT_ADD = 'POST /api/v4/customers/segments'
const SEGMENT_EDIT = 'PATCH /api/v4/customers/segments/{id}'
const SEGMENT_DROP = 'DELETE /api/v4/customers/segments/{id}'

const created = softObject({ id })

export function createStatuses(gate: BuyersSwitch): CustomerStatuses {
  const { transport } = gate

  async function createMany(inputs: readonly StatusInput[]): Promise<{ id: number }[]> {
    const draft = new Draft(STATUS_ADD)
    const body = inputs.map((input, place) => {
      const at = inputs.length === 1 ? '' : `${place}.`
      const { name, ...rest } = draft.read(statusInput, input, at) ?? {}
      return { ...rest, ...(name !== undefined && { name: draft.text(name, 255, `${at}name`) }) }
    })
    draft.finish()
    if (body.length === 0) return []
    /* amo takes a status while buyers are off, and in the mode of segments: the account is asked anew, and while buyers
       are off the transport of theirs refuses. */
    if ((await gate.modeNow()) === 'segments') throw switchedOff(STATUS_ADD, 'customers_mode')
    return writeMany(transport, STATUS_ADD, { key: 'statuses', shape: created, body })
  }

  async function get(status: number): Promise<CustomerStatus | null> {
    checkId(STATUS, status)
    return getNamed(transport, STATUS, statusShape, { path: { id: status } })
  }

  return {
    all: () => everyOf(transport, { operation: STATUS_LIST, key: 'statuses', shape: statusShape, parts: {} }),
    get,
    async create(input) {
      const [made] = await createMany([input])
      if (!made) throw new AmoError('unknown_outcome', { operation: STATUS_ADD })
      return made
    },
    createMany,
    async update(status, change) {
      checkId(STATUS_EDIT, status)
      const draft = new Draft(STATUS_EDIT)
      const { name, ...rest } = draft.read(statusChange, change) ?? {}
      const body = { ...rest, ...(name !== undefined && { name: draft.text(name, 255, 'name') }) }
      draft.finish()
      if (saysNothing(body)) return null
      return writeOne(transport, STATUS_EDIT, statusShape, { path: { id: status }, body })
    },
    async remove(status) {
      checkId(STATUS_DROP, status)
      try {
        return await removeOne(transport, STATUS_DROP, { path: { id: status } })
      } catch (error) {
        /* amo refuses one of its own and one that is gone with the same words. */
        const isId = isAmoError(error, 'invalid') && error.faults.some(({ path }) => path === 'id')
        if (isId && (await get(status)) === null) return false
        throw error
      }
    },
  }
}

const segmentList = (limit?: number) => ({
  operation: SEGMENT_LIST,
  key: 'segments',
  shape: segmentShape,
  parts: {},
  limit,
})

export function createSegments({ transport }: BuyersSwitch, directory: Directory & FieldEncoder): Segments {
  async function bodyOf(draft: Draft, shape: z.ZodType<SegmentChange>, input: unknown, at: string) {
    const { name, fields: values, ...rest } = draft.read(shape, input, at) ?? {}
    const { custom_fields_values } = await draft.entity(directory, 'segments', { fields: values }, at)
    return {
      ...rest,
      ...(name !== undefined && { name: draft.text(name, 255, `${at}name`) }),
      ...(custom_fields_values !== undefined && { custom_fields_values }),
    }
  }

  async function createMany(inputs: readonly SegmentInput[], options?: WriteOptions): Promise<Segment[]> {
    const build = async () => {
      const draft = new Draft(SEGMENT_ADD, options)
      const body: object[] = []
      for (const [place, input] of inputs.entries()) {
        // oxlint-disable-next-line no-await-in-loop -- the faults are noted in the order of the input
        body.push(await bodyOf(draft, segmentInput, input, inputs.length === 1 ? '' : `${place}.`))
      }
      draft.finish()
      return body
    }
    return writeFresh(directory, build, (body) =>
      writeMany(transport, SEGMENT_ADD, { key: 'segments', shape: segmentShape, body }),
    )
  }

  return {
    pages: ({ limit } = {}) => pagesOf(transport, segmentList(limit)),
    all: () => everyOf(transport, segmentList()),
    async get(segment) {
      checkId(SEGMENT, segment)
      return getNamed(transport, SEGMENT, segmentShape, { path: { id: segment } })
    },
    async create(input, options) {
      const [made] = await createMany([input], options)
      if (!made) throw new AmoError('unknown_outcome', { operation: SEGMENT_ADD })
      return made
    },
    createMany,
    async update(segment, change, options) {
      checkId(SEGMENT_EDIT, segment)
      const build = async () => {
        const draft = new Draft(SEGMENT_EDIT, options)
        const body = await bodyOf(draft, segmentChange, change, '')
        draft.finish()
        return body
      }
      return writeFresh(directory, build, async (body) =>
        saysNothing(body) ? null : writeOne(transport, SEGMENT_EDIT, segmentShape, { path: { id: segment }, body }),
      )
    },
    async remove(segment) {
      checkId(SEGMENT_DROP, segment)
      return removeOne(transport, SEGMENT_DROP, { path: { id: segment } })
    },
  }
}
