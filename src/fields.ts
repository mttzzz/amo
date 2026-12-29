import { z } from '#zod'

import { faultsOf } from './answers.ts'
import type { Fault } from './errors.ts'
import type { FilledField } from './shapes/common.ts'
import type { Field } from './shapes/setup.ts'
import { keepable } from './text.ts'
import { wallClock } from './time.ts'

/* VALUES OF CUSTOM FIELDS, WRITING. The kind of the value goes by the type of the field; whatever amo would refuse, bend or
   drop is a problem before the request. How amo takes each type: docs/facts.md, «Writing». */

/** An option of a list goes by its exact text or its id, a phone or mail by its text or with its kind (`MOB`). */
export type FieldPart = string | number | { enum_id: number } | { value: string; enum_code: string }

/* WHAT ONLY LISTS HAVE, AND THE ADDRESSES OF LEGAL PEOPLE. amo swallows nothing here but an unknown key, which it refuses
   for some and drops for others: the shapes are strict for all. */

const amoId = z.int().positive()
/* amo keeps no characters beyond U+FFFF, and a text of nothing but them is empty. */
const words = z.string().transform(keepable)
const named = words.pipe(z.string().min(1))
/* A price of a product is read back as a string. */
const amount = z.union([z.number(), z.string().regex(/^-?\d+(?:\.\d+)?$/u)])

/* A value amo has given back can be written as it is: its nulls and blanks say nothing and are left out, and so are the
   flags and sums amo reckons itself. */
const said = (value: object): object =>
  Object.fromEntries(
    Object.entries(value).filter(
      ([, one]) => one !== null && one !== undefined && one !== '' && !(Array.isArray(one) && one.length === 0),
    ),
  )
/* amo refuses an empty word in a line, and a word of nothing but what it does not keep is empty only once it is read. */
const itemShape = z
  .strictObject({
    description: words.nullish(),
    /** amo takes an item without a price or a quantity and calls it nought: both are asked for. */
    unit_price: amount,
    quantity: amount,
    sku: words.nullish(),
    unit_type: words.nullish(),
    /** amo may turn a percentage into a sum, and says so in `_embedded.warning.message` of the invoice. */
    discount: z.strictObject({ type: z.enum(['percentage', 'amount']), value: z.number().nonnegative() }).nullish(),
    /** The VAT of the line, percent. With «VAT on top» amo adds it into the line's sum. */
    vat_rate_value: z.number().nonnegative().nullish(),
    /** amo keeps it and counts nothing by it; its own library calls it unsupported. The percentage is `vat_rate_value`. */
    vat_rate_id: z.int().nonnegative().nullish(),
    bonus_points_per_purchase: z.number().nonnegative().nullish(),
    /** An element of the list of products; one that is not there is refused. */
    product_id: amoId.nullish(),
    external_uid: z.string().nullish(),
    metadata: z.array(z.unknown()).nullish(),
    /* amo's own, of a line that was read. */
    total_sum: z.number().nullish(),
    is_discount_recalculated: z.boolean().nullish(),
    is_total_sum_recalculated: z.boolean().nullish(),
  })
  .transform(({ total_sum: _sum, is_discount_recalculated: _discount, is_total_sum_recalculated: _total, ...line }) =>
    said(line),
  )
const linkedShape = z.strictObject({
  entity_id: amoId,
  entity_type: z.enum(['contacts', 'companies', 'catalog_elements']),
  /** Of a link to an element of a list. */
  catalog_id: amoId.optional(),
  name: named.optional(),
})
/* Of a company or a person: the same words serve the legal address of a card and the payer of an invoice. */
const requisites = {
  address: words.optional(),
  real_address: words.optional(),
  bank_account_number: words.optional(),
  director: words.optional(),
  vat_id: words.optional(),
  tax_registration_reason_code: words.optional(),
  kpp: words.optional(),
  bank_code: words.optional(),
  unp: words.optional(),
  bin: words.optional(),
  egrpou: words.optional(),
  mfo: words.optional(),
  oked: words.optional(),
}
const legalShape = z.strictObject({
  name: named,
  /** 1 private, 2 legal. */
  entity_type: z.union([z.literal(1), z.literal(2)]).optional(),
  ...requisites,
  external_uid: z.string().optional(),
})
/* Either a link to a card, whose name and address amo takes and drops yours, or words of one's own. */
const payerShape = z.union([
  z.strictObject({ entity_id: amoId, entity_type: z.enum(['contacts', 'companies']), name: named.optional() }),
  z.strictObject({ name: named, ...requisites, type: z.enum(['legal', 'individual']).optional() }),
])
const supplierShape = z.strictObject({ entity_id: amoId })
/* amo leaves a file without its uuid as it was, without a word. */
const fileShape = z
  .strictObject({
    file_uuid: z.string().min(1),
    version_uuid: z.string().optional(),
    file_name: named.optional(),
    file_size: z.int().nonnegative().optional(),
    is_deleted: z.boolean().optional(),
  })
  .transform(({ is_deleted: _gone, ...file }) => file)
