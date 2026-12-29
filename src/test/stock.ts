// What lists and buyers are made of: the fields amo gives a list of each kind, the lists and statuses it makes by itself,
// and how the value of a field of an element is taken. Seen on a live account (docs/facts.md).

import { fail, isObject, mistyped, problem, type FieldError, type Reply } from './reply.ts'
import type { Catalog, CustomField, CustomFieldValue, CustomerStatus, Segment, World } from './types.ts'
import { dropped, phpTrim, writeFields } from './values.ts'
import type { Seed } from './world.ts'

/** Ids given out come after every id of the seed. */
export const takeId = (world: World): number => (world.lastId += 1)

/* The predefined fields, by the kind of the list: code, name, type, options with their codes. */
type Predefined = readonly [string, string, string, (readonly [string, string?])[]?]
const UNITS = ['pcs', 'l', 'm3', 'kg', 't', 'gal', 'ft3', 'lbs'].map((unit) => [unit] as const)
const SUPPLIER_PARTS =
  'VAT_ID TAX_REGISTRATION_REASON_CODE PRIMARY_STATE_REGISTRATION_NUMBER BANK_IDENTIFICATION_CODE ACCOUNT_NUMBER ' +
  'LEGAL_ADDRESS REAL_ADDRESS DIRECTOR_NAME DIRECTOR_POST ACCOUNTANT_NAME ACCOUNTANT_POST PHONE'
const PREDEFINED: Readonly<Record<string, Predefined[]>> = {
  regular: [
    ['SKU', 'SKU', 'text'],
    ['QUANTITY', 'Quantity', 'numeric'],
    ['PRICE', 'Price', 'price'],
    ['UNIT', 'Unit', 'select', UNITS],
    ['SPECIAL_PRICE_1', 'Special price 1', 'price'],
    ['WHOLESALE_PRICE', 'Wholesale price', 'price'],
  ],
  products: [
    ['SKU', 'SKU', 'text'],
    ['DESCRIPTION', 'Description', 'textarea'],
    ['PRICE', 'Price', 'price'],
    ['GROUP', 'Group', 'category'],
    ['EXTERNAL_ID', 'External ID', 'text'],
    ['UNIT', 'Unit', 'select', UNITS],
    ['SPECIAL_PRICE_1', 'Special price 1', 'price'],
    ['WHOLESALE_PRICE', 'Wholesale price', 'price'],
    ['POINTS_PER_PURCHASE', 'Points per purchase', 'numeric'],
    ['IMAGE', 'Image', 'file'],
  ],
  suppliers: SUPPLIER_PARTS.split(' ').map((part) => [`SUPPLIER_${part}`, part, 'text']),
  invoices: [
    [
      'BILL_STATUS',
      'Status',
      'select',
      [['Created', 'created'], ['Paid in advance'], ['Partially paid'], ['Paid', 'paid']],
    ],
    ['SUPPLIER', 'Supplier', 'supplier'],
    ['PAYER', 'Payer', 'payer'],
    [
      'BILL_VAT_TYPE',
      'VAT type',
      'select',
      [
        ['VAT exempt', 'vat_exempt'],
        ['VAT included', 'vat_included'],
        ['VAT on top', 'vat_not_included'],
      ],
    ],
    ['INVOICE_HASH_LINK', 'Payment link key', 'text'],
    ['BILL_PAYMENT_DATE', 'Payment date', 'date_time'],
    ['ITEMS', 'Items', 'items'],
    ['BILL_COMMENT', 'Comment', 'textarea'],
    ['BILL_PRICE', 'Price', 'numeric'],
    ['RECEIPT_LINK', 'Receipt link', 'text'],
    ['EXTERNAL_ID', 'External ID', 'text'],
    ['BILL_REASON_FOR_NO_VAT', 'Reason for no VAT', 'text'],
  ],
}
const NAMES: Readonly<Record<string, string>> = {
  products: 'Products',
  suppliers: 'My legal people',
  invoices: 'Invoices',
}
const SYSTEM = new Set(['products', 'suppliers', 'invoices'])

export const fieldsKey = (catalog: number) => `catalog:${catalog}`
export const fieldsOf = (world: World, catalog: number): CustomField[] =>
  world.otherFields.get(fieldsKey(catalog)) ?? []

