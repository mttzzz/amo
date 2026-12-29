import { afterEach, expect, test } from 'bun:test'

import { fieldValue, fieldValues } from '../src/index.ts'
import { type AmoServer, type Seed, startAmo } from '../src/test/index.ts'
import { clientOf, refusalOf } from './support.ts'

/* LISTS, THEIR ELEMENTS AND THE SWITCH OF PRODUCTS. */

const servers: AmoServer[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

async function start(seed: Seed = {}) {
  const server = await startAmo(seed)
  servers.push(server)
  return { server, amo: clientOf({ fetch: server.fetch }) }
}

async function idsOf(pages: AsyncGenerator<{ items: { id: number }[] }>): Promise<number[]> {
  const found: number[] = []
  for await (const { items } of pages) found.push(...items.map(({ id }) => id))
  return found
}

test('the values of an element are typed by the fields of its list and come back as amo keeps them', async () => {
  const { amo } = await start({ catalogs: [{ id: 30, type: 'products' }] })
  const elements = amo.catalogs.elements(30)
  const made = await elements.create({
    name: 'Chair',
    fields: { SKU: 'A-1', PRICE: 10.5, GROUP: 'All goods', UNIT: 'pcs' },
  })
  const read = await elements.get(made.id)
  expect(fieldValue(read!, 'PRICE')).toBe('10.5')
  expect(fieldValue(read!, 'UNIT')).toBe('pcs')
  expect(fieldValues(read!, 'GROUP')).toEqual(['All goods'])
  expect((await refusalOf(elements.update(made.id, { fields: { UNIT: 'barrels' } }))).kind).toBe('invalid')
})

test('an invoice needs its status, counts its items and takes the names from what it links to', async () => {
  const { amo } = await start({
    catalogs: [
      { id: 40, type: 'invoices' },
      { id: 41, type: 'suppliers' },
    ],
    contacts: [{ id: 5, name: 'Ann' }],
    catalogElements: [{ id: 42, catalog_id: 41, name: 'Mine' }],
  })
  const invoices = amo.catalogs.elements(40)
  expect((await refusalOf(invoices.create({ name: 'No status' }))).kind).toBe('invalid')

  const invoice = await invoices.create({
    name: 'N1',
    fields: {
      BILL_STATUS: 'Created',
      SUPPLIER: { entity_id: 42 },
      PAYER: { entity_id: 5, entity_type: 'contacts' },
      ITEMS: [{ unit_price: 100, quantity: '2', discount: { type: 'percentage', value: 10 } }],
    },
  })
  expect(fieldValue(invoice, 'ITEMS')).toMatchObject({ unit_price: 100, quantity: 2, total_sum: 180 })
  expect(fieldValue(invoice, 'PAYER')).toMatchObject({ name: 'Ann', entity_id: 5 })

  const read = await invoices.get(invoice.id, { with: ['invoice_link', 'supplier_field_values'] })
  expect(read?.invoice_link).toBeString()
  expect(fieldValue(read!, 'SUPPLIER')).toMatchObject({ entity_id: 42, name: 'Mine' })
})

test('more ids than amo takes at once are all found, and whoever is not in the map is not there', async () => {
  const catalogElements = Array.from({ length: 260 }, (_, index) => ({ id: 1000 + index, catalog_id: 30 }))
  const { amo } = await start({ catalogs: [{ id: 30 }], catalogElements })
  const wanted = [...catalogElements.map(({ id }) => id), 9999]
  const found = await amo.catalogs.elements(30).byIds(wanted)
  expect(found.size).toBe(260)
  expect(found.has(9999)).toBe(false)
  expect(await idsOf(amo.catalogs.elements(30).pages({ name: 'element 1003' }))).toEqual([1003])
})

test('of several changes the one amo does not have is told apart, the others are written', async () => {
  const { amo } = await start({ catalogs: [{ id: 30 }], catalogElements: [{ id: 31, catalog_id: 30 }] })
  const elements = amo.catalogs.elements(30)
  const told = await elements.updateMany([
    { id: 31, name: 'Kept' },
    { id: 999, name: 'Gone' },
  ])
  expect(told.map(({ outcome }) => outcome)).toEqual(['written', 'missing'])
  expect((await elements.get(31))?.name).toBe('Kept')
  expect(await elements.get(999)).toBeNull()
})

test('one list of invoices to an account, and the list of products is made and left by the switch', async () => {
  const { amo } = await start()
  await amo.catalogs.create({ name: 'Bills', type: 'invoices' })
  expect((await refusalOf(amo.catalogs.create({ name: 'Bills again', type: 'invoices' }))).kind).toBe('invalid')

  const on = await amo.catalogs.setProducts(true)
  expect(on.is_enabled).toBe(true)
  const lists = await amo.catalogs.all()
  expect(lists.find(({ id }) => id === on.catalog_id)).toMatchObject({ type: 'products', can_be_deleted: false })
  expect(await amo.catalogs.setProducts(false)).toMatchObject({ is_enabled: false, catalog_id: 0 })
  expect(await amo.catalogs.all()).toHaveLength(lists.length)
})
