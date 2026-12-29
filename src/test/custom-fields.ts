// Custom fields and their groups, read and written as amo does it: docs/facts.md, «Fields and groups».

import { list } from './list.ts'
import {
  type Ctx,
  fail,
  type FieldError,
  htmlPage,
  isInt,
  isObject,
  type ItemErrors,
  link,
  mistyped,
  NO_CONTENT,
  ok,
  overlong,
  problem,
  refused,
  type Reply,
  requestId,
} from './reply.ts'
import type { CustomField, EntityType, FieldGroup, World } from './types.ts'
import { ADDRESS_PARTS, LEGAL_PARTS } from './values.ts'
import { CLOSED_STATUSES, mainPipeline, nextId } from './world.ts'

export type FieldScope = 'card' | 'segments' | 'catalog'

/** The fields of one kind, as an address names them. */
interface Place {
  kind: CustomField['entity_type']
  fields: CustomField[]
  save: (fields: CustomField[]) => void
  catalog?: number
  path: string
}

const isCardEntity = (kind: string): kind is EntityType =>
  kind === 'leads' || kind === 'contacts' || kind === 'companies'

function otherPlace(world: World, kind: 'customers' | 'segments' | 'catalogs', key: string, path: string): Place {
  return {
    kind,
    path,
    fields: world.otherFields.get(key) ?? [],
    save: (fields) => world.otherFields.set(key, fields),
  }
}

function placeOf(ctx: Ctx, scope: FieldScope): Place | Reply {
  const { world } = ctx
  if (scope === 'catalog') {
    const id = Number(ctx.params[0])
    if (!world.catalogs.has(id)) return problem(404, 'Catalog not found')
    return { ...otherPlace(world, 'catalogs', `catalog:${id}`, `catalogs/${id}`), catalog: id }
  }
  const kind = scope === 'segments' ? 'segments' : ctx.params[0]!
  if (isCardEntity(kind))
    return {
      kind,
      path: kind,
      fields: world.fields[kind],
      save: (fields) => {
        world.fields[kind] = fields
      },
    }
  if (['disabled', 'unavailable'].includes(world.account.customers_mode)) return problem(422, 'Customers disabled')
  return otherPlace(world, kind as 'customers' | 'segments', kind, kind === 'segments' ? 'customers/segments' : kind)
}

function view(ctx: Ctx, place: Place, field: CustomField, shown: Record<string, unknown> = {}) {
  const { settings: _, ...kept } = field
  return {
    ...kept,
    account_id: ctx.world.account.id,
    is_deletable: !field.is_predefined,
    triggers: [],
    currency: field.currency ?? null,
    hidden_statuses: field.hidden_statuses ?? [],
    ...(place.kind === 'catalogs'
      ? {
          catalog_id: place.catalog,
          is_visible: field.is_visible ?? true,
          is_required: false,
          search_in: field.search_in ?? null,
          nested: field.nested ?? null,
        }
      : { tracking_callback: field.tracking_callback ?? null, chained_lists: field.chained_lists ?? null }),
    ...shown,
    _links: link(ctx, `${place.path}/custom_fields/${field.id}`),
  }
}

export const listFields =
  (scope: FieldScope) =>
  (ctx: Ctx): Reply => {
    const place = placeOf(ctx, scope)
    if ('status' in place) return place
    if (ctx.query.has('filter[type]')) return problem(500, 'An unknown error occurred.')
    return list(ctx, {
      key: 'custom_fields',
      items: place.fields,
      id: (field) => field.id,
      view: (field) => view(ctx, place, field),
      filters: {
        type: (parts) => {
          const wanted = new Set(parts.map((part) => part.value))
          return (field) => wanted.has(field.type)
        },
      },
      orders: { id: (field) => field.id, sort: (field) => field.sort },
      natural: (a, b) => a.sort - b.sort || a.id - b.id,
      totals: true,
    })
  }

const noField = () => problem(404, 'Custom field not found')

export const getField =
  (scope: FieldScope) =>
  (ctx: Ctx): Reply => {
    const place = placeOf(ctx, scope)
    if ('status' in place) return place
    const field = place.fields.find((one) => one.id === Number(ctx.params.at(-1)))
    return field ? ok(view(ctx, place, field)) : noField()
  }

