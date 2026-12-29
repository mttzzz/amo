// Filtering cards by their custom fields, both ways amo knows: the paid filter of the API and the free one of its own page,
// with the page's lists of deals, contacts and companies.

import { matches, type Filter, type FilterPart } from './list.ts'
import { isObject, type Ctx, type Reply } from './reply.ts'
import type { Card, CustomField, EntityType, Lead } from './types.ts'
import { zoneOffset } from './values.ts'
import { CLOSED_STATUSES } from './world.ts'

/** What one field of a card is asked to hold. */
interface Wanted {
  values?: string[]
  from?: number
  to?: number
}

const TEXTS = new Set(['text', 'url', 'textarea', 'streetaddress', 'tracking_data', 'multitext'])
const DATES = new Set(['date', 'date_time'])
const OPTIONS = new Set(['select', 'radiobutton', 'multiselect', 'category'])

const within = (value: number, { from = -Infinity, to = Infinity }: Wanted) => value >= from && value <= to

/** `undefined`: amo makes no sense of what is asked and so does not filter by it. */
function testOf(field: CustomField, wanted: Wanted): ((card: Card) => boolean) | undefined {
  const { values, from, to } = wanted
  const held = (card: Card) => card.custom_fields_values?.find(({ field_id }) => field_id === field.id)?.values ?? []
  const isRange = from !== undefined || to !== undefined
  if (field.type === 'checkbox') {
    const [value] = values ?? []
    if (value !== 'Y' && value !== 'N') return undefined
    return (card) => held(card).some((one) => one.value === true) === (value === 'Y')
  }
  if (TEXTS.has(field.type)) {
    const set = new Set(values?.filter((value) => value !== '').map((value) => value.toLowerCase()))
    return set.size === 0 ? undefined : (card) => held(card).some((one) => set.has(String(one.value).toLowerCase()))
  }
  if (OPTIONS.has(field.type)) {
    const set = new Set(values?.map(Number))
    return set.size === 0 ? undefined : (card) => held(card).some((one) => set.has(one.enum_id ?? 0))
  }
  if (DATES.has(field.type)) {
    return isRange ? (card) => held(card).some((one) => within(Number(one.value), wanted)) : undefined
  }
  if (field.type !== 'numeric' && field.type !== 'monetary') return undefined
  if (!isRange) return undefined
  return (card) => held(card).some((one) => within(Number(one.value), wanted))
}

/** `filter[custom_fields_values][id]` of the API, which an account pays for. All fields have to hold. */
export function customFields(fields: CustomField[]): Filter<Card> {
  return (parts: FilterPart[]) => {
    const asked = new Map<number, Wanted>()
    for (const { keys, value } of parts) {
      const id = Number(keys[0])
      const wanted = asked.get(id) ?? {}
      asked.set(id, wanted)
      if (keys[1] === 'from') wanted.from = Number(value)
      else if (keys[1] === 'to') wanted.to = Number(value)
      else (wanted.values ??= []).push(value)
    }
    const tests = [...asked].map(([id, wanted]) => {
      const field = fields.find((one) => one.id === id)
      if (!field) return undefined
      /* A checkbox is asked by 1 here, a number also by itself. */
      if (field.type === 'checkbox') return testOf(field, { values: wanted.values?.[0] === '1' ? ['Y'] : [] })
      if (wanted.values && (field.type === 'numeric' || field.type === 'monetary')) {
        const set = new Set(wanted.values.map(Number))
        return (card: Card) =>
          card.custom_fields_values
            ?.find(({ field_id }) => field_id === id)
            ?.values.some((one) => set.has(Number(one.value))) ?? false
      }
      return testOf(field, wanted)
    })
    if (tests.some((test) => test === undefined)) return undefined
    return (card) => tests.every((test) => test!(card))
  }
}

