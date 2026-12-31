// Lists and their elements: goods, invoices, the legal people invoices are issued from, lists of one's own; and the switch
// of products. What amo refuses and what it takes in silence was seen on a live account (docs/facts.md).

import { badBody, batch } from './cards.ts'
import { watchElement } from './changes.ts'
import { ids, list, readFilters } from './list.ts'
import {
  type Ctx,
  fail,
  type FieldError,
  isInt,
  isObject,
  type ItemErrors,
  link,
  mistyped,
  NO_CONTENT,
  ok,
  problem,
  refused,
  type Reply,
  requestId,
  searchOf,
  withs,
} from './reply.ts'
import { catalogName, fieldsOf, filled, isReply, newCatalog, ofType, writeValues } from './stock.ts'
import type { Catalog, CatalogElement, CustomFieldValue, World } from './types.ts'
import { zoneOffset } from './values.ts'
import { nextId } from './world.ts'

const AT_ONCE = 250

/* LISTS. */

/** Read by `GET`, the times of a list are behind by the offset of the account. */
function readView(ctx: Ctx, catalog: Catalog) {
  const zone = ctx.world.account.datetime_settings.timezone ?? 'UTC'
  const late = zoneOffset(ctx.now * 1000, zone) / 1000
  return {
    ...catalog,
    sdk_widget_code: null,
    account_id: ctx.world.account.id,
    created_at: catalog.created_at - late,
    updated_at: catalog.updated_at - late,
    _links: link(ctx, `catalogs/${catalog.id}`),
  }
}
const writtenView = (ctx: Ctx, catalog: Catalog, request: string) => ({
  ...catalog,
  account_id: ctx.world.account.id,
  request_id: request,
  _links: link(ctx, `catalogs/${catalog.id}`),
})

export function listCatalogs(ctx: Ctx): Reply {
  return list(ctx, {
    key: 'catalogs',
    items: [...ctx.world.catalogs.values()],
    view: (catalog) => readView(ctx, catalog),
    id: (catalog) => catalog.id,
    natural: (a, b) => a.sort - b.sort || a.id - b.id,
  })
}

export function getCatalog(ctx: Ctx): Reply {
  const catalog = ctx.world.catalogs.get(Number(ctx.params[0]))
  return catalog ? ok(readView(ctx, catalog)) : NO_CONTENT
}

/** amo lists what it refuses in an array when those are the first of the request, and by their places otherwise. */
function refusedElements(refusals: { place: number; id: number | string; code: number; message: string }[]): Reply {
  const told = refusals.map(({ place, id, code, message }) => ({ id, code, message, request_id: place }))
  const isList = refusals.every(({ place }, index) => place === index)
  const errors = isList ? told : Object.fromEntries(refusals.map(({ place }, index) => [place, told[index]]))
  return problem(400, 'Invalid request body', { errors })
}

export function createCatalogs(ctx: Ctx): Reply {
  const { world, now } = ctx
  const items = batch(ctx)
  if (!items) return badBody(ctx)
  const faults: ItemErrors[] = []
  const refusals: { place: number; id: number; code: number; message: string }[] = []
  for (const [place, item] of items.entries()) {
    if (typeof item.name !== 'string' || catalogName(item.name) === '') return problem(400, 'Error 400.')
    const type = item.type ?? 'regular'
    if (type !== 'regular' && type !== 'invoices' && type !== 'products') {
      const errors: FieldError[] = []
      fail(errors, 'NotSupportedChoice', 'type')
      faults.push({ request_id: requestId(item, place), errors })
    } else if (type === 'invoices' && ofType(world, 'invoices')) {
      refusals.push({ place, id: place, code: 400, message: "You can't add invoices catalogs anymore" })
    } else if (type === 'products') refusals.push({ place, id: place, code: 402, message: 'Error 402.' })
  }
  if (faults.length > 0) return refused(faults)
  if (refusals.length > 0) return refusedElements(refusals)
  const made = items.map((item, place) => {
    for (const key of Object.keys(item)) {
      if (!['name', 'type', 'can_add_elements', 'can_link_multiple', 'sort', 'request_id'].includes(key))
        ctx.ignore(key)
    }
    const catalog = newCatalog(
      world,
      {
        name: catalogName(String(item.name)),
        type: typeof item.type === 'string' ? item.type : 'regular',
        ...(typeof item.can_add_elements === 'boolean' && { can_add_elements: item.can_add_elements }),
        ...(typeof item.can_link_multiple === 'boolean' && { can_link_multiple: item.can_link_multiple }),
      },
      now,
    )
    return writtenView(ctx, catalog, requestId(item, place))
  })
  return { status: 200, list: 'catalogs', json: { _links: link(ctx, 'catalogs'), _embedded: { catalogs: made } } }
}