const chainedShape = z.strictObject({ catalog_id: amoId, catalog_element_id: amoId })

export type ItemInput = z.input<typeof itemShape>
export type LinkedEntityInput = z.input<typeof linkedShape>
export type LegalEntityInput = z.input<typeof legalShape>
export type PayerInput = z.input<typeof payerShape>
export type SupplierInput = z.input<typeof supplierShape>
export type FileInput = z.input<typeof fileShape>
export type ChainedInput = z.input<typeof chainedShape>

/**
 * A value to write; `null` clears the field. By the type of the field:
 * - texts and links: a string; a number is written as a text;
 * - numbers, sums and prices of products: a number or a string like `12.50`; a checkbox: a boolean;
 * - a date and a birthday: `2026-12-31`, that very day in an account anywhere from Hawaii to New Zealand;
 * - date and time: a `Date` or a string with an offset, `2026-12-31T10:00:00+03:00`;
 * - a list, a category of products: an option; several options, phones, mails: one or an array, **which replaces all
 *   there were**;
 * - an address by parts: an array of `{ value, enum_code: 'city' }`, which replaces all parts;
 * - the items of an invoice (`ItemInput`): one or an array, which replaces all there were;
 * - a link (`LinkedEntityInput`), a payer, a supplier, a legal address, a file: one object;
 * - catalogs chained to a deal or a buyer (`ChainedInput`): one or an array of five at most;
 * - any other type, and every type above that takes objects: an array of `{ value: … }` in amo's own words, sent as it is.
 */
export type FieldInput =
  | null
  | boolean
  | Date
  | FieldPart
  | ItemInput
  | LinkedEntityInput
  | PayerInput
  | SupplierInput
  | LegalEntityInput
  | FileInput
  | ChainedInput
  | readonly FieldPart[]
  | readonly ItemInput[]
  | readonly ChainedInput[]
  | readonly { value: unknown }[]

/** By the id of the field or its code (`UTM_SOURCE`, `PHONE`). */
export type FieldInputs = Readonly<Record<number | string, FieldInput>>

export interface WriteOptions {
  /** Cut a text that is longer than amo takes, instead of refusing it. */
  cut?: boolean
}

export type FieldProblem =
  | 'unknown_field'
  /** Named twice: by its id and by its code. */
  | 'twice'
  /** An empty string or array. To clear a field, write `null`. */
  | 'empty'
  | 'wrong_kind'
  | 'too_long'
  | 'no_such_option'
  /** Two options of a category have this text: give the `enum_id`. */
  | 'ambiguous'
  | 'too_many'

interface EncodedValue {
  value?: unknown
  enum_id?: number
  enum_code?: string
  catalog_id?: number
  catalog_element_id?: number
}

export interface EncodedField {
  field_id: number
  values: EncodedValue[] | null
}

export interface EncodedFields {
  encoded: EncodedField[]
  /** The good ones of the inputs; a text that was cut stands here as it was cut. */
  accepted: Record<string, FieldInput>
  problems: (Fault & { field: string; code: FieldProblem })[]
}

/* In characters; amo refuses what is longer. An address in one line has no limit we have met. */
const TEXT_LIMITS: Readonly<Record<string, number>> = { text: 256, url: 2000, textarea: 26_000 }
const TEXTS: ReadonlySet<string> = new Set(['text', 'url', 'textarea', 'streetaddress', 'tracking_data'])

class Problem extends Error {
  readonly code: FieldProblem
  readonly max: number | undefined
  /** Where in the value, after the name of the field: `.0.discount.type`. */
  readonly at: string

  constructor(code: FieldProblem, max?: number, at = '') {
    super(code)
    this.code = code
    this.max = max
    this.at = at
  }
}

function text(field: Field, input: unknown, { cut }: WriteOptions): string {
  if (typeof input !== 'string' && !Number.isFinite(input)) throw new Problem('wrong_kind')
  const value = keepable(String(input))
  if (value.trim() === '') throw new Problem('empty')
  const max = TEXT_LIMITS[field.type]
  if (max === undefined || value.length <= max) return value
  if (!cut) throw new Problem('too_long', max)
  return value.slice(0, max)
}

