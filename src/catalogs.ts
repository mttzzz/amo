import { z } from 'zod'

import type { Directory, FieldEncoder } from './directory.ts'
import { AmoError } from './errors.ts'
import type { FieldInputs, WriteOptions } from './fields.ts'
import { Draft, NAME_LIMIT } from './inputs.ts'
import { everyOf, type ListRequest, type Page, pagesOf } from './pages.ts'
import { type Changed, changeMany, checked, checkId, getOne, saysNothing, writeMany, writeOne } from './requests.ts'
import { filledFieldShape } from './shapes.ts'
import type { Transport } from './transport.ts'

/* LISTS AND THEIR ELEMENTS: goods, invoices, the legal people the account issues them from, and lists of its own making. An
   element is a name and custom fields, typed like those of a card (`fields`), and is tied to deals and buyers by `link`
   with `catalog_elements`. The API removes neither: `createPrivate(amo).remove('catalog_elements' | 'catalogs', ids)`. */

export const catalogShape = z.looseObject({
  id: z.int().positive(),
  name: z.string(),
  /** `regular`, `invoices`, `products`, `suppliers` (the legal people invoices are issued from). */
  type: z.string(),
  sort: z.int().nullish(),
  can_add_elements: z.boolean().nullish(),
  can_show_in_cards: z.boolean().nullish(),
  can_link_multiple: z.boolean().nullish(),
  can_be_deleted: z.boolean().nullish(),
  /** **Read by `get` or `pages`, these two are behind the true moment by the UTC offset of the account**; what a write
   *  answers is true. */
  created_at: z.int().nullish(),
  updated_at: z.int().nullish(),
})
export type Catalog = z.infer<typeof catalogShape>

export const elementShape = z.looseObject({
  id: z.int().positive(),
  catalog_id: z.int().positive(),
  /** Empty of an invoice amo has made of a purchase. */
  name: z.string(),
  created_at: z.int(),
  updated_at: z.int(),
  /** 0: a robot, or whoever wrote with a key. */
  created_by: z.int().nullish(),
  updated_by: z.int().nullish(),
  is_deleted: z.boolean().nullish(),
  /** Numbers and prices come as strings, the items of an invoice as objects with numbers. */
  custom_fields_values: z.array(filledFieldShape).nullable(),
  /** `with: ['invoice_link']`: the page of an invoice, `null` of any other element. */
  invoice_link: z.string().nullish(),
  /** `warning.message`: what amo has reckoned anew in an invoice, such as a discount that does not divide. */
  _embedded: z.looseObject({ warning: z.looseObject({ message: z.string().nullish() }).nullish() }).nullish(),
})
export type CatalogElement = z.infer<typeof elementShape>

const productsShape = z.looseObject({
  is_enabled: z.boolean(),
  /** The list of products; 0 while they are off. */
  catalog_id: z.int().nonnegative(),
})
export type ProductsSettings = z.infer<typeof productsShape>

const text = z.string().min(1)
const switches = { can_add_elements: z.boolean().optional(), can_link_multiple: z.boolean().optional() }
const catalogInput = z.strictObject({
  name: text,
  /** `regular` by default. A list of invoices is one to an account, that of products is made by `setProducts`. */
  type: z.enum(['regular', 'invoices', 'products']).optional(),
  ...switches,
})
const catalogChange = z.strictObject({ name: text.optional(), sort: z.int().nonnegative().optional(), ...switches })
const fields = z.custom<FieldInputs>((value) => typeof value === 'object' && value !== null).optional()
const elementInput = z.strictObject({ name: text, fields })
const elementChange = z.strictObject({ name: text.optional(), fields })
const elementOptions = z.strictObject({
  with: z
    .array(z.enum(['invoice_link', 'supplier_field_values']))
    .readonly()
    .optional(),
  id: z.array(z.int().positive()).readonly().optional(),
  query: z.string().min(1).optional(),
  name: z.union([text, z.array(text).readonly()]).optional(),
  limit: z.int().positive().optional(),
})