const CATALOG_KEYS = new Set(['name', 'sort', 'can_add_elements', 'can_link_multiple', 'id', 'request_id'])

function applyCatalog(ctx: Ctx, catalog: Catalog, item: Record<string, unknown>): void {
  for (const key of Object.keys(item)) if (!CATALOG_KEYS.has(key)) ctx.ignore(key)
  if (typeof item.name === 'string') catalog.name = catalogName(item.name)
  if (isInt(item.sort)) catalog.sort = Math.ceil(item.sort / 10) * 10
  if (typeof item.can_add_elements === 'boolean') catalog.can_add_elements = item.can_add_elements
  if (typeof item.can_link_multiple === 'boolean') catalog.can_link_multiple = item.can_link_multiple
  Object.assign(catalog, { updated_at: ctx.now, updated_by: ctx.world.account.current_user_id })
}

export function updateCatalogs(ctx: Ctx): Reply {
  const single = ctx.params[0] !== undefined
  const items = single ? (isObject(ctx.body) ? [ctx.body] : undefined) : batch(ctx)
  if (!items) return badBody(ctx)
  const wanted = items.map((item) => (single ? Number(ctx.params[0]) : Number(item.id)))
  /* A name that is none, or nothing that could be changed: amo names no field. */
  const isEmpty = (item: Record<string, unknown>) =>
    (typeof item.name === 'string' && catalogName(item.name) === '') ||
    !Object.keys(item).some((key) => CATALOG_KEYS.has(key) && key !== 'id' && key !== 'request_id')
  if (items.some(isEmpty)) return problem(400, 'Error 400.')
  const lost: Record<string, unknown> = {}
  const changed = new Map<number, Catalog>()
  for (const [index, item] of items.entries()) {
    const id = wanted[index]!
    const catalog = ctx.world.catalogs.get(id)
    if (!catalog) {
      const asked = single ? String(id) : id
      lost[id] = { id: asked, code: 404, message: 'Error 282.', request_id: asked }
      continue
    }
    applyCatalog(ctx, catalog, item)
    changed.set(id, catalog)
  }
  if (Object.keys(lost).length > 0) return problem(400, 'Invalid request body', { errors: lost })
  const views = [...changed.values()].map((catalog) => writtenView(ctx, catalog, String(catalog.id)))
  if (single) return ok(views[0])
  return { status: 200, list: 'catalogs', json: { _links: link(ctx, 'catalogs'), _embedded: { catalogs: views } } }
}

/* ELEMENTS. */

/** Supplier values with the parts of the legal person, `with=supplier_field_values`. */
function expanded(world: World, values: CustomFieldValue[] | null): CustomFieldValue[] | null {
  return (
    values?.map((field) => {
      if (field.field_type !== 'supplier') return field
      const [held] = field.values
      const id = isObject(held?.value) ? Number(held.value.entity_id) : 0
      const supplier = world.catalogElements.get(id)
      if (!supplier) return field
      const part = (code: string) =>
        supplier.custom_fields_values?.find((one) => one.field_code === `SUPPLIER_${code}`)?.values[0]?.value ?? null
      const value = {
        entity_id: id,
        name: supplier.name,
        vat_id: part('VAT_ID'),
        kpp: null,
        tax_registration_reason_code: part('TAX_REGISTRATION_REASON_CODE'),
        bank_code: part('BANK_IDENTIFICATION_CODE'),
        address: part('LEGAL_ADDRESS'),
        bank_account_number: part('ACCOUNT_NUMBER'),
      }
      return { ...field, values: [{ value }] }
    }) ?? null
  )
}

const RECALCULATED =
  'The total amount of the position, including VAT, is not a multiple of the number of products, we have adjusted the amount'
const warningOf = (values: CustomFieldValue[] | null) =>
  values?.some((field) =>
    field.field_type === 'items'
      ? field.values.some(({ value }) => isObject(value) && value.is_total_sum_recalculated === true)
      : false,
  )
    ? RECALCULATED
    : null

function elementView(ctx: Ctx, element: CatalogElement, asked: ReadonlySet<string>) {
  const isInvoice = ctx.world.catalogs.get(element.catalog_id)?.type === 'invoices'
  const { custom_fields_values: values, ...rest } = element
  return {
    ...rest,
    is_deleted: null,
    custom_fields_values: asked.has('supplier_field_values') ? expanded(ctx.world, values) : values,
    account_id: ctx.world.account.id,
    ...(asked.has('invoice_link') && {
      invoice_link: isInvoice ? `https://pay.example.invalid/${element.id}` : null,
    }),
    _embedded: { warning: { message: warningOf(values) } },
    _links: link(ctx, `catalogs/${element.catalog_id}/elements/${element.id}`),
  }
}

