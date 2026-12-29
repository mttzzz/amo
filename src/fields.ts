import type { Fault } from './errors.ts'
import type { Field, FilledField } from './shapes.ts'
import { keepable } from './text.ts'

/* VALUES OF CUSTOM FIELDS, WRITING. The kind of the value goes by the type of the field; whatever amo would refuse, bend or
   drop is a problem before the request. How amo takes each type: docs/facts.md, «Writing». */

/** An option of a list goes by its exact text or its id, a phone or mail by its text or with its kind (`MOB`). */
export type FieldPart = string | number | { enum_id: number } | { value: string; enum_code: string }

/**
 * A value to write; `null` clears the field. By the type of the field:
 * - texts and links: a string; a number is written as a text;
 * - numbers and sums: a number or a string like `12.50`; a checkbox: a boolean;
 * - a date and a birthday: `2026-12-31`, that very day in an account anywhere from Hawaii to New Zealand;
 * - date and time: a `Date` or a string with an offset, `2026-12-31T10:00:00+03:00`;
 * - a list: an option; several options, phones, mails: one or an array, **which replaces all there were**;
 * - an address by parts: an array of `{ value, enum_code: 'city' }`, which replaces all parts;
 * - any other type: an array of `{ value: … }` in amo's own words, sent as it is.
 */
export type FieldInput = null | boolean | Date | FieldPart | readonly FieldPart[] | readonly { value: unknown }[]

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

interface EncodedValue {
  value?: unknown
  enum_id?: number
  enum_code?: string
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

  constructor(code: FieldProblem, max?: number) {
    super(code)
    this.code = code
    this.max = max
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
  if (typeof input !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(input) || !isDay(input)) throw new Problem('wrong_kind')
  return `${input}T10:00:00+00:00`
}

/* The 31st of February is the 3rd of March to JavaScript. */
function isDay(input: string): boolean {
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

function option({ enums }: Field, input: unknown): EncodedValue {
  if (input === '') throw new Problem('empty')
  const byId = typeof input === 'object' && input !== null && 'enum_id' in input
  if (!byId && typeof input !== 'string') throw new Problem('wrong_kind')
  const found = enums?.find(({ id, value }) => (byId ? id === input.enum_id : value === input))
  if (!found) throw new Problem('no_such_option')
  return { enum_id: found.id }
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
  switch (field.type) {
    case 'numeric':
    case 'monetary':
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
      return [option(field, input)]
    case 'multiselect':
      return several(input).map((part) => option(field, part))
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
    try {
      if (!field) throw new Problem('unknown_field')
      if (encoded.some(({ field_id }) => field_id === field.id)) throw new Problem('twice')
      const values = input === null ? null : encode(field, input, options)
      encoded.push({ field_id: field.id, values })
      const [kept] = values ?? []
      accepted[key] = TEXTS.has(field.type) && typeof kept?.value === 'string' ? kept.value : input
    } catch (error) {
      if (!(error instanceof Problem)) throw error
      problems.push({ field: key, path: `fields.${key}`, code: error.code, max: error.max })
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
    ?.values.map(({ value }) => value) ?? []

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