const OPTION_TYPES = ['select', 'multiselect', 'radiobutton']
const PLAIN_TYPES = ['text', 'numeric', 'checkbox', 'date', 'date_time', 'url', 'textarea', 'streetaddress', 'file']
const CARD_TYPES = [
  ...PLAIN_TYPES,
  ...OPTION_TYPES,
  'smart_address',
  'legal_entity',
  'birthday',
  'monetary',
  'tracking_data',
]
const LIST_TYPES = [...PLAIN_TYPES, ...OPTION_TYPES, 'linked_entity', 'legal_entity']
const KEYS = new Set(
  'id type name code sort group_id is_api_only enums required_statuses hidden_statuses remind currency tracking_callback chained_lists search_in nested is_visible is_required request_id'.split(
    ' ',
  ),
)
const CURRENCIES = new Set(['RUB', 'USD', 'EUR', 'KZT'])
const REMINDERS = new Set(['never', 'day', 'week', 'month'])

const creatable = (place: Place): string[] => {
  if (place.kind === 'catalogs') return LIST_TYPES
  /* A card has one birthday at most; chains are of deals and buyers. */
  const types = place.fields.some((field) => field.type === 'birthday')
    ? CARD_TYPES.filter((type) => type !== 'birthday')
    : CARD_TYPES
  return place.kind === 'leads' || place.kind === 'customers' ? [...types, 'chained_list'] : types
}

/** The stage a `{pipeline_id, status_id}` names. */
const stageExists = (world: World, one: { pipeline_id?: unknown; status_id?: unknown }) =>
  world.pipelines.get(Number(one.pipeline_id))?._embedded.statuses.some((status) => status.id === Number(one.status_id))

function outOfRange(errors: FieldError[], path: string, min: number, max: number): void {
  errors.push({
    code: '04b91c99-a946-4221-afc5-e65ebac401eb',
    path,
    detail: `This value should be between ${min} and ${max}.`,
  })
}

const groupsOf = (world: World, kind: string) => world.fieldGroups.filter((group) => group.entity === kind)

/** Checks what every write of a field takes; `field` is the one being changed. */
function checkWrite(ctx: Ctx, place: Place, item: Record<string, unknown>, errors: FieldError[], field?: CustomField) {
  for (const key of Object.keys(item)) {
    if (!KEYS.has(key)) errors.push({ code: 'FieldNotExpected', path: key, detail: 'This field was not expected.' })
  }
  const type = field?.type ?? (item.type as string | undefined)
  const { sort, group_id, required_statuses, enums, currency, remind } = item
  if (sort !== undefined && !(Number(sort) >= 0 && Number(sort) <= 99_999)) outOfRange(errors, 'sort', 0, 99_999)
  if (type === 'tracking_data') {
    if (typeof group_id === 'string' && group_id !== 'statistic')
      errors.push({ code: 'NotEqual', path: 'group_id', detail: 'This value should be equal to "statistic".' })
  } else if (group_id !== undefined && group_id !== null && place.kind !== 'catalogs') {
    if (!groupsOf(ctx.world, place.kind).some((group) => group.id === group_id))
      fail(errors, 'NotSupportedChoice', 'group_id')
  }
  if (Array.isArray(required_statuses) && place.kind !== 'catalogs') {
    for (const [index, one] of required_statuses.entries()) {
      if (isObject(one) && stageExists(ctx.world, one)) continue
      fail(errors, 'NotSupportedChoice', `required_statuses.${index}.status_id`)
      fail(errors, 'NotSupportedChoice', `required_statuses.${index}.pipeline_id`)
    }
  }
  if (Array.isArray(enums)) {
    for (const [index, one] of enums.entries()) {
      if (!isObject(one) || typeof one.value !== 'string' || one.value === '') {
        errors.push(
          { code: 'NotBlank', path: `enums.${index}.value`, detail: 'This value should not be blank.' },
          {
            code: 'TooShort',
            path: `enums.${index}.value`,
            detail: 'This value is too short. It should have 1 character or more.',
          },
        )
      }
    }
  }
  if (remind !== undefined && type === 'birthday' && !REMINDERS.has(remind as string))
    fail(errors, 'NotSupportedChoice', 'remind')
  if (currency !== undefined && type === 'monetary' && !CURRENCIES.has(currency as string))
    fail(errors, 'NotSupportedChoice', 'currency')
}