const WITH = ['invoice_link', 'supplier_field_values']

/* amo's search finds nothing by one or two characters. */
function found(element: CatalogElement, query: string): boolean {
  const text = query.toLowerCase()
  if (text.length < 3) return false
  const values = (element.custom_fields_values ?? []).flatMap((field) => field.values.map(({ value }) => String(value)))
  return [element.name, ...values].some((value) => value.toLowerCase().includes(text))
}

export function listElements(ctx: Ctx): Reply {
  const catalog = ctx.world.catalogs.get(Number(ctx.params[0]))
  if (!catalog) return problem(400, 'Error 288.')
  const asked = withs(ctx, WITH)
  let elements = [...ctx.world.catalogElements.values()].filter((one) => one.catalog_id === catalog.id)
  const query = searchOf(ctx)
  if (query) elements = elements.filter((one) => found(one, query))
  /* Asked by their ids they come in the order asked; searched or filtered by anything the oldest first, else the newest. */
  const filters = readFilters(ctx.query)
  const order = (filters.get('id') ?? []).map((part) => Number(part.value))
  const sign = query || filters.size > 0 ? 1 : -1
  return list(ctx, {
    key: 'elements',
    items: elements,
    view: (element) => elementView(ctx, element, asked),
    id: (element) => element.id,
    filters: {
      id: ids((element) => element.id),
      name: (parts) => {
        const wanted = new Set(parts.map(({ value }) => value.toLowerCase()))
        return (element) => wanted.has(element.name.toLowerCase())
      },
    },
    natural: order.length > 0 ? (a, b) => order.indexOf(a.id) - order.indexOf(b.id) : (a, b) => (a.id - b.id) * sign,
    nextWhenFull: true,
    params: ['with', 'query'],
    /* 50 by default here, unlike other lists. */
    max: ctx.query.has('limit') ? AT_ONCE : 50,
  })
}

export function getElement(ctx: Ctx): Reply {
  const element = ctx.world.catalogElements.get(Number(ctx.params[1]))
  if (!element || element.catalog_id !== Number(ctx.params[0])) return NO_CONTENT
  return ok(elementView(ctx, element, withs(ctx, WITH)))
}

/** A name amo keeps: it loses emoji, and may be left without anything. */
const elementName = (value: unknown) => (typeof value === 'string' ? catalogName(value) : '')

const ELEMENT_KEYS = new Set(['id', 'name', 'custom_fields_values', 'request_id'])
/* The one field amo does not let an invoice be without. */
const lacksStatus = (catalog: Catalog, values: CustomFieldValue[] | null) =>
  catalog.type === 'invoices' && !values?.some((one) => one.field_code === 'BILL_STATUS')

/* amo gives every invoice the key of its payment page. */
function withPaymentKey(world: World, catalog: number, id: number, values: CustomFieldValue[] | null) {
  const field = fieldsOf(world, catalog).find((one) => one.code === 'INVOICE_HASH_LINK')
  return field ? [...(values ?? []), filled(field, [{ value: `key${id}` }])] : values
}

const elementsReply = (ctx: Ctx, catalog: number, made: unknown[]): Reply => ({
  status: 200,
  list: 'elements',
  json: { _links: link(ctx, `catalogs/${catalog}/elements`), _embedded: { elements: made } },
})
const writtenElement = (ctx: Ctx, element: CatalogElement, request: string) => ({
  ...elementView(ctx, element, new Set(['invoice_link'])),
  request_id: request,
})

