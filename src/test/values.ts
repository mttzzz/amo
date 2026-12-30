// Custom field values: what amo takes, what it refuses and what it silently changes.

import { fail, isInt, isObject, mistyped, numbered, overlong, type FieldError, type Kind } from './reply.ts'
import type { CustomField, CustomFieldValue, Drive, Enum, FieldValue } from './types.ts'

/** A character of four bytes: amo's database keeps none. */
const FOUR_BYTES = /[\u{10000}-\u{10FFFF}]/gu

/** From most texts such characters are dropped in silence… */
export const dropped = (text: string) => text.replace(FOUR_BYTES, '')

/** The spaces around a name go as with PHP's `trim`: a no-break space stays. */
export const phpTrim = (text: string) => text.replace(/^[ \t\n\r\v]+|[ \t\n\r\v]+$/g, '')

/** …and some texts end at the first of them, the tail lost. */
export function cutShort(text: string): string {
  const end = text.search(FOUR_BYTES)
  return end < 0 ? text : text.slice(0, end)
}

/** amo makes a person's name out of its parts when it is given none. */
export const fullName = (first: unknown, last: unknown) =>
  [first, last]
    .filter((part) => typeof part === 'string' && part !== '')
    .join(' ')
    .trim()

/** Lengths are counted in characters, not in UTF-16 units. */
export const tooLong = (text: string, max: number) => text.length > max && Array.from(text).length > max

/** How far a time zone is ahead of UTC at an instant, in milliseconds. */
export function zoneOffset(instant: number, zone: string): number {
  const name = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset' })
    .formatToParts(instant)
    .find((part) => part.type === 'timeZoneName')?.value
  const found = /(?<sign>[+-])(?<hours>\d\d):(?<minutes>\d\d)/.exec(name ?? '')?.groups
  if (!found) return 0
  return (found.sign === '-' ? -1 : 1) * (Number(found.hours) * 60 + Number(found.minutes)) * 60_000
}

function midnight(seconds: number, zone: string): number {
  const day = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(seconds * 1000)
  const wall = Date.parse(`${day}T00:00:00Z`)
  return (wall - zoneOffset(wall - zoneOffset(wall, zone), zone)) / 1000
}

const TEXT_LIMITS: Record<string, number> = { text: 256, textarea: 26_000, url: 2000 }
const MANY = new Set(['multitext', 'multiselect', 'category', 'smart_address', 'chained_list', 'items'])
const FILE_KEYS = new Set(['file_uuid', 'version_uuid', 'file_name', 'file_size'])
const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i

/** What amo keeps of a value of a field of the type `file`: name, size and the main version it takes from the file itself,
 *  of a uuid of no file it keeps what was sent. */
function fileValue(value: Record<string, unknown>, at: string, errors: FieldError[], drive?: Drive) {
  const strangers = Object.keys(value).filter((key) => !FILE_KEYS.has(key))
  for (const key of strangers) {
    errors.push({ code: 'FieldNotExpected', path: `${at}.${key}`, detail: 'This field was not expected.' })
  }
  const { file_uuid } = value
  if (file_uuid === undefined) fail(errors, 'FieldMissing', `${at}.file_uuid`)
  else if (typeof file_uuid !== 'string' || !UUID.test(file_uuid)) {
    const code = '51120b12-a2bc-41bf-aa53-cd73daf330d0'
    errors.push({ code, path: `${at}.file_uuid`, detail: 'This is not a valid UUID.' })
  }
  if (strangers.length > 0 || typeof file_uuid !== 'string' || !UUID.test(file_uuid)) return undefined
  const file = drive?.files.get(file_uuid)
  const version = file?.versions.find((one) => one.uuid === file.main)
  // Of a file it does not know amo keeps what was sent, the rest empty.
  if (!version) return { value: { version_uuid: '', file_name: '', file_size: 0, ...value, is_deleted: false } }
  const taken = {
    version_uuid: version.uuid,
    file_name: version.extension ? `${version.name}.${version.extension}` : version.name,
    file_size: version.content.byteLength,
  }
  return { value: { ...value, ...taken, is_deleted: false } }
}
export const ADDRESS_PARTS = ['address_line_1', 'address_line_2', 'city', 'state', 'zip', 'country']
/** The types whose values say whether amo has computed them. */
const COMPUTABLE = new Set(
  'text numeric checkbox date date_time birthday url textarea streetaddress tracking_data'.split(' '),
)
/** A company as a field: amo gives back every part, `null` where nothing was told. */
export const LEGAL_PARTS = [
  'name',
  'entity_type',
  'vat_id',
  'tax_registration_reason_code',
  'address',
  'kpp',
  'bank_code',
  'external_uid',
  'unp',
  'bin',
  'egrpou',
  'real_address',
  'mfo',
  'bank_account_number',
  'oked',
  'director',
]
const NUMBER = /^-?\d+(?:\.\d+)?$/
const RFC3339 = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/