function checkNew(ctx: Ctx, place: Place, item: Record<string, unknown>): FieldError[] {
  const errors: FieldError[] = []
  const { type, name, code, enums, chained_lists, search_in } = item
  if (name === undefined) fail(errors, 'FieldMissing', 'name')
  else if (typeof name !== 'string') mistyped(errors, 'name', 'string')
  else if (name === '') {
    errors.push(
      { code: 'NotBlank', path: 'name', detail: 'This value should not be blank.' },
      { code: 'TooShort', path: 'name', detail: 'This value is too short. It should have 1 character or more.' },
    )
  }
  if (type === undefined) fail(errors, 'FieldMissing', 'type')
  else if (!creatable(place).includes(type as string)) fail(errors, 'NotSupportedChoice', 'type')
  if (type === 'tracking_data' && code === undefined) fail(errors, 'FieldMissing', 'code')
  if (typeof code === 'string') {
    if (code.length > 64) overlong(errors, 'code', 64)
    else if (!/^[\dA-Z_-]+$/.test(code))
      errors.push({ code: 'InvalidValue', path: 'code', detail: 'This value is not valid.' })
    else if (place.fields.some((field) => field.code === code)) fail(errors, 'NotSupportedChoice', 'code')
  }
  if (OPTION_TYPES.includes(type as string)) {
    if (enums === undefined) fail(errors, 'FieldMissing', 'enums')
    else if (!Array.isArray(enums) || enums.length === 0) {
      errors.push(
        { code: 'NotBlank', path: 'enums', detail: 'This value should not be blank.' },
        { code: 'TooFew', path: 'enums', detail: 'This collection should contain 1 element or more.' },
      )
    }
  }
  if (type === 'monetary' && item.currency === undefined) fail(errors, 'FieldMissing', 'currency')
  if (type === 'chained_list') {
    if (!Array.isArray(chained_lists)) fail(errors, 'FieldMissing', 'chained_lists')
    else {
      for (const [index, chain] of chained_lists.entries()) {
        if (!isObject(chain) || !ctx.world.catalogs.has(Number(chain.catalog_id)))
          fail(errors, 'NotSupportedChoice', `chained_lists.${index}.catalog_id`)
      }
    }
  }
  if (type === 'linked_entity' && search_in === undefined) fail(errors, 'FieldMissing', 'search_in')
  checkWrite(ctx, place, item, errors)
  return errors
}

/* amo keeps of a name what stands before an emoji, 255 characters of it; its answer repeats all. */
const kept = (text: string): string => text.replace(/[\u{10000}-\u{10FFFF}].*/su, '').slice(0, 255)

const enumsOf = (world: World, type: string, given: unknown): CustomField['enums'] => {
  if (type === 'smart_address') return ADDRESS_PARTS.map((value, index) => ({ id: index + 1, value, sort: index + 1 }))
  if (type === 'legal_entity') return LEGAL_PARTS.map((value, index) => ({ id: index + 1, value, sort: index + 1 }))
  if (!OPTION_TYPES.includes(type) || !Array.isArray(given)) return null
  return (given as { value: string; sort?: number; code?: string }[]).map((option) => ({
    id: nextId(world, new Set()),
    value: kept(option.value),
    sort: option.sort ?? 500,
    ...(option.code ? { code: option.code } : {}),
  }))
}

const chainsOf = (given: unknown[]) =>
  (given as { title?: string; catalog_id: number; parent_catalog_id?: number }[]).map((chain) => ({
    title: chain.title ?? null,
    catalog_id: chain.catalog_id,
    parent_catalog_id: chain.parent_catalog_id ?? null,
  }))

/* The tree of a category: an option without an id is a new one, a child names a new parent by its `request_id`. */
function nestedOf(world: World, given: unknown[]): CustomField['nested'] {
  const named = new Map<string, number>()
  type Given = {
    id?: number
    value: string
    sort?: number
    parent_id?: number | null
    request_id?: string
    parent_request_id?: string
  }
  return (given as Given[]).map((option, index) => {
    const id = option.id ?? nextId(world, new Set())
    if (option.request_id !== undefined) named.set(option.request_id, id)
    const parent =
      option.parent_request_id === undefined ? option.parent_id : (named.get(option.parent_request_id) ?? null)
    return { id, parent_id: parent ?? null, value: kept(option.value), sort: option.sort ?? index + 1 }
  })
}