export function createElements(ctx: Ctx): Reply {
  const { world, now } = ctx
  const catalog = world.catalogs.get(Number(ctx.params[0]))
  if (!catalog) return problem(400, 'Error 298.')
  const items = batch(ctx)
  if (!items) return badBody(ctx)
  if (items.length > AT_ONCE) return problem(400, `Request data  should contain ${AT_ONCE} elements or less`)
  const faults: ItemErrors[] = []
  const refusals: { place: number; id: number; code: number; message: string }[] = []
  const planned: { name: string; values: CustomFieldValue[] | null; request: string }[] = []
  for (const [place, item] of items.entries()) {
    const errors: FieldError[] = []
    for (const key of Object.keys(item)) if (!ELEMENT_KEYS.has(key)) ctx.ignore(key)
    if (item.name === undefined) fail(errors, 'FieldMissing', 'name')
    else if (typeof item.name !== 'string') mistyped(errors, 'name', 'string')
    const written = writeValues(world, catalog, null, item.custom_fields_values, errors)
    if (isReply(written)) return written
    if (errors.length > 0) faults.push({ request_id: requestId(item, place), errors })
    else if (elementName(item.name) === '' || lacksStatus(catalog, written.values))
      refusals.push({ place, id: place, code: 400, message: 'Error 285.' })
    planned.push({ name: elementName(item.name), values: written.values, request: requestId(item, place) })
  }
  if (faults.length > 0) return refused(faults)
  if (refusals.length > 0) return refusedElements(refusals)
  const made = planned.map(({ name, values, request }) => {
    const id = nextId(world, world.catalogElements)
    const element: CatalogElement = {
      id,
      catalog_id: catalog.id,
      name,
      created_by: 0,
      updated_by: 0,
      created_at: now,
      updated_at: now,
      custom_fields_values: catalog.type === 'invoices' ? withPaymentKey(world, catalog.id, id, values) : values,
    }
    world.catalogElements.set(id, element)
    return writtenElement(ctx, element, request)
  })
  return elementsReply(ctx, catalog.id, made)
}

export function updateElements(ctx: Ctx): Reply {
  const { world, now } = ctx
  const catalog = world.catalogs.get(Number(ctx.params[0]))
  const single = ctx.params[1] !== undefined
  const items = single ? (isObject(ctx.body) ? [ctx.body] : undefined) : batch(ctx)
  if (!items) return badBody(ctx)
  if (items.length > AT_ONCE) return problem(400, `Request data  should contain ${AT_ONCE} elements or less`)
  const lost: Record<string, unknown> = {}
  const faults: ItemErrors[] = []
  const planned = new Map<number, () => void>()
  for (const [place, item] of items.entries()) {
    const id = single ? Number(ctx.params[1]) : Number(item.id)
    const asked = single ? String(id) : id
    const element = world.catalogElements.get(id)
    const errors: FieldError[] = []
    for (const key of Object.keys(item)) if (!ELEMENT_KEYS.has(key)) ctx.ignore(key)
    /* Values are judged before amo looks for the element. */
    const current = element?.custom_fields_values ?? null
    const written = catalog && writeValues(world, catalog, current, item.custom_fields_values, errors)
    if (written && isReply(written)) return written
    if (errors.length > 0) {
      faults.push({ request_id: requestId(item, place), errors })
      continue
    }
    if (!written || !element || element.catalog_id !== catalog?.id) {
      const message = element ? 'Not found' : 'Error 282.'
      lost[id] = { id: asked, code: 404, message, request_id: asked }
      continue
    }
    /* `null` leaves the name as it was. */
    const isNamed = item.name !== undefined && item.name !== null
    if (isNamed && elementName(item.name) === '') {
      lost[id] = { id: asked, code: 400, message: 'Empty "name" field', request_id: asked }
      continue
    }
    if (lacksStatus(catalog, written.values))
      lost[id] = { id: asked, code: 400, message: 'Error 285.', request_id: asked }
    else
      planned.set(id, () => {
        const tell = watchElement(world, element, fieldsOf(world, catalog.id), now)
        if (isNamed) element.name = elementName(item.name)
        element.custom_fields_values = written.values
        element.updated_at = now
        tell()
      })
  }
  /* A wrong value writes nothing; an element that is not there leaves the others written. */
  if (faults.length > 0) return refused(faults)
  for (const write of planned.values()) write()
  if (Object.keys(lost).length > 0) return problem(400, 'Invalid request body', { errors: lost })
  const made = [...planned.keys()].map((id) => writtenElement(ctx, world.catalogElements.get(id)!, String(id)))
  if (single) return ok(made[0])
  return elementsReply(ctx, catalog!.id, made)
}

/* PRODUCTS. */

const settings = (ctx: Ctx, method: 'get' | 'post') =>
  ok({
    is_enabled: ctx.world.productsEnabled,
    catalog_id: ctx.world.productsEnabled ? (ofType(ctx.world, 'products')?.id ?? 0) : 0,
    _links: { self: { href: '/api/v2/products_settings', method } },
  })

export const getProducts = (ctx: Ctx): Reply => settings(ctx, 'get')

export function setProducts(ctx: Ctx): Reply {
  const enabled = isObject(ctx.body) ? ctx.body.enabled : undefined
  if (enabled === undefined) {
    const detail = 'Пустое тело запроса при типе запроса POST'
    return { status: 400, json: { title: 'Error', detail, status: 400 } }
  }
  ctx.world.productsEnabled = Boolean(enabled)
  if (enabled && !ofType(ctx.world, 'products')) newCatalog(ctx.world, { type: 'products' }, ctx.now)
  return settings(ctx, 'post')
}