export type CatalogInput = z.input<typeof catalogInput>
export type CatalogChange = z.input<typeof catalogChange>
export type ElementInput = z.input<typeof elementInput>
export type ElementChange = z.input<typeof elementChange>

/** What amo adds to an element when asked. */
export type ElementWith = 'invoice_link' | 'supplier_field_values'

/** What the list of elements is filtered by. amo ignores every other filter and every order: newest first, oldest first
 *  once anything is searched or filtered, in the order of `id` when that is given. */
export interface ElementOptions {
  with?: readonly ElementWith[]
  id?: readonly number[]
  /** amo's search over names and values of fields; one or two characters find nothing. */
  query?: string
  /** The whole name, whatever the case. */
  name?: string | readonly string[]
  /** 250 by default. */
  limit?: number
}

export interface Elements {
  pages: (options?: ElementOptions) => AsyncGenerator<Page<CatalogElement>, void, void>
  /** By their ids, whoever is not in the map does not exist in this list. */
  byIds: (ids: readonly number[], options?: Pick<ElementOptions, 'with'>) => Promise<Map<number, CatalogElement>>
  /** `null`: there is no such element in this list. */
  get: (id: number, options?: Pick<ElementOptions, 'with'>) => Promise<CatalogElement | null>
  /** An invoice needs its status (`BILL_STATUS`), amo refuses it without one. */
  create: (input: ElementInput, options?: WriteOptions) => Promise<CatalogElement>
  /** 250 at most, all or none. They come back in the order given. 50 a request are wiser: 250 take some 12 seconds. */
  createMany: (inputs: readonly ElementInput[], options?: WriteOptions) => Promise<CatalogElement[]>
  /** Changes only what is named; `null`: nothing was named, and nothing was sent. */
  update: (id: number, change: ElementChange, options?: WriteOptions) => Promise<CatalogElement | null>
  /** Several changes in one request, told one by one in the order given: see `Changed`. amo writes the others when one id is
   *  missing, a wrong value writes none. */
  updateMany: (changes: readonly (ElementChange & { id: number })[], options?: WriteOptions) => Promise<Changed[]>
}

export interface Catalogs {
  pages: (options?: { limit?: number }) => AsyncGenerator<Page<Catalog>, void, void>
  /** Every list of the account: amo allows ten. */
  all: () => Promise<Catalog[]>
  get: (id: number) => Promise<Catalog | null>
  create: (input: CatalogInput, options?: WriteOptions) => Promise<Catalog>
  createMany: (inputs: readonly CatalogInput[], options?: WriteOptions) => Promise<Catalog[]>
  /** `null`: nothing was named. The kind of a list cannot be changed. */
  update: (id: number, change: CatalogChange, options?: WriteOptions) => Promise<Catalog | null>
  updateMany: (changes: readonly (CatalogChange & { id: number })[], options?: WriteOptions) => Promise<Changed[]>
  /** The elements of one list. */
  elements: (catalogId: number) => Elements
  /** Whether products are switched on and which list holds them. */
  productsSettings: () => Promise<ProductsSettings>
  /**
   * Switches products. Switching them on makes their list when there is none; switching them off keeps it. **A read right
   * after may still answer what was before**: believe what this resolves with.
   */
  setProducts: (enabled: boolean) => Promise<ProductsSettings>
}

const LIST = 'GET /api/v4/catalogs'
const ONE = 'GET /api/v4/catalogs/{id}'
const ADD = 'POST /api/v4/catalogs'
const EDIT = 'PATCH /api/v4/catalogs/{id}'
const EDIT_MANY = 'PATCH /api/v4/catalogs'
const ELEMENTS = 'GET /api/v4/catalogs/{list_id}/elements'
const ELEMENT = 'GET /api/v4/catalogs/{list_id}/elements/{element_id}'
const NEW_ELEMENTS = 'POST /api/v4/catalogs/{list_id}/elements'
const EDIT_ELEMENT = 'PATCH /api/v4/catalogs/{list_id}/elements/{element_id}'
const EDIT_ELEMENTS = 'PATCH /api/v4/catalogs/{list_id}/elements'
const PRODUCTS = 'GET /api/v2/products_settings'
const SET_PRODUCTS = 'POST /api/v2/products_settings'