/** `undefined`: the value leaves nothing behind (or is refused, then `errors` has grown). */
function parseValue(
  field: CustomField,
  item: Record<string, unknown>,
  zone: string,
  at: string,
  errors: FieldError[],
  drive?: Drive,
): FieldValue | undefined {
  const { value } = item
  const wrong = (code: 'NotSupportedChoice' | 'FieldMissing', key = 'value') => {
    fail(errors, code, `${at}.${key}`)
    return undefined
  }
  const expected = (kind: Kind) => {
    mistyped(errors, `${at}.value`, kind)
    return undefined
  }
  /* The options of a category stand in its tree. */
  const options: readonly Enum[] | null | undefined = field.type === 'category' ? field.nested : field.enums
  const option = (matches: (option: Enum) => boolean) => options?.find(matches)

  switch (field.type) {
    case 'chained_list': {
      /* Bare, without `value`; an element that is not there amo takes all the same. */
      for (const key of ['catalog_id', 'catalog_element_id']) if (item[key] === undefined) wrong('FieldMissing', key)
      if (value !== undefined)
        errors.push({ code: 'FieldNotExpected', path: `${at}.value`, detail: 'This field was not expected.' })
      if (item.catalog_id === undefined || item.catalog_element_id === undefined || value !== undefined)
        return undefined
      return { value, catalog_id: Number(item.catalog_id), catalog_element_id: Number(item.catalog_element_id) }
    }
    case 'text':
    case 'textarea':
    case 'url':
    case 'streetaddress':
    case 'tracking_data': {
      if (value === null) return undefined
      if (typeof value !== 'string') return expected('string')
      const text = field.type === 'tracking_data' ? cutShort(value.trim()) : dropped(value).trim()
      if (!text) return undefined
      const max = TEXT_LIMITS[field.type]
      if (max && tooLong(text, max)) {
        overlong(errors, `${at}.value`, max)
        return undefined
      }
      return { value: field.type === 'url' && !/^[a-z][a-z\d+.-]*:/i.test(text) ? `http://${text}` : text }
    }
    case 'numeric':
    case 'monetary':
    case 'price': {
      if (value === '') return undefined
      /* A price takes a comma for a point, a number does not. */
      const written = field.type === 'price' && typeof value === 'string' ? value.replace(',', '.') : value
      const number = typeof written === 'number' || (typeof written === 'string' && NUMBER.test(written))
      return number && Number.isFinite(Number(written)) ? { value: String(Number(written)) } : expected('numeric')
    }
    case 'checkbox':
      if (typeof value !== 'boolean') return expected('bool')
      return value ? { value } : undefined
    case 'date':
    case 'date_time':
    case 'birthday': {
      let seconds = Number.NaN
      if (isInt(value)) seconds = value
      else if (typeof value === 'string' && RFC3339.test(value)) seconds = Math.floor(Date.parse(value) / 1000)
      if (Number.isNaN(seconds)) {
        if (value === null) fail(errors, 'NotNullable', `${at}.value`)
        fail(errors, 'InvalidDateFormat', `${at}.value`)
        return undefined
      }
      return { value: field.type === 'date_time' ? seconds : midnight(seconds, zone) }
    }
    case 'select':
    case 'radiobutton':
    case 'multiselect':
    case 'category': {
      const byId = item.enum_id !== undefined && item.enum_id !== null
      const found = option((one) => (byId ? one.id === item.enum_id : one.value === value))
      if (!found) return wrong('NotSupportedChoice', byId ? 'enum_id' : 'value')
      return { value: found.value, enum_id: found.id, enum_code: found.code ?? null }
    }
    case 'multitext': {
      // A phone may come as a number and is kept as a string.
      if (typeof value !== 'string' && typeof value !== 'number') return expected('string')
      const text = cutShort(String(value).trim())
      if (!text) return undefined
      const byId = item.enum_id !== undefined && item.enum_id !== null
      const found = byId
        ? option((one) => one.id === item.enum_id)
        : (option((one) => one.value === (item.enum_code ?? 'WORK')) ?? (item.enum_code ? undefined : field.enums?.[0]))
      if (!found) return wrong('NotSupportedChoice', byId ? 'enum_id' : 'enum_code')
      return { value: text, enum_id: found.id, enum_code: found.value }
    }
    case 'smart_address': {
      if (typeof item.enum_code !== 'string') {
        errors.push({ code: 'Numbered', path: `${at}.enum_code`, detail: numbered(210) })
        return undefined
      }
      const part = ADDRESS_PARTS.indexOf(item.enum_code)
      if (part < 0) return wrong('NotSupportedChoice', 'enum_code')
      if (typeof value !== 'string') return expected('string')
      const text = dropped(value).trim()
      return text ? { value: text, enum_id: part + 1, enum_code: item.enum_code } : undefined
    }
    case 'legal_entity':
      if (value === null) return undefined
      if (!isObject(value)) return expected('array')
      return { value: Object.fromEntries(LEGAL_PARTS.map((part) => [part, value[part] ?? null])) }
    case 'file':
      if (value === null) return undefined
      return isObject(value) ? fileValue(value, `${at}.value`, errors, drive) : expected('array')
    default:
      if (value === undefined) return wrong('FieldMissing')
      return value === null || value === '' ? undefined : { value }
  }
}