function predefined(world: World, catalog: Catalog): CustomField[] {
  return (PREDEFINED[catalog.type] ?? []).map(([code, name, type, options], place) => ({
    id: takeId(world),
    name,
    type,
    code,
    sort: 501 + place,
    is_api_only: false,
    is_predefined: true,
    group_id: null,
    settings: null,
    remind: null,
    required_statuses: [],
    entity_type: 'catalogs',
    catalog_id: catalog.id,
    is_visible: true,
    is_required: code === 'BILL_STATUS',
    enums:
      options?.map(([value, optionCode], index) => ({
        id: takeId(world),
        value,
        sort: index + 1,
        ...(optionCode !== undefined && { code: optionCode }),
      })) ?? null,
    ...(type === 'category' && { nested: [{ id: takeId(world), parent_id: null, value: 'All goods', sort: 0 }] }),
  }))
}

export const catalogName = (value: string) =>
  Array.from(phpTrim(dropped(value)))
    .slice(0, 255)
    .join('')

export const ofType = (world: World, type: string): Catalog | undefined =>
  [...world.catalogs.values()].find((one) => one.type === type)

export function newCatalog(world: World, given: Partial<Catalog>, now: number): Catalog {
  const id = given.id ?? takeId(world)
  const type = given.type ?? 'regular'
  const catalog: Catalog = {
    name: NAMES[type] ?? `List ${id}`,
    sort: Math.max(0, ...[...world.catalogs.values()].map((one) => one.sort)) + 10,
    can_add_elements: true,
    can_show_in_cards: false,
    can_link_multiple: true,
    can_be_deleted: !SYSTEM.has(type),
    created_by: world.account.current_user_id,
    updated_by: world.account.current_user_id,
    created_at: now,
    updated_at: now,
    ...given,
    id,
    type,
  }
  world.catalogs.set(id, catalog)
  if (!world.otherFields.has(fieldsKey(id))) world.otherFields.set(fieldsKey(id), predefined(world, catalog))
  if (type === 'invoices') world.account.invoices_settings.invoices_catalog_id = id
  return catalog
}

/** What switching buyers on makes where there is none: the three system lists, and products are switched on. */
export function ensureSystemLists(world: World, now: number): void {
  for (const type of ['products', 'suppliers', 'invoices']) {
    if (!ofType(world, type)) newCatalog(world, { type }, now)
  }
  world.productsEnabled = true
}

/** A value of a field of a list or of a buyer as amo keeps it. */
export const filled = (field: CustomField, values: CustomFieldValue['values']): CustomFieldValue => ({
  field_id: field.id,
  field_name: field.name,
  field_code: field.code,
  field_type: field.type,
  values,
  is_masked: false,
})

/** The paid invoice amo makes of a buyer's purchase, when there is a list of invoices. */
export function addPaidInvoice(world: World, price: number, now: number): void {
  const invoices = ofType(world, 'invoices')
  if (!invoices) return
  const fields = fieldsOf(world, invoices.id)
  const values: CustomFieldValue[] = []
  for (const [code, value] of [
    ['BILL_PRICE', String(price)],
    ['BILL_PAYMENT_DATE', now],
    ['BILL_STATUS', ''],
  ] as const) {
    const field = fields.find((one) => one.code === code)
    if (!field) continue
    const paid = field.enums?.find((one) => one.code === 'paid')
    values.push(filled(field, paid ? [{ value: paid.value, enum_id: paid.id }] : [{ value }]))
  }
  const id = takeId(world)
  world.catalogElements.set(id, {
    id,
    catalog_id: invoices.id,
    name: '',
    created_by: 0,
    updated_by: 0,
    created_at: now,
    updated_at: now,
    custom_fields_values: values,
  })
}

/* WRITING VALUES. */

/** Whether amo takes the value at all, and what it keeps of it. A refusal with its own words comes back as a reply. */
type Read = (
  world: World,
  value: unknown,
  at: string,
  errors: FieldError[],
  field: CustomField,
  /** The invoice reckons its VAT on top of the prices. */
  hasVatOnTop: boolean,
) => object | Reply | undefined

const ITEM_KEYS = new Set(
  'sku product_id description unit_price unit_type quantity discount vat_rate_id vat_rate_value external_uid bonus_points_per_purchase metadata'.split(
    ' ',
  ),
)