function created(ctx: Ctx, place: Place, item: Record<string, unknown>): CustomField {
  const type = item.type as string
  const field: CustomField = {
    id: nextId(ctx.world, new Set()),
    name: kept(item.name as string),
    type,
    code: (item.code as string | undefined) ?? null,
    sort: item.sort === undefined ? 500 : Number(item.sort),
    is_api_only: type === 'tracking_data' || item.is_api_only === true,
    is_predefined: false,
    /* A field of a list keeps neither a group nor required stages, and amo says nothing of it. */
    group_id:
      type === 'tracking_data'
        ? 'statistic'
        : place.kind === 'catalogs'
          ? null
          : ((item.group_id as string | undefined) ?? null),
    settings: null,
    remind: type === 'birthday' ? ((item.remind as string | undefined) ?? 'never') : null,
    enums: enumsOf(ctx.world, type, item.enums),
    required_statuses:
      place.kind === 'catalogs' ? [] : ((item.required_statuses as CustomField['required_statuses'] | undefined) ?? []),
    /* A creation drops them. */
    hidden_statuses: [],
    entity_type: place.kind,
    ...(type === 'tracking_data' && { tracking_callback: (item.tracking_callback as string | undefined) ?? null }),
    ...(type === 'chained_list' && { chained_lists: chainsOf(item.chained_lists as unknown[]) }),
    ...(type === 'category' && Array.isArray(item.nested) && { nested: nestedOf(ctx.world, item.nested) }),
    ...(place.kind === 'catalogs' && {
      catalog_id: place.catalog,
      is_visible: item.is_visible !== false,
      search_in: (item.search_in as string | number | undefined) ?? null,
    }),
  }
  const group = groupsOf(ctx.world, place.kind).find((one) => one.id === field.group_id)
  group?.fields.push(field.id)
  return field
}

/* amo writes new options one by one, and its gateway gives up with a part of them written. */
const WRITTEN_IN_TIME = 1500

const inTime =
  (handler: (ctx: Ctx) => Reply) =>
  (ctx: Ctx): Reply => {
    let room = WRITTEN_IN_TIME
    const cut = (item: unknown) => {
      if (!isObject(item) || !Array.isArray(item.enums)) return item
      const enums = item.enums.filter((option) => (isObject(option) && option.id !== undefined) || (room -= 1) >= 0)
      return { ...item, enums }
    }
    const body = Array.isArray(ctx.body) ? ctx.body.map(cut) : cut(ctx.body)
    const reply = handler({ ...ctx, body })
    return room < 0 && reply.status < 300 ? htmlPage(504) : reply
  }

export const createFields = (scope: FieldScope) =>
  inTime((ctx: Ctx): Reply => {
    const place = placeOf(ctx, scope)
    if ('status' in place) return place
    /* One field may come without the list around it, and is answered so. */
    const single = isObject(ctx.body)
    const items = (single ? [ctx.body] : ctx.body) as unknown[]
    if (!Array.isArray(items) || items.length === 0) return problem(400, 'This value should not be blank.')
    const faults: ItemErrors[] = []
    for (const [index, item] of items.entries()) {
      const errors = isObject(item) ? checkNew(ctx, place, item) : []
      if (!isObject(item)) mistyped(errors, '', 'array')
      if (errors.length > 0) faults.push({ request_id: requestId(item, index), errors })
    }
    if (faults.length > 0) return refused(faults)
    const fields = items as Record<string, unknown>[]
    const room = ctx.world.limits.custom_fields
    if (isCardEntity(place.kind) && room >= 0 && place.fields.length + fields.length > room) {
      const over = fields.flatMap((item, index) =>
        place.fields.length + index < room
          ? []
          : [
              {
                request_id: requestId(item, index),
                errors: [{ code: 'TooMany', path: String(index), detail: 'Limits overflow' }],
              },
            ],
      )
      return refused(over)
    }
    /* Without the «super fields» of a tariff a currency takes amo down. */
    if (fields.some((item) => item.type === 'monetary')) return problem(500, 'An unknown error occurred.')
    const made = fields.map((item) => created(ctx, place, item))
    place.save([...place.fields, ...made])
    const views = made.map((field, index) => {
      const sent = fields[index]!
      /* The answer repeats the texts as they came, whatever is kept of them. */
      const options: { value?: unknown }[] = Array.isArray(sent.enums) ? sent.enums : []
      return {
        ...view(ctx, place, field, {
          name: sent.name,
          ...(field.enums && OPTION_TYPES.includes(field.type)
            ? { enums: field.enums.map((option, at) => ({ ...option, value: options[at]?.value })) }
            : {}),
        }),
        request_id: requestId(sent, index),
      }
    })
    if (single) {
      const { request_id: _, ...only } = views[0]!
      return { status: 201, json: only }
    }
    return ok({
      _total_items: views.length,
      _links: link(ctx, `${place.path}/custom_fields`),
      _embedded: { custom_fields: views },
    })
  })