/** A day as the page takes it, `2026-12-31`, `31.12.2026` or `12/31/2026`: its first and last second in the account. */
function dayOf(text: string, zone: string): [number, number] | undefined {
  const parts =
    /^(?<y>\d{4})-(?<m>\d\d)-(?<d>\d\d)$/.exec(text)?.groups ??
    /^(?<d>\d\d)\.(?<m>\d\d)\.(?<y>\d{4})$/.exec(text)?.groups ??
    /^(?<m>\d\d)\/(?<d>\d\d)\/(?<y>\d{4})$/.exec(text)?.groups
  if (!parts) return undefined
  const wall = Date.parse(`${parts.y}-${parts.m}-${parts.d}T00:00:00Z`)
  const start = (wall - zoneOffset(wall, zone)) / 1000
  return [start, start + 86_399]
}

/** What the page makes of `filter[cf][id]`. A number is filtered by its borders alone, a bare 0 among them is no border. */
function pageWanted(field: CustomField, raw: unknown, zone: string): Wanted | undefined {
  if (!isObject(raw) || Array.isArray(raw)) {
    if (field.type === 'numeric' || DATES.has(field.type)) return undefined
    return { values: (Array.isArray(raw) ? raw : [raw]).map(String) }
  }
  const { from, to } = raw
  if (DATES.has(field.type)) {
    const first = typeof from === 'string' ? dayOf(from, zone)?.[0] : undefined
    const last = typeof to === 'string' ? dayOf(to, zone)?.[1] : undefined
    return first === undefined && last === undefined ? undefined : { from: first, to: last }
  }
  if (field.type !== 'numeric' && field.type !== 'monetary') return undefined
  const border = (value: unknown, other: unknown) =>
    typeof value !== 'string' || value === '' || (value === '0' && !other) ? undefined : Number(value.replace(',', '.'))
  return { from: border(from, to), to: border(to, from) }
}

const PAGE_TYPES: Record<string, EntityType> = {
  '/ajax/leads/list': 'leads',
  '/ajax/contacts/list/contacts': 'contacts',
  '/ajax/contacts/list/companies': 'companies',
}
const DEFAULT_ROWS = 50

/**
 * The lists of amo's own page, newest first. A list of deals shows those of the stages named to it, without names the open
 * ones, the incoming requests among them. What it does not understand it does not filter by.
 */
export function pageList(ctx: Ctx): Reply {
  const { world } = ctx
  const type = PAGE_TYPES[ctx.path.replace(/\/$/, '')]!
  const body = isObject(ctx.body) ? ctx.body : {}
  const filter = body.useFilter === 'y' && isObject(body.filter) ? body.filter : {}
  const zone = world.account.datetime_settings.timezone!
  let items: Card[] = [...world[type].values()].filter((card) => !card.is_deleted)

  const pipes = isObject(filter.pipe) ? Object.entries(filter.pipe) : []
  if (type === 'leads') {
    const named = new Set(
      pipes.flatMap(([pipeline, stages]) => [stages].flat().map((id) => `${pipeline}:${String(id)}`)),
    )
    items = items.filter((card) => {
      const { pipeline_id, status_id } = card as Lead
      return named.size > 0 ? named.has(`${pipeline_id}:${status_id}`) : !CLOSED_STATUSES.includes(status_id)
    })
  }
  for (const [id, raw] of isObject(filter.cf) ? Object.entries(filter.cf) : []) {
    const field = world.fields[type].find((one) => one.id === Number(id))
    const wanted = field && pageWanted(field, raw, zone)
    const test = field && wanted && testOf(field, wanted)
    if (test && !ctx.noFilters) items = items.filter(test)
    else ctx.ignore(`filter[cf][${id}]`)
  }
  if (typeof body.term === 'string' && body.term !== '')
    items = items.filter((card) => matches(card, String(body.term)))
  items = items.toSorted((a, b) => b.id - a.id)

  const rows = Number(body.ELEMENT_COUNT) > 0 ? Number(body.ELEMENT_COUNT) : DEFAULT_ROWS
  const page = ctx.firstPage ? 1 : Math.max(1, Number(body.PAGEN_1) || 1)
  const shown = items.slice((page - 1) * rows, page * rows)
  const pagination = {
    current: shown.length > 0 ? page : 0,
    total: shown.length > 0 ? Math.ceil(items.length / rows) : 1,
    has_next_page: 0,
  }
  const summary = { count: shown.length > 0 ? items.length : 0 }
  return {
    status: 200,
    type: 'application/json',
    json: { response: { items: shown.map(({ id }) => ({ id })), summary, pagination } },
  }
}