const itemValue: Read = (world, value, at, errors, _field, hasVatOnTop) => {
  if (!isObject(value)) {
    mistyped(errors, at, 'array')
    return undefined
  }
  if (Object.keys(value).length === 0) {
    errors.push({ code: 'NotBlank', path: at, detail: 'This value should not be blank.' })
    return undefined
  }
  /* Words that may be left out may not be empty: these two amo checks. */
  for (const key of ['description', 'unit_type'])
    if (value[key] === '' || value[key] === null)
      errors.push({ code: 'NotBlank', path: `${at}.${key}`, detail: 'This value should not be blank.' })
  for (const key of Object.keys(value).filter((one) => !ITEM_KEYS.has(one)))
    errors.push({ code: 'FieldNotExpected', path: `${at}.${key}`, detail: 'This field was not expected.' })
  const discount = isObject(value.discount) ? value.discount : { type: 'percentage', value: 0 }
  if (discount.type !== 'percentage' && discount.type !== 'amount')
    fail(errors, 'NotSupportedChoice', `${at}.discount.type`)
  if (errors.length > 0) return undefined
  const { product_id } = value
  if (product_id !== undefined && product_id !== null) {
    const products = ofType(world, 'products')
    if (!products || world.catalogElements.get(Number(product_id))?.catalog_id !== products.id)
      return problem(400, `Invalid products: ${Number(product_id)} in items list`)
  }
  /* A price and a quantity that are not told are nought to amo; numbers in strings it takes. */
  const unit_price = Number(value.unit_price ?? 0)
  const quantity = Number(value.quantity ?? 0)
  const whole = unit_price * quantity
  const off = discount.type === 'amount' ? Number(discount.value) : (whole * Number(discount.value)) / 100
  return {
    sku: value.sku ?? '',
    product_id: product_id ?? null,
    description: value.description ?? '',
    unit_price,
    unit_type: value.unit_type ?? '',
    quantity,
    discount: { type: discount.type, value: Number(discount.value) },
    vat_rate_id: value.vat_rate_id ?? 0,
    vat_rate_value: Number(value.vat_rate_value ?? 0),
    bonus_points_per_purchase: Number(value.bonus_points_per_purchase ?? 0),
    external_uid: value.external_uid ?? '',
    metadata: [],
    is_discount_recalculated: false,
    /* A sum cannot be shared among nothing. */
    is_total_sum_recalculated: quantity === 0,
    total_sum:
      Math.round((whole - off) * (hasVatOnTop ? 1 + Number(value.vat_rate_value ?? 0) / 100 : 1) * 10_000) / 10_000,
  }
}

const CARDS = { contacts: 'Contacts', companies: 'Companies' } as const

/** A link to a card or an element: amo takes the name from what it links to. */
const linkedValue: Read = (world, value, at, errors, field) => {
  if (!isObject(value)) {
    mistyped(errors, at, 'array')
    return undefined
  }
  const { entity_type, entity_id, catalog_id } = value
  if (entity_type === undefined) {
    fail(errors, 'FieldMissing', `${at}.entity_type`)
    return undefined
  }
  /* A field that searches contacts, or companies, links nothing else. */
  if ((field.search_in === 'contacts' || field.search_in === 'companies') && entity_type !== field.search_in)
    return problem(400, 'Wrong linked entity type')
  if (entity_type === 'contacts' || entity_type === 'companies') {
    const card = world[entity_type].get(Number(entity_id))
    if (!card || card.is_deleted) return problem(400, `${CARDS[entity_type]} with id: ${String(entity_id)} not found`)
    return { name: card.name, entity_id: card.id, entity_type, catalog_id: null }
  }
  if (entity_type !== 'catalog_elements') {
    fail(errors, 'NotSupportedChoice', `${at}.entity_type`)
    return undefined
  }
  const element = world.catalogElements.get(Number(entity_id))
  if (!element) return problem(400, `Elements with id: ${String(entity_id)} not found`)
  return { name: element.name, entity_id: element.id, entity_type, catalog_id: catalog_id ?? element.catalog_id }
}