/** The groups of fields list what they hold; a field learns of it only when a field is written. */
export function refreshGroups(world: World, fields: CustomField[], kind: string): void {
  const custom = new RegExp(`^${kind}_\\d+$`)
  const groups = groupsOf(world, kind)
  for (const field of fields) {
    const group = groups.find((one) => one.fields.includes(field.id))
    if (group) field.group_id = group.id
    else if (field.group_id !== null && custom.test(field.group_id)) field.group_id = null
  }
}

/* The stages a field is needed for. Two pipelines cannot both require a closed stage, and a closed stage that leaves the
   list takes with it what was there before. */
function required(world: World, before: CustomField['required_statuses'], asked: CustomField['required_statuses']) {
  const main = mainPipeline(world).id
  const next = asked
    .toSorted((a, b) => Number(b.pipeline_id === main) - Number(a.pipeline_id === main))
    .filter((one, index, all) => all.findIndex((other) => other.status_id === one.status_id) === index)
  const has = (all: typeof next, one: (typeof next)[number]) =>
    all.some((other) => other.status_id === one.status_id && other.pipeline_id === one.pipeline_id)
  const lost = before.some((one) => CLOSED_STATUSES.includes(one.status_id) && !has(next, one))
  return lost ? next.filter((one) => !has(before, one)) : next
}

/** `undefined`: nothing is changed; `null`: amo fails. */
function hidden(world: World, asked: unknown): CustomField['hidden_statuses'] | null {
  if (asked === '') return []
  if (!Array.isArray(asked) || asked.length === 0) return undefined
  const ids: number[] = []
  for (const one of asked) {
    if (!isObject(one)) return null
    ids.push(...Object.values(one).filter(isInt))
  }
  const pipeline_id = mainPipeline(world).id
  return [...new Set(ids)].toSorted((a, b) => a - b).map((status_id) => ({ pipeline_id, status_id }))
}

/** New options, and what becomes of the values of the cards: they go by the id, then by the text. */
function replaceOptions(world: World, place: Place, field: CustomField, given: Record<string, unknown>[]) {
  const before = field.enums ?? []
  const seen = new Set<number>()
  const options = given.flatMap((one) => {
    const old = before.find((option) => option.id === one.id)
    if (old && seen.has(old.id)) return []
    if (old) seen.add(old.id)
    const code = one.code ?? old?.code
    return [
      {
        id: old?.id ?? nextId(world, new Set()),
        value: kept(one.value as string),
        sort: (one.sort as number | undefined) ?? old?.sort ?? 500,
        ...(code ? { code: code as string } : {}),
      },
    ]
  })
  field.enums = options.length > 0 ? options : null
  if (!isCardEntity(place.kind)) return before
  for (const card of world[place.kind].values()) {
    const filled = card.custom_fields_values?.find((one) => one.field_id === field.id)
    if (!filled) continue
    filled.values = filled.values.flatMap((value) => {
      const now =
        options.find((option) => option.id === value.enum_id) ?? options.find((option) => option.value === value.value)
      return now ? [{ ...value, value: now.value, enum_id: now.id }] : []
    })
    if (filled.values.length === 0)
      card.custom_fields_values = card.custom_fields_values!.filter((one) => one !== filled)
    if (card.custom_fields_values?.length === 0) card.custom_fields_values = null
  }
  return before
}