function number(input: unknown): unknown {
  if (input === '') throw new Problem('empty')
  const isNumeric = typeof input === 'string' ? /^-?\d+(?:\.\d+)?$/u.test(input) : Number.isFinite(input)
  if (!isNumeric) throw new Problem('wrong_kind')
  /* A long number in a string stays one: JavaScript would round it. */
  return input
}

/* amo cuts a moment to midnight by the clock of the account. Ten in the morning of UTC is the same day everywhere from
   Hawaii to New Zealand, so the account's zone need not be known. */
function day(input: unknown): string {
  if (input === '') throw new Problem('empty')
  if (typeof input !== 'string' || !isDay(input)) throw new Problem('wrong_kind')
  return `${input}T10:00:00+00:00`
}

/* `2026-12-31`, and a day that there is: the 31st of February is the 3rd of March to JavaScript. */
function isDay(input: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(input)) return false
  const date = new Date(`${input}T00:00:00Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(input)
}

function moment(input: unknown): number {
  if (input === '') throw new Problem('empty')
  const hasOffset = typeof input === 'string' && /T.+(?:Z|[+-]\d{2}:\d{2})$/u.test(input) && isDay(input.slice(0, 10))
  if (!hasOffset && !(input instanceof Date)) throw new Problem('wrong_kind')
  const time = new Date(input).getTime()
  if (Number.isNaN(time)) throw new Problem('wrong_kind')
  return Math.floor(time / 1000)
}

function option(options: Field['enums'] | Field['nested'], input: unknown): EncodedValue {
  if (input === '') throw new Problem('empty')
  const byId = typeof input === 'object' && input !== null && 'enum_id' in input
  if (!byId && typeof input !== 'string') throw new Problem('wrong_kind')
  const [found, other] = options?.filter(({ id, value }) => (byId ? id === input.enum_id : value === input)) ?? []
  if (!found) throw new Problem('no_such_option')
  /* Categories under different parents may bear one name. */
  if (other) throw new Problem('ambiguous')
  return { enum_id: found.id }
}

/** `{ value }` around an object of amo's own shape. */
function object<T>(shape: z.ZodType<T>, input: unknown, at = ''): T {
  const parsed = shape.safeParse(
    typeof input === 'object' && input !== null && !Array.isArray(input) ? said(input) : input,
  )
  if (parsed.success) return parsed.data
  const [fault] = faultsOf(parsed.error)
  throw new Problem('wrong_kind', undefined, fault?.path ? `${at}.${fault.path}` : at)
}

/* Whoever writes amo's own words is not second-guessed. */
const isRaw = (input: unknown): input is readonly { value: unknown }[] =>
  Array.isArray(input) &&
  input.length > 0 &&
  input.every((part) => typeof part === 'object' && part !== null && 'value' in part)

/* What has one object as its value. */
const OBJECTS: Readonly<Record<string, z.ZodType<object>>> = {
  linked_entity: linkedShape,
  payer: payerShape,
  supplier: supplierShape,
  legal_entity: legalShape,
  file: fileShape,
}

/* A phone, a mail, a part of an address. */
function labelled({ enums }: Field, input: unknown, fallback?: string): EncodedValue {
  const isPair = typeof input === 'object' && input !== null && 'value' in input && 'enum_code' in input
  const given = isPair ? input.value : input
  const code = isPair ? input.enum_code : fallback
  if (typeof given !== 'string' || typeof code !== 'string') throw new Problem('wrong_kind')
  const value = keepable(given)
  if (value.trim() === '') throw new Problem('empty')
  if (!enums?.some((kind) => kind.value === code)) throw new Problem('no_such_option')
  return { value, enum_code: code }
}

function several(input: unknown): readonly unknown[] {
  const parts: readonly unknown[] = Array.isArray(input) ? input : [input]
  if (parts.length === 0) throw new Problem('empty')
  return parts
}

function encode(field: Field, input: unknown, options: WriteOptions): EncodedValue[] {
  if (TEXTS.has(field.type)) return [{ value: text(field, input, options) }]
  const shape = OBJECTS[field.type]
  if (shape) return isRaw(input) ? [...input] : [{ value: object(shape, input) }]
  switch (field.type) {
    case 'items':
      if (isRaw(input)) return [...input]
      return several(input).map((part, place) => ({ value: object(itemShape, part, `.${place}`) }))
    case 'chained_list': {
      const chains = several(input)
      if (chains.length > 5) throw new Problem('too_many', 5)
      return chains.map((part, place) => object(chainedShape, part, `.${place}`))
    }
    case 'category':
      return [option(field.nested, input)]
    case 'numeric':
    case 'monetary':
    case 'price':
      return [{ value: number(input) }]
    case 'checkbox':
      if (typeof input !== 'boolean') throw new Problem('wrong_kind')
      return [{ value: input }]
    case 'date':
    case 'birthday':
      return [{ value: day(input) }]
    case 'date_time':
      return [{ value: moment(input) }]
    case 'select':
    case 'radiobutton':
      return [option(field.enums, input)]
    case 'multiselect':
      return several(input).map((part) => option(field.enums, part))
    case 'multitext':
      return several(input).map((part) => labelled(field, part, 'WORK'))
    case 'smart_address':
      return several(input).map((part) => labelled(field, part))
    default:
      return several(input).map((part) => {
        if (typeof part !== 'object' || part === null || !('value' in part)) throw new Problem('wrong_kind')
        return part
      })
  }
}

export const findField = (fields: readonly Field[], idOrCode: number | string): Field | undefined =>
  fields.find(({ id, code }) => String(id) === String(idOrCode) || (code != null && code === idOrCode))

export function encodeFields(fields: readonly Field[], inputs: FieldInputs, options: WriteOptions = {}): EncodedFields {
  const encoded: EncodedField[] = []
  const accepted: Record<string, FieldInput> = {}
  const problems: EncodedFields['problems'] = []
  for (const [key, input] of Object.entries(inputs)) {
    const field = findField(fields, key)
    const name = field && { name: field.name }
    try {
      if (!field) throw new Problem('unknown_field')
      if (encoded.some(({ field_id }) => field_id === field.id)) throw new Problem('twice')
      const values = input === null ? null : encode(field, input, options)
      encoded.push({ field_id: field.id, values })
      const [kept] = values ?? []
      accepted[key] = TEXTS.has(field.type) && typeof kept?.value === 'string' ? kept.value : input
    } catch (error) {
      if (!(error instanceof Problem)) throw error
      problems.push({ field: key, path: `fields.${key}${error.at}`, code: error.code, max: error.max, ...name })
    }
  }
  return { encoded, accepted, problems }
}

/* READING. */

interface WithFields {
  custom_fields_values: readonly FilledField[] | null
}

/** All values of a field as amo gave them; an empty list when it is not filled in. */
export const fieldValues = ({ custom_fields_values: filled }: WithFields, idOrCode: number | string): unknown[] =>
  filled
    ?.find(({ field_id, field_code }) => String(field_id) === String(idOrCode) || field_code === String(idOrCode))
    /* A chain of lists (`chained_list`) has no `value`: the entry is the value. */
    ?.values.map((one) => (one.value === undefined ? one : one.value)) ?? []

/** The first value of a field: numbers come as strings, dates as seconds (see `dayOf`), options as their text. */
export const fieldValue = (entity: WithFields, idOrCode: number | string): unknown => fieldValues(entity, idOrCode)[0]

const texts = (values: readonly unknown[]): string[] => values.filter((value) => typeof value === 'string')

export const phonesOf = (entity: WithFields): string[] => texts(fieldValues(entity, 'PHONE'))
export const emailsOf = (entity: WithFields): string[] => texts(fieldValues(entity, 'EMAIL'))

/** The day (`2026-12-31`) of a date or birthday field: amo gives midnight by the clock of the account, whichever it is. */
export function dayOf(seconds: number): string {
  /* From New Zealand to Hawaii it falls between 11:00 UTC of the day before and 10:00 of the day itself. */
  return new Date((seconds + 13.5 * 3600) * 1000).toISOString().slice(0, 10)
}

/**
 * The first second of a day (`2026-12-01`) by the clock of a time zone, for the ranges of the lists, which take seconds and
 * include both ends: `created: { from: startOfDay('2026-12-01', zone), to: startOfDay('2027-01-01', zone) - 1 }` is December.
 * The zone of the account: `(await amo.directory.account())._embedded.datetime_settings.timezone`.
 */
export function startOfDay(date: string, zone: string): number {
  if (!isDay(date)) throw new RangeError(`not a day: ${date}`)
  const clock = wallClock(zone)
  const midnight = Date.parse(`${date}T00:00:00Z`)
  /* Midnight by the offset of the day before and by that of the day after. Where clocks are moved around midnight, one of
     the two may read the day before (it is left out), or both read midnight, and the earlier one begins the day. */
  const starts = [midnight - 86_400_000, midnight + 86_400_000].map((near) => midnight - (clock(near) - near))
  return Math.min(...starts.filter((start) => clock(start) >= midnight)) / 1000
}
