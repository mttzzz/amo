import { z } from '#zod'

import { mapByIds } from './by-ids.ts'
import type { Directory, FieldEncoder } from './directory.ts'
import { AmoError } from './errors.ts'
import type { FieldInputs, WriteOptions } from './fields.ts'
import { checkQuery, namesOf } from './filters.ts'
import { Draft, NAME_LIMIT } from './inputs.ts'
import { everyOf, type ListRequest, type Page, pagesOf } from './pages.ts'
import {
  type Changed,
  changeMany,
  checked,
  checkId,
  getOne,
  saysNothing,
  writeFresh,
  writeMany,
  writeOne,
} from './requests.ts'
import { filledFieldShape, selfLinks } from './shapes/common.ts'
import { extra, softObject } from './shapes/soft.ts'
import type { Transport } from './transport.ts'

/* LISTS AND THEIR ELEMENTS: goods, invoices, the legal people the account issues them from, and lists of its own making. An
   element is a name and custom fields, typed like those of a card (`fields`), and is tied to deals and buyers by `link`
   with `catalog_elements`. The API removes neither: `createPrivate(amo).remove('catalog_elements' | 'catalogs', ids)`. */

export const catalogShape = softObject({
  id: z.int().positive(),
  name: z.string(),
  created_by: extra(z.int().nullable()),
  updated_by: extra(z.int().nullable()),
  account_id: extra(z.int()),
  sdk_widget_code: extra(z.unknown()),
  _links: selfLinks,
  /** `regular`, `invoices`, `products`, `suppliers` (the legal people invoices are issued from). */
  type: z.string(),
  sort: extra(z.int().nullable()),
  can_add_elements: extra(z.boolean().nullable()),
  can_show_in_cards: extra(z.boolean().nullable()),
  can_link_multiple: extra(z.boolean().nullable()),
  can_be_deleted: extra(z.boolean().nullable()),
  /** **Read by `get` or `pages`, these two are behind the true moment by the UTC offset of the account**; what a write
   *  answers is true. */
  created_at: extra(z.int().nullable()),
  updated_at: extra(z.int().nullable()),
})
export type Catalog = z.infer<typeof catalogShape>

export const elementShape = softObject({
  id: z.int().positive(),
  catalog_id: z.int().positive(),
  account_id: extra(z.int()),
  _links: selfLinks,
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
  _embedded: softObject({ warning: extra(softObject({ message: z.string().nullish() }).nullable()) }).nullish(),
})
export type CatalogElement = z.infer<typeof elementShape>

const productsShape = softObject({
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
  /** An invoice needs its status (`BILL_STATUS`), amo refuses it without one. **amo does not reckon its sum**: `BILL_PRICE`
   *  is what the caller writes, and it does not follow the lines of `ITEMS`. */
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

const withQuery = (keys: readonly ElementWith[] = []) => ({ with: keys.length === 0 ? undefined : keys.join(',') })

/* A supplier that was expanded carries its name beside the id. */
const isExpanded = ({ custom_fields_values }: CatalogElement): boolean =>
  (custom_fields_values ?? []).every(
    (field) =>
      field.field_type !== 'supplier' ||
      field.values.every(({ value }) => typeof value === 'object' && value !== null && 'name' in value),
  )

/* amo ignores a word of `with` it does not know: what was asked for has to be there. */
const shapeWith = (keys: readonly ElementWith[] = []): z.ZodType<CatalogElement> => {
  if (keys.length === 0) return elementShape
  return elementShape.refine(
    (element) =>
      (!keys.includes('invoice_link') || element.invoice_link !== undefined) &&
      (!keys.includes('supplier_field_values') || isExpanded(element)),
    { path: ['with'] },
  )
}

function createElements(transport: Transport, directory: Directory & FieldEncoder, list_id: number): Elements {
  checkId(ELEMENTS, list_id, 'list_id')

  /** One new or changed element in amo's words; its faults are noted in the draft. */
  async function bodyOf(draft: Draft, shape: z.ZodType<ElementChange>, input: unknown, at: string) {
    const { name, fields: values = {} } = draft.read(shape, input, at) ?? {}
    const { custom_fields_values } = await draft.entity(directory, { catalog: list_id }, { fields: values }, at)
    return {
      ...(name !== undefined && { name: draft.name(name, NAME_LIMIT, `${at}name`) }),
      ...(custom_fields_values !== undefined && { custom_fields_values }),
    }
  }

  async function createMany(inputs: readonly ElementInput[], options?: WriteOptions): Promise<CatalogElement[]> {
    const build = async () => {
      const draft = new Draft(NEW_ELEMENTS, options)
      const body: object[] = []
      for (const [index, input] of inputs.entries()) {
        // oxlint-disable-next-line no-await-in-loop -- the faults are noted in the order of the input
        body.push(await bodyOf(draft, elementInput, input, inputs.length === 1 ? '' : `${index}.`))
      }
      draft.finish()
      return body
    }
    const path = { list_id }
    return writeFresh(directory, build, (body) =>
      writeMany(transport, NEW_ELEMENTS, { key: 'elements', shape: elementShape, path, body }),
    )
  }

  function pages({ with: keys, id, query, name, limit }: ElementOptions = {}) {
    checkQuery(ELEMENTS, query)
    const asked = id && new Set(id)
    const names = name === undefined ? undefined : namesOf(ELEMENTS, name)
    const request: ListRequest<CatalogElement> = {
      operation: ELEMENTS,
      key: 'elements',
      shape: shapeWith(keys),
      parts: {
        path: { list_id },
        query: { ...withQuery(keys), 'filter[id][]': id, query, 'filter[name][]': names?.wanted },
      },
      limit,
      fits: (element) => (asked?.has(element.id) ?? true) && (names?.has(element.name) ?? true),
    }
    return pagesOf(transport, request)
  }

  return {
    pages: (options = {}) => pages(checked(ELEMENTS, elementOptions, options)),

    byIds: (ids, { with: keys } = {}) =>
      mapByIds(ELEMENTS, 'elements', ids, (chunk) => pages({ with: keys, id: chunk })),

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
      const build = async () => {
        const draft = new Draft(EDIT_ELEMENT, options)
        const body = await bodyOf(draft, elementChange, change, '')
        draft.finish()
        return body
      }
      return writeFresh(directory, build, async (body) =>
        saysNothing(body)
          ? null
          : writeOne(transport, EDIT_ELEMENT, elementShape, { path: { list_id, element_id: id }, body }),
      )
    },

    async updateMany(changes, options) {
      const build = async () => {
        const draft = new Draft(EDIT_ELEMENTS, options)
        const body: { id: number }[] = []
        for (const [index, { id, ...change }] of changes.entries()) {
          // oxlint-disable-next-line no-await-in-loop -- the faults are noted in the order of the input
          body.push({ id, ...(await bodyOf(draft, elementChange, change, `${index}.`)) })
        }
        draft.finish()
        return body
      }
      return writeFresh(directory, build, (body) =>
        changeMany(transport, EDIT_ELEMENTS, { key: 'elements', path: { list_id }, body, isBatch: true }),
      )
    },
  }
}

function catalogBody<T extends CatalogChange>(draft: Draft, shape: z.ZodType<T>, input: unknown, at: string) {
  const { name, ...rest }: CatalogChange = draft.read(shape, input, at) ?? {}
  return { ...rest, ...(name !== undefined && { name: draft.name(name, NAME_LIMIT, `${at}name`) }) }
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