const IDS_AT_ONCE = 250

const several = (value: string | readonly string[]): readonly string[] => (typeof value === 'string' ? [value] : value)
const withQuery = (keys: readonly ElementWith[] = []) => ({ with: keys.length === 0 ? undefined : keys.join(',') })

/* amo ignores a word of `with` it does not know: what was asked for has to be there. */
const shapeWith = (keys: readonly ElementWith[] = []): z.ZodType<CatalogElement> =>
  keys.includes('invoice_link')
    ? elementShape.refine((element) => element.invoice_link !== undefined, { path: ['invoice_link'] })
    : elementShape

function createElements(transport: Transport, directory: FieldEncoder, list_id: number): Elements {
  checkId(ELEMENTS, list_id, 'list_id')

  /** One new or changed element in amo's words; its faults are noted in the draft. */
  async function bodyOf(draft: Draft, shape: z.ZodType<ElementChange>, input: unknown, at: string) {
    const { name, fields: values = {} } = draft.read(shape, input, at) ?? {}
    const { custom_fields_values } = await draft.entity(directory, { catalog: list_id }, { fields: values }, at)
    return {
      ...(name !== undefined && { name: draft.text(name, NAME_LIMIT, `${at}name`) }),
      ...(custom_fields_values !== undefined && { custom_fields_values }),
    }
  }

  async function createMany(inputs: readonly ElementInput[], options?: WriteOptions): Promise<CatalogElement[]> {
    const draft = new Draft(NEW_ELEMENTS, options)
    const body: object[] = []
    for (const [index, input] of inputs.entries()) {
      // oxlint-disable-next-line no-await-in-loop -- the faults are noted in the order of the input
      body.push(await bodyOf(draft, elementInput, input, inputs.length === 1 ? '' : `${index}.`))
    }
    draft.finish()
    const path = { list_id }
    return writeMany(transport, NEW_ELEMENTS, { key: 'elements', shape: elementShape, path, body })
  }

  function pages({ with: keys, id, query, name, limit }: ElementOptions = {}) {
    const asked = id && new Set(id)
    const names = name === undefined ? undefined : several(name)
    const wanted = names && new Set(names.map((one) => one.toLowerCase()))
    const request: ListRequest<CatalogElement> = {
      operation: ELEMENTS,
      key: 'elements',
      shape: shapeWith(keys),
      parts: {
        path: { list_id },
        query: { ...withQuery(keys), 'filter[id][]': id, query, 'filter[name][]': names },
      },
      limit,
      fits: (element) => (asked?.has(element.id) ?? true) && (wanted?.has(element.name.toLowerCase()) ?? true),
    }
    return pagesOf(transport, request)
  }

  return {
    pages: (options = {}) => pages(checked(ELEMENTS, elementOptions, options)),

    async byIds(ids, { with: keys } = {}) {
      const all = [...new Set(ids)]
      for (const id of all) checkId(ELEMENTS, id)
      const found = new Map<number, CatalogElement>()
      const chunks = Array.from({ length: Math.ceil(all.length / IDS_AT_ONCE) }, async (_, index) => {
        const chunk = all.slice(index * IDS_AT_ONCE, (index + 1) * IDS_AT_ONCE)
        for await (const { items, rejected } of pages({ with: keys, id: chunk })) {
          /* Left out, it would pass for one that does not exist. */
          if (rejected.length > 0) {
            const faults = [{ path: '_embedded.elements', code: 'unreadable' }]
            throw new AmoError('unavailable', { operation: ELEMENTS, faults })
          }
          for (const item of items) found.set(item.id, item)
        }
      })
      await Promise.all(chunks)
      return found
    },

    async get(id, { with: keys } = {}) {
      checkId(ELEMENT, id)
      return getOne(transport, ELEMENT, shapeWith(keys), {
        path: { list_id, element_id: id },
        query: withQuery(keys),
      })
    },

    async create(input, options) {
      const [element] = await createMany([input], options)
      if (!element) throw new AmoError('unknown_outcome', { operation: NEW_ELEMENTS })
      return element
    },

    createMany,

    async update(id, change, options) {
      checkId(EDIT_ELEMENT, id)
      const draft = new Draft(EDIT_ELEMENT, options)
      const body = await bodyOf(draft, elementChange, change, '')
      draft.finish()
      if (saysNothing(body)) return null
      return writeOne(transport, EDIT_ELEMENT, elementShape, { path: { list_id, element_id: id }, body })
    },

    async updateMany(changes, options) {
      const draft = new Draft(EDIT_ELEMENTS, options)
      const body: { id: number }[] = []
      for (const [index, { id, ...change }] of changes.entries()) {
        // oxlint-disable-next-line no-await-in-loop -- the faults are noted in the order of the input
        body.push({ id, ...(await bodyOf(draft, elementChange, change, `${index}.`)) })
      }
      draft.finish()
      return changeMany(transport, EDIT_ELEMENTS, { key: 'elements', path: { list_id }, body })
    },
  }
}