function checkChange(ctx: Ctx, place: Place, field: CustomField, item: Record<string, unknown>): FieldError[] {
  const errors: FieldError[] = []
  const { type, code, name, enums } = item
  if (type !== undefined && type !== field.type)
    errors.push({ code: 'NotEqual', path: 'type', detail: `This value should be equal to "${field.type}".` })
  if (code !== undefined && code !== null)
    errors.push({ code: 'OnlyNull', path: 'code', detail: 'This value should be null.' })
  if (name === undefined && field.name === '') fail(errors, 'FieldMissing', 'name')
  /* Where a linked field looks is said once. */
  const { search_in } = item
  if (search_in !== undefined && field.type === 'linked_entity' && search_in !== field.search_in) {
    const detail = `This value should be equal to "${field.search_in}".`
    errors.push({ code: 'NotEqual', path: 'search_in', detail })
  }
  if (enums === null) {
    fail(errors, 'NotNullable', 'enums')
    errors.push({ code: 'NotBlank', path: 'enums', detail: 'This value should not be blank.' })
  }
  if (Array.isArray(enums)) {
    for (const [index, one] of enums.entries()) {
      if (isObject(one) && one.id !== undefined && !field.enums?.some((option) => option.id === one.id))
        fail(errors, 'NotSupportedChoice', `enums.${index}.id`)
    }
  }
  checkWrite(ctx, place, item, errors, field)
  return errors
}

/** Applies a checked change and says what the answer shows otherwise than what is kept. */
function change(
  ctx: Ctx,
  place: Place,
  field: CustomField,
  item: Record<string, unknown>,
): Record<string, unknown> | null {
  const { world } = ctx
  const shown: Record<string, unknown> = {}
  const hides = hidden(world, item.hidden_statuses)
  if (hides === null) return null
  if (hides) field.hidden_statuses = hides
  if (typeof item.name === 'string') {
    field.name = kept(item.name)
    shown.name = item.name
  }
  if (item.sort !== undefined) field.sort = Number(item.sort)
  if (typeof item.is_api_only === 'boolean') field.is_api_only = item.is_api_only
  if (place.kind === 'catalogs' && typeof item.is_visible === 'boolean') field.is_visible = item.is_visible
  if (field.type === 'birthday' && typeof item.remind === 'string') field.remind = item.remind
  if (field.type === 'tracking_data' && typeof item.tracking_callback === 'string')
    field.tracking_callback = item.tracking_callback
  if (field.type === 'chained_list' && Array.isArray(item.chained_lists))
    field.chained_lists = chainsOf(item.chained_lists)
  if (field.type === 'category' && Array.isArray(item.nested)) field.nested = nestedOf(world, item.nested)
  /* A field of a list keeps no required stages. */
  if (place.kind !== 'catalogs' && Array.isArray(item.required_statuses))
    field.required_statuses = required(
      world,
      field.required_statuses,
      item.required_statuses as CustomField['required_statuses'],
    )
  /* A field of another kind has no options: what is given is passed over. */
  if (Array.isArray(item.enums) && OPTION_TYPES.includes(field.type)) {
    const before = replaceOptions(world, place, field, item.enums as Record<string, unknown>[])
    const now = field.enums ?? []
    /* A removed option leaves a gap in amo's list, and the answer comes as an object. */
    if (before.some((old) => !now.some((option) => option.id === old.id))) {
      let next = before.length
      shown.enums = now.length
        ? Object.fromEntries(
            now.map((option) => {
              const at = before.findIndex((old) => old.id === option.id)
              return [String(at < 0 ? next++ : at), option]
            }),
          )
        : undefined
      if (now.length === 0) shown._embedded = { enums: [] }
    }
  }
  if (typeof item.group_id === 'string' && item.group_id !== 'statistic') {
    for (const group of groupsOf(world, place.kind)) {
      if (group.id === item.group_id) {
        if (!group.fields.includes(field.id)) group.fields.push(field.id)
      } else group.fields = group.fields.filter((id) => id !== field.id)
    }
  }
  return shown
}

export const updateField = (scope: FieldScope) =>
  inTime((ctx: Ctx): Reply => {
    const place = placeOf(ctx, scope)
    if ('status' in place) return place
    const field = place.fields.find((one) => one.id === Number(ctx.params.at(-1)))
    if (!field) return noField()
    const item = isObject(ctx.body) ? ctx.body : {}
    const errors = checkChange(ctx, place, field, item)
    if (errors.length > 0) return refused([{ request_id: '0', errors }])
    const shown = change(ctx, place, field, item)
    if (shown === null) return problem(500, 'An unknown error occurred.')
    refreshGroups(ctx.world, place.fields, place.kind)
    return ok(view(ctx, place, field, shown))
  })