const payerValue: Read = (world, value, at, errors) => {
  if (!isObject(value)) {
    mistyped(errors, at, 'array')
    return undefined
  }
  const { entity_type, entity_id, ...words } = value
  if (entity_type === 'contacts' || entity_type === 'companies') {
    const card = world[entity_type].get(Number(entity_id))
    if (!card || card.is_deleted) return problem(400, `${CARDS[entity_type]} with id: ${String(entity_id)} not found`)
    /* Words beside a link amo drops, the name it takes from the card. */
    return { name: card.name, entity_type, entity_id: card.id }
  }
  return words
}

/* amo keeps a file it does not know with nothing but its uuid. */
const fileValue: Read = (_world, value) =>
  isObject(value) ? { version_uuid: '', file_name: '', file_size: 0, ...value } : undefined

const READERS: Readonly<Record<string, Read>> = {
  items: itemValue,
  linked_entity: linkedValue,
  payer: payerValue,
  file: fileValue,
}

export const isReply = (value: object): value is Reply => 'status' in value

const PATH = 'custom_fields_values'

/**
 * The values of an element after a write: those of the types only lists have are read here, the rest as those of a card.
 * A reply is a refusal amo words itself.
 */
export function writeValues(
  world: World,
  catalog: Catalog,
  current: CustomFieldValue[] | null,
  input: unknown,
  errors: FieldError[],
): { values: CustomFieldValue[] | null } | Reply {
  /* The options of a category stand in `nested`. */
  const fields = fieldsOf(world, catalog.id).map((field) =>
    field.type === 'category'
      ? { ...field, enums: field.nested?.map(({ id, value, sort }) => ({ id, value, sort: sort ?? 0 })) ?? null }
      : field,
  )
  const zone = world.account.datetime_settings.timezone ?? 'UTC'
  const values = writeFields(fields, zone, current, input, PATH, errors, world.drive)
  if (errors.length > 0 || !Array.isArray(input)) return { values }
  const hasVatOnTop =
    values?.find((one) => one.field_code === 'BILL_VAT_TYPE')?.values[0]?.enum_code === 'vat_not_included'
  for (const [index, item] of input.entries()) {
    if (!isObject(item) || item.values === null) continue
    const field = fields.find(
      (one) => one.id === item.field_id || (item.field_id === undefined && one.code === item.field_code),
    )
    const read = field && READERS[field.type]
    const stored = values?.find((one) => one.field_id === field?.id)
    if (!read || !stored) continue
    const kept: { value: unknown }[] = []
    for (const [place, one] of stored.values.entries()) {
      const at = `${PATH}.${index}.values.${place}.value`
      const value = read(world, one.value, at, errors, field, hasVatOnTop)
      if (value === undefined) return { values }
      if (isReply(value)) return value
      if (Object.keys(value).length > 0) kept.push({ value })
    }
    stored.values = kept
  }
  return { values: values?.filter((one) => one.values.length > 0 || one.field_type === 'items') ?? null }
}

/* BUYERS. */

/* The statuses every account with buyers has: name, type, sort, whether it is amo's own, colour. */
const STATUSES = [
  ['Recently bought', 4, 0, true, '#ccff66'],
  ['Stage 1', 0, 1, false, '#fd5598'],
  ['Stage 2', 0, 2, false, '#ccc8f9'],
  ['Stage 3', 0, 3, false, '#ffdc7f'],
  ['Stage 4', 0, 4, false, '#ccff66'],
  ['Purchase today', 1, 9, true, '#99ccff'],
  ['No purchase', 2, 10, true, '#fd5598'],
  ['Closed', 3, 11, true, '#d5d8db'],
] as const

export function addDefaultStatuses(world: World): void {
  /* One may have been made while buyers were off. */
  if ([...world.customerStatuses.values()].some((one) => one.is_default)) return
  for (const [name, type, sort, is_default, color] of STATUSES) {
    const id = takeId(world)
    const status: CustomerStatus = {
      id,
      name,
      type,
      sort,
      is_default,
      color,
      conditions: [],
      account_id: world.account.id,
    }
    world.customerStatuses.set(id, status)
  }
}

/** The one of amo's own statuses of a type. */
export const statusOfType = (world: World, type: number): number =>
  [...world.customerStatuses.values()].find((one) => one.type === type)?.id ?? 0

/** The first stage, where a buyer goes in the mode `segments`. */
export const firstStage = (world: World): number =>
  [...world.customerStatuses.values()].find((one) => one.type === 0)?.id ?? 0