/** The values a field is left with: an empty list clears it, `undefined` means refused. */
function parseValues(
  field: CustomField,
  values: unknown,
  zone: string,
  at: string,
  errors: FieldError[],
  drive?: Drive,
): FieldValue[] | undefined {
  if (values === null) return []
  const before = errors.length
  if (values === undefined) fail(errors, 'FieldMissing', at)
  else if (!Array.isArray(values)) mistyped(errors, at, 'array')
  else if (values.length === 0) fail(errors, 'TooFew', at)
  else if (values.length > 1 && !MANY.has(field.type)) fail(errors, 'TooMany', at)
  if (errors.length > before || !Array.isArray(values)) return undefined
  const parsed: FieldValue[] = []
  for (const [index, item] of values.entries()) {
    if (!isObject(item)) mistyped(errors, `${at}.${index}`, 'array')
    else {
      const value = parseValue(field, item, zone, `${at}.${index}`, errors, drive)
      if (value) parsed.push(value)
    }
  }
  if (errors.length > before) return undefined
  if (field.type !== 'multitext' && field.type !== 'multiselect') return parsed
  // Phones and mails come back in the order of their kinds, options in that of the field's list, not as written.
  const place = new Map(field.enums?.map((one) => [one.id, one.sort]))
  return parsed.toSorted((a, b) => place.get(a.enum_id!)! - place.get(b.enum_id!)! || a.enum_id! - b.enum_id!)
}

/**
 * The `custom_fields_values` of an entity after a write: the fields that are named are replaced or cleared, the others
 * stay. `null` when none is left.
 */
export function writeFields(
  fields: CustomField[],
  zone: string,
  current: CustomFieldValue[] | null,
  input: unknown,
  path: string,
  errors: FieldError[],
  drive?: Drive,
): CustomFieldValue[] | null {
  if (input === undefined || input === null) return current
  if (!Array.isArray(input)) {
    mistyped(errors, path, 'array')
    return current
  }
  const unknown: FieldError[] = []
  const named: { field: CustomField; values: unknown; at: string }[] = []
  for (const [index, item] of input.entries()) {
    const at = `${path}.${index}`
    if (!isObject(item)) {
      mistyped(unknown, at, 'array')
      continue
    }
    const byId = item.field_id !== undefined && item.field_id !== null
    if (!byId && !item.field_code) {
      unknown.push({
        code: '36b4f074-7403-11ea-af30-00163e2085ae',
        path: at,
        detail: 'You should use "field_id" or "field_code" to identify custom field.',
      })
      continue
    }
    const field = fields.find((one) => (byId ? one.id === item.field_id : one.code === item.field_code))
    if (field) named.push({ field, values: item.values, at: `${at}.values` })
    else fail(unknown, 'NotSupportedChoice', `${at}.${byId ? 'field_id' : 'field_code'}`)
  }
  // amo does not name every fault at once: beside a field it does not know the faults of values are left out.
  if (unknown.length > 0) {
    errors.push(...unknown)
    return current
  }
  const next = new Map(current?.map((value) => [value.field_id, value]))
  for (const { field, values, at } of named) {
    const parsed = parseValues(field, values, zone, at, errors, drive)
    if (!parsed) continue
    if (parsed.length === 0) next.delete(field.id)
    else
      next.set(field.id, {
        field_id: field.id,
        field_name: field.name,
        field_code: field.code,
        field_type: field.type,
        values: parsed,
        is_masked: false,
        ...(COMPUTABLE.has(field.type) ? { is_computed: false } : {}),
      })
  }
  return next.size > 0 ? [...next.values()] : null
}