export const updateFields = (scope: FieldScope) =>
  inTime((ctx: Ctx): Reply => {
    const place = placeOf(ctx, scope)
    if ('status' in place) return place
    const items = ctx.body
    if (!Array.isArray(items) || items.length === 0) return problem(400, 'This value should not be blank.')
    const faults: ItemErrors[] = []
    const found: CustomField[] = []
    for (const [index, item] of items.entries()) {
      const errors: FieldError[] = []
      const field = isObject(item) ? place.fields.find((one) => one.id === item.id) : undefined
      if (!isObject(item)) mistyped(errors, '', 'array')
      else if (item.id === undefined) fail(errors, 'FieldMissing', 'type')
      else if (!field || found.includes(field)) fail(errors, 'NotSupportedChoice', 'id')
      else {
        /* A batch for a list wants the name or the type of each. */
        if (place.kind === 'catalogs' && item.name === undefined && item.type === undefined) {
          fail(errors, 'FieldMissing', 'name')
          fail(errors, 'FieldMissing', 'type')
        }
        errors.push(...checkChange(ctx, place, field, item))
      }
      if (field) found.push(field)
      if (errors.length > 0) faults.push({ request_id: requestId(item, index), errors })
    }
    if (faults.length > 0) return refused(faults)
    const views = (items as Record<string, unknown>[]).map((item, index) => {
      const field = found[index]!
      /* The answer of a batch is of before: its hidden stages and its group. */
      const before = { hidden_statuses: field.hidden_statuses ?? [], group_id: field.group_id }
      const shown = change(ctx, place, field, item)
      return { item, field, shown: { ...shown, ...before }, index }
    })
    refreshGroups(ctx.world, place.fields, place.kind)
    return ok({
      _total_items: views.length,
      _links: link(ctx, `${place.path}/custom_fields`),
      _embedded: {
        custom_fields: views.map(({ item, field, shown, index }) => ({
          ...view(ctx, place, field, shown),
          request_id: requestId(item, index),
        })),
      },
    })
  })

export const removeField =
  (scope: FieldScope) =>
  (ctx: Ctx): Reply => {
    const place = placeOf(ctx, scope)
    if ('status' in place) return place
    const field = place.fields.find((one) => one.id === Number(ctx.params.at(-1)))
    if (!field) return noField()
    if (field.is_predefined) return problem(400, 'Predefined custom field can not be deleted')
    place.save(place.fields.filter((one) => one !== field))
    for (const group of groupsOf(ctx.world, place.kind)) group.fields = group.fields.filter((id) => id !== field.id)
    if (isCardEntity(place.kind)) {
      for (const card of ctx.world[place.kind].values()) {
        const left = card.custom_fields_values?.filter((one) => one.field_id !== field.id)
        if (left) card.custom_fields_values = left.length > 0 ? left : null
      }
    }
    return NO_CONTENT
  }

/* GROUPS. */

interface Group {
  id: string
  name: string
  sort: number
  fields: number[]
  is_predefined: boolean
  type: string
}

/** The entity of a group address, with the custom groups amo keeps for it. */
const groupKind = (ctx: Ctx): FieldGroup['entity'] => ctx.params[0] as FieldGroup['entity']

function groupsAt(world: World, kind: FieldGroup['entity']): Group[] {
  const predefined = [
    { id: 'default', name: 'Main', sort: 0, fields: [], is_predefined: true, type: 'custom_field_group' },
    ...(kind === 'leads'
      ? [{ id: 'statistic', name: 'Statistics', sort: 1, fields: [], is_predefined: true, type: 'linked_group' }]
      : []),
  ]
  const custom = groupsOf(world, kind).map(({ id, name, sort, fields }) => ({
    id,
    name,
    sort,
    fields,
    is_predefined: false,
    type: 'custom_field_group',
  }))
  return [...predefined, ...custom.toSorted((a, b) => a.sort - b.sort)]
}

const groupView = (ctx: Ctx, kind: string, group: Group) => ({
  ...group,
  entity_type: kind,
  _links: link(ctx, `${kind}/custom_fields/groups/${group.id}`),
})

const noGroup = () => problem(404, 'Custom field group not found')

export function listGroups(ctx: Ctx): Reply {
  const kind = groupKind(ctx)
  const groups = groupsAt(ctx.world, kind).map((group) => groupView(ctx, kind, group))
  return ok({
    _total_items: groups.length,
    _links: link(ctx, `${kind}/custom_fields/groups`),
    _embedded: { custom_field_groups: groups },
  })
}

export function getGroup(ctx: Ctx): Reply {
  const kind = groupKind(ctx)
  const group = groupsAt(ctx.world, kind).find((one) => one.id === ctx.params[1])
  return group ? ok(groupView(ctx, kind, group)) : noGroup()
}