/** The field amo keeps the bonus points of a buyer in; it is made when the first points are given. */
export function pointsField(world: World): CustomField {
  const fields = world.otherFields.get('customers') ?? []
  const found = fields.find((one) => one.code === 'POINTS')
  if (found) return found
  const field: CustomField = {
    id: takeId(world),
    name: 'Bonus points',
    type: 'numeric',
    code: 'POINTS',
    sort: 501,
    is_api_only: false,
    is_predefined: true,
    group_id: null,
    settings: null,
    remind: null,
    required_statuses: [],
    entity_type: 'customers',
    enums: null,
  }
  world.otherFields.set('customers', [...fields, field])
  return field
}

/* SEEDS. */

function seedElement(world: World, given: NonNullable<Seed['catalogElements']>[number], now: number): void {
  const catalog = world.catalogs.get(given.catalog_id)
  const id = given.id ?? takeId(world)
  if (!catalog) throw new Error(`invalid seed: element ${id}: no catalog ${given.catalog_id}`)
  const { custom_fields_values: input, ...rest } = given
  const errors: FieldError[] = []
  const written =
    input === undefined || input === null ? { values: null } : writeValues(world, catalog, null, input, errors)
  if (isReply(written) || errors[0]) throw new Error(`invalid seed: element ${id}: ${errors[0]?.path ?? 'refused'}`)
  world.catalogElements.set(id, {
    name: `Element ${id}`,
    created_by: 0,
    updated_by: 0,
    created_at: now,
    updated_at: now,
    ...rest,
    id,
    custom_fields_values: written.values,
  })
}

/** Lists, their elements and buyers of a seed; the cards they name are there already. */
export function seedStock(world: World, seed: Seed, now: number): void {
  for (const given of seed.catalogs ?? []) newCatalog(world, given, now)
  for (const given of seed.catalogElements ?? []) seedElement(world, given, now)
  world.productsEnabled = seed.productsEnabled ?? ofType(world, 'products') !== undefined

  const hasBuyers = seed.customers !== undefined || world.account.customers_mode !== 'disabled'
  if (hasBuyers) addDefaultStatuses(world)
  for (const given of seed.customerStatuses ?? []) {
    const id = given.id ?? takeId(world)
    world.customerStatuses.set(id, {
      name: `Status ${id}`,
      sort: id,
      type: 0,
      is_default: false,
      color: '#fffeb2',
      conditions: [],
      account_id: world.account.id,
      ...given,
      id,
    })
  }
  for (const given of seed.segments ?? []) {
    const id = given.id ?? takeId(world)
    const segment: Segment = {
      name: `Segment ${id}`,
      color: '10599d',
      created_at: now,
      updated_at: now,
      available_products_price_types: [],
      bonus_points_conversion_rate: 0,
      bonus_points_max_discount: 0,
      custom_fields_values: null,
      account_id: world.account.id,
      ...given,
      id,
    }
    world.segments.set(id, segment)
  }
  for (const given of seed.customers ?? []) {
    const id = given.id ?? takeId(world)
    const { _embedded, ...rest } = given
    world.customers.set(id, {
      name: `Buyer ${id}`,
      next_price: null,
      next_date: null,
      responsible_user_id: world.account.current_user_id,
      status_id: firstStage(world),
      periodicity: 0,
      created_by: 0,
      updated_by: 0,
      created_at: now,
      updated_at: now,
      is_deleted: false,
      custom_fields_values: null,
      points: null,
      account_id: world.account.id,
      ...rest,
      id,
      _embedded: { tags: [], segments: [], ..._embedded },
    })
  }
  for (const given of seed.transactions ?? []) {
    const id = given.id ?? takeId(world)
    if (!world.customers.has(given.customer_id))
      throw new Error(`invalid seed: purchase ${id}: no buyer ${given.customer_id}`)
    world.transactions.set(id, {
      price: 0,
      comment: null,
      completed_at: now,
      created_by: 0,
      updated_by: 0,
      created_at: now,
      updated_at: now,
      account_id: world.account.id,
      catalog_elements: [],
      ...given,
      id,
    })
  }
  for (const agent of seed.agents ?? []) world.agents.set(agent.id, { ...agent })
}