function catalogBody<T extends CatalogChange>(draft: Draft, shape: z.ZodType<T>, input: unknown, at: string) {
  const { name, ...rest }: CatalogChange = draft.read(shape, input, at) ?? {}
  return { ...rest, ...(name !== undefined && { name: draft.text(name, NAME_LIMIT, `${at}name`) }) }
}

const listRequest = (limit?: number) => ({
  operation: LIST,
  key: 'catalogs',
  shape: catalogShape,
  parts: {},
  limit,
})

export function createCatalogs(transport: Transport, directory: Directory & FieldEncoder): Catalogs {
  async function createMany(inputs: readonly CatalogInput[], options?: WriteOptions): Promise<Catalog[]> {
    const draft = new Draft(ADD, options)
    const body = inputs.map((input, index) =>
      catalogBody(draft, catalogInput, input, inputs.length === 1 ? '' : `${index}.`),
    )
    draft.finish()
    return writeMany(transport, ADD, { key: 'catalogs', shape: catalogShape, body })
  }

  return {
    pages: ({ limit } = {}) => pagesOf(transport, listRequest(limit)),
    all: () => everyOf(transport, listRequest()),
    async get(id) {
      checkId(ONE, id)
      return getOne(transport, ONE, catalogShape, { path: { id } })
    },
    async create(input, options) {
      const [catalog] = await createMany([input], options)
      if (!catalog) throw new AmoError('unknown_outcome', { operation: ADD })
      return catalog
    },
    createMany,
    async update(id, change, options) {
      checkId(EDIT, id)
      const draft = new Draft(EDIT, options)
      const body = catalogBody(draft, catalogChange, change, '')
      draft.finish()
      if (saysNothing(body)) return null
      return writeOne(transport, EDIT, catalogShape, { path: { id }, body })
    },
    async updateMany(changes, options) {
      const draft = new Draft(EDIT_MANY, options)
      const body = changes.map(({ id, ...change }, index) => ({
        id,
        ...catalogBody(draft, catalogChange, change, `${index}.`),
      }))
      draft.finish()
      return changeMany(transport, EDIT_MANY, { key: 'catalogs', body })
    },
    elements: (catalogId) => createElements(transport, directory, catalogId),
    async productsSettings() {
      return writeOne(transport, PRODUCTS, productsShape, {})
    },
    async setProducts(enabled) {
      const body = checked(SET_PRODUCTS, z.strictObject({ enabled: z.boolean() }), { enabled })
      /* The reference's table calls it `enable`, amo reads only `enabled`. */
      return writeOne(transport, SET_PRODUCTS, productsShape, { body })
    },
  }
}