export function createGroups(ctx: Ctx): Reply {
  const kind = groupKind(ctx)
  const items = ctx.body
  if (isObject(items)) {
    const errors: FieldError[] = []
    mistyped(errors, 'name', 'array')
    mistyped(errors, 'sort', 'array')
    return refused([{ request_id: '0', errors }])
  }
  if (!Array.isArray(items) || items.length === 0) return problem(400, 'Request data can not be empty')
  if (items.some((item) => !isObject(item) || item.name === undefined))
    return problem(500, 'An unknown error occurred.')
  const faults: ItemErrors[] = []
  for (const [index, item] of (items as Record<string, unknown>[]).entries()) {
    const errors = Object.keys(item)
      .filter((key) => !['name', 'sort', 'request_id'].includes(key))
      .map((path) => ({ code: 'FieldNotExpected', path, detail: 'This field was not expected.' }))
    if (errors.length > 0) faults.push({ request_id: requestId(item, index), errors })
  }
  if (faults.length > 0) return refused(faults)
  const made = (items as Record<string, unknown>[]).map((item, index) => {
    const next = Math.max(0, ...groupsAt(ctx.world, kind).map((group) => group.sort)) + 1
    /* A place beyond the next one is the next one. */
    const group: FieldGroup = {
      id: `${kind}_${nextId(ctx.world, new Set())}`,
      entity: kind,
      name: item.name as string,
      sort: item.sort === undefined ? next : Math.min(Number(item.sort), next),
      fields: [],
    }
    ctx.world.fieldGroups.push(group)
    const shown = {
      id: group.id,
      name: group.name,
      sort: group.sort,
      fields: [],
      is_predefined: false,
      type: 'custom_field_group',
    }
    return { ...groupView(ctx, kind, shown), request_id: requestId(item, index) }
  })
  return { status: 201, json: { _total_items: made.length, _embedded: { custom_field_groups: made } } }
}

export function updateGroup(ctx: Ctx): Reply {
  const kind = groupKind(ctx)
  const known = groupsAt(ctx.world, kind).find((one) => one.id === ctx.params[1])
  if (!known) return noGroup()
  const body = isObject(ctx.body) ? ctx.body : {}
  if (Object.keys(body).length === 0) return problem(400, 'This value should not be blank.')
  const errors = Object.keys(body)
    .filter((key) => !['name', 'sort', 'fields'].includes(key))
    .map((path) => ({ code: 'FieldNotExpected', path, detail: 'This field was not expected.' }))
  const { name, sort, fields } = body
  if (name === '') errors.push({ code: 'NotBlank', path: 'name', detail: 'This value should not be blank.' })
  if (errors.length > 0) return refused([{ request_id: '0', errors }])
  if (known.is_predefined && name !== undefined)
    return problem(400, 'Only not predefined custom field group name can be changed')
  const group = ctx.world.fieldGroups.find((one) => one.id === known.id)
  if (group) {
    if (typeof name === 'string') group.name = name
    if (sort !== undefined) {
      const others = groupsAt(ctx.world, kind).filter((one) => one.id !== group.id)
      group.sort = Math.min(Number(sort), Math.max(0, ...others.map((one) => one.sort)) + 1)
    }
  }
  if (Array.isArray(fields)) {
    const movable = isCardEntity(kind) ? ctx.world.fields[kind] : (ctx.world.otherFields.get(kind) ?? [])
    /* What amo does not know, or keeps in its place, is left out without a word. */
    const taken = fields.filter((id) => movable.some((field) => field.id === id && field.type !== 'tracking_data'))
    for (const other of groupsOf(ctx.world, kind)) other.fields = other.fields.filter((id) => !taken.includes(id))
    if (group) group.fields = taken as number[]
  }
  const now = groupsAt(ctx.world, kind).find((one) => one.id === known.id)!
  return ok(groupView(ctx, kind, now))
}

export function removeGroup(ctx: Ctx): Reply {
  const kind = groupKind(ctx)
  const known = groupsAt(ctx.world, kind).find((one) => one.id === ctx.params[1])
  if (!known) return noGroup()
  if (known.is_predefined) return problem(400, "Can't delete predefined groups")
  /* The fields keep its id until one of them is written. */
  ctx.world.fieldGroups = ctx.world.fieldGroups.filter((group) => group.id !== known.id)
  return NO_CONTENT
}
