import { afterEach, expect, test } from 'bun:test'

import { fieldValue } from '../src/index.ts'
import { createPrivate } from '../src/private/index.ts'
import { type AmoServer, type Seed, startAmo } from '../src/test/index.ts'
import { clientOf, refusalOf } from './support.ts'

/* BUYERS, THEIR PURCHASES, POINTS, STATUSES AND SEGMENTS. */

const servers: AmoServer[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

async function start(seed: Seed = {}) {
  const server = await startAmo(seed)
  servers.push(server)
  return { server, amo: clientOf({ fetch: server.fetch }) }
}

async function itemsOf<T>(pages: AsyncGenerator<{ items: T[] }>): Promise<T[]> {
  const found: T[] = []
  for await (const { items } of pages) found.push(...items)
  return found
}

const SEGMENTS: Seed = {
  account: { customers_mode: 'segments' },
  users: [{ id: 1, rights: { is_admin: true } }, { id: 2 }],
  customers: [
    { id: 10, name: 'Ann', responsible_user_id: 1, next_price: 5 },
    { id: 11, name: 'Bob', responsible_user_id: 2, next_price: 50 },
  ],
}

test('while buyers are off nothing is answered with silence or passes for absent', async () => {
  const { amo } = await start()
  const { customers } = amo
  const asking = [
    customers.get(1),
    customers.byIds([1]),
    itemsOf(customers.pages()),
    customers.update(1, { name: 'x' }),
    customers.statuses.all(),
    customers.transactions.get(1),
    customers.segments.all(),
    customers.subscribers(1),
    customers.bonusPoints(1, { earn: 1 }),
  ]
  const refused = await Promise.all(asking.map(refusalOf))
  expect(refused.map(({ kind }) => kind)).toEqual(refused.map(() => 'switched_off'))
})

test('a buyer gets the status asked for, its contacts, company and tags', async () => {
  const { amo } = await start({ contacts: [{ id: 5 }], companies: [{ id: 7 }] })
  await amo.customers.setMode('periodicity')
  const stage = (await amo.customers.statuses.all()).find(({ name }) => name === 'Stage 2')!
  const { id } = await amo.customers.create({
    name: 'Ann',
    next_date: 4_000_000_000,
    status_id: stage.id,
    contacts: [5],
    company: 7,
    tags: ['vip'],
  })
  const buyer = await amo.customers.get(id, { with: ['contacts', 'companies'] })
  expect(buyer?.status_id).toBe(stage.id)
  expect(buyer?._embedded.contacts).toEqual([{ id: 5, is_main: true }])
  expect(buyer?._embedded.companies).toEqual([{ id: 7 }])
  expect(buyer?._embedded.tags).toMatchObject([{ name: 'vip' }])

  /* This mode needs the date of the next purchase. */
  expect((await refusalOf(amo.customers.create({ name: 'Bob' }))).faults).toMatchObject([{ path: 'next_date' }])
})

test('what amo ignores as a filter is sorted out by the library', async () => {
  const { amo } = await start(SEGMENTS)
  const ids = async (options: Parameters<typeof amo.customers.pages>[0]) =>
    (await itemsOf(amo.customers.pages(options))).map(({ id }) => id)
  expect(await ids({ responsible_user_id: 2 })).toEqual([11])
  expect(await ids({ next_price: { from: 10 } })).toEqual([11])
  expect(await ids({ name: 'ann' })).toEqual([10])
  expect(await ids({ updated: { from: 4_000_000_000 } })).toEqual([])
})

test('the moment of change is asked of amo, which obeys it in some accounts, and sorted out here in any', async () => {
  for (const is_api_filter_enabled of [true, false]) {
    const { amo, server } = await start({
      ...SEGMENTS,
      account: { ...SEGMENTS.account, is_api_filter_enabled },
      customers: [1, 2, 3].map((id) => ({ id, name: `c${id}`, updated_at: 1_700_000_000 + id * 10 })),
    })
    const pages = []
    for await (const { items, count } of amo.customers.pages({ updated: { from: 1_700_000_020 } })) {
      pages.push([items.map(({ id }) => id), count])
    }
    expect(pages).toEqual([[[3, 2], is_api_filter_enabled ? 2 : 3]])
    expect(server.requests.at(-1)?.query).toContainEqual(['filter[updated_at][from]', '1700000019'])
  }
})

test('purchases are recorded, counted and taken away only from their own buyer', async () => {
  const { server, amo } = await start(SEGMENTS)
  const ann = amo.customers.transactions.of(10)
  const { id } = await ann.add({ price: 100, comment: 'first' }, { accrueBonus: true })
  expect(server.requests.at(-1)?.query).toContainEqual(['accrue_bonus', 'true'])
  expect(await amo.customers.get(10)).toMatchObject({ ltv: 100, purchases_count: 1 })

  /* amo takes a purchase away by any buyer's address. */
  expect(await amo.customers.transactions.of(11).remove(id)).toBe(false)
  expect(await itemsOf(ann.pages())).toMatchObject([{ id, price: 100 }])
  expect(await ann.remove(id)).toBe(true)
  expect(await itemsOf(ann.pages())).toEqual([])
  expect(await itemsOf(amo.customers.transactions.pages())).toEqual([])
  expect(await amo.customers.transactions.remove(id)).toBe(false)
})

test('bonus points are given and taken, and not below nothing', async () => {
  const { amo } = await start(SEGMENTS)
  expect(await amo.customers.bonusPoints(10, { earn: 500 })).toBe(500)
  expect(await amo.customers.bonusPoints(10, { redeem: 100 })).toBe(400)
  expect((await refusalOf(amo.customers.bonusPoints(10, { redeem: 1000 }))).kind).toBe('invalid')
  expect(fieldValue((await amo.customers.get(10))!, 'POINTS')).toBe('400')
})

test('statuses of one’s own are made and removed, amo’s own stay', async () => {
  const { amo } = await start({ account: { customers_mode: 'periodicity' } })
  const { statuses } = amo.customers
  const own = (await statuses.all()).find(({ is_default }) => is_default)!
  expect((await refusalOf(statuses.remove(own.id))).kind).toBe('invalid')
  const { id } = await statuses.create({ name: 'Mine', color: '#fffeb2' })
  expect(await statuses.update(id, { color: '#c1e0ff' })).toMatchObject({ name: 'Mine', color: '#c1e0ff' })
  expect(await statuses.remove(id)).toBe(true)
  expect(await statuses.remove(id)).toBe(false)
})

test('segments carry their fields, buyers are put into them, and only in their mode', async () => {
  const { amo } = await start({ ...SEGMENTS, otherFields: { segments: [{ id: 900, name: 'Note', type: 'text' }] } })
  const { segments } = amo.customers
  const made = await segments.create({ name: 'Gold', color: '10599d', fields: { 900: 'kept' } })
  expect(fieldValue(made, 900)).toBe('kept')
  await amo.customers.update(10, { segments: [made.id] })
  expect((await segments.get(made.id))?.customers_count).toBe(1)
  expect(await segments.update(made.id, { name: 'Silver' })).toMatchObject({ name: 'Silver' })
  expect(await segments.remove(made.id)).toBe(true)
  expect(await segments.get(made.id)).toBeNull()
  expect((await amo.customers.get(10))?._embedded.segments).toEqual([])

  await amo.customers.setMode('periodicity')
  expect((await refusalOf(segments.all())).faults).toMatchObject([{ path: 'customers_mode' }])
})

test('a buyer and a status are not sent while buyers are off: amo would take both and tell nothing', async () => {
  const { server, amo } = await start()
  expect((await refusalOf(amo.customers.create({ name: 'Ann' }))).kind).toBe('switched_off')
  expect((await refusalOf(amo.customers.statuses.create({ name: 'Mine', color: '#fffeb2' }))).kind).toBe('switched_off')
  expect(server.world.customers.size + server.world.customerStatuses.size).toBe(0)
})

test('a removal amo answers with a failure and does all the same is told by what is left', async () => {
  const { server, amo } = await start({ contacts: [{ id: 5 }] })
  server.trap('lost_answer', { on: 'POST /ajax/contacts/multiple/delete/' })
  expect(await createPrivate(amo).remove('contacts', [5])).toEqual([])
  expect(await amo.contacts.get(5)).toBeNull()
})
