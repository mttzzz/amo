import { afterEach, expect, test } from 'bun:test'

import type { AmoOptions } from '../src/index.ts'
import { createPrivate } from '../src/private/index.ts'
import { type AmoServer, startAmo, type StartOptions } from '../src/test/index.ts'
import { clientOf, refusalOf } from './support.ts'

/* WHAT AMO'S OWN PAGE USES: the client's private section against the server, which misleads as amo does. */

const servers: AmoServer[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

async function start(seed: StartOptions = {}, options: Partial<AmoOptions> = {}) {
  const server = await startAmo(seed)
  servers.push(server)
  const amo = clientOf({ fetch: server.fetch, ...options })
  return { server, amo, own: createPrivate(amo) }
}

/** A key that may delete only its own deals, and no tasks. */
const HELD: StartOptions = {
  users: [
    { id: 1, name: 'Admin', rights: { is_admin: true, leads: { delete: 'M' }, tasks: { delete: 'D' } } },
    { id: 2, name: 'Other' },
  ],
  leads: [{ id: 10 }, { id: 11, responsible_user_id: 2 }],
  tasks: [{ id: 40, entity_id: 10, text: 'Call' }],
}

test('remove sends deals to the bin and tells the ones amo has kept; a repeat is no fault', async () => {
  const { server, own } = await start(HELD)
  expect(await own.remove('leads', [10, 11, 999])).toEqual([11])
  expect(server.world.leads.get(10)?.is_deleted).toBeTrue()
  expect(server.world.leads.get(11)?.is_deleted).toBeFalse()
  expect(await own.remove('leads', [10, 999])).toEqual([])
  expect(await own.restore('leads', [10, 11])).toBe(1)
  expect(server.world.leads.get(10)?.is_deleted).toBeFalse()
  expect(await own.remove('tasks', [40])).toEqual([40])
  expect(server.world.tasks.has(40)).toBeTrue()
})

test('the id of a company given as a contact deletes nothing, and the reverse', async () => {
  const { server, own } = await start({ contacts: [{ id: 20, name: 'Person' }], companies: [{ id: 30, name: 'Firm' }] })
  expect(await own.remove('contacts', [30])).toEqual([])
  expect(await own.remove('companies', [20])).toEqual([])
  expect(server.world.companies.get(30)?.is_deleted).toBeFalse()
  expect(server.world.contacts.get(20)?.is_deleted).toBeFalse()
  expect(await own.remove('companies', [30])).toEqual([])
  expect(await own.restore('companies', [30])).toBe(1)
  expect(server.world.companies.get(30)?.is_deleted).toBeFalse()
})

test('buyers are deleted for good, and those gone before are no fault', async () => {
  const { server, own } = await start({
    account: { customers_mode: 'segments' },
    customers: [{ id: 5, name: 'Buyer' }],
  })
  expect(await own.remove('customers', [5, 999])).toEqual([])
  expect(server.world.customers.has(5)).toBeFalse()
  expect(await own.remove('customers', [5])).toEqual([])
})

test('tasks and notes go for good; a service message is amo’s own and stays', async () => {
  const { server, own } = await start({
    leads: [{ id: 10 }],
    tasks: [{ id: 40, entity_id: 10, text: 'Call' }],
    notes: [
      { id: 50, entity_id: 10, params: { text: 'a' } },
      { id: 51, entity_id: 10, note_type: 'service_message', params: { service: 's', text: 't' } },
    ],
  })
  expect(await own.remove('tasks', [40, 999])).toEqual([])
  expect(await own.remove('notes', [50, 51, 999])).toEqual([51])
  expect([...server.world.tasks.keys()]).toEqual([])
  expect([...server.world.notes.keys()]).toEqual([51])
})

test('lists, their elements and tags leave the whole account', async () => {
  const { server, own } = await start({
    catalogs: [{ id: 60, name: 'Goods' }],
    catalogElements: [
      { id: 61, catalog_id: 60 },
      { id: 62, catalog_id: 60 },
    ],
    leads: [
      {
        id: 10,
        _embedded: {
          tags: [
            { id: 70, name: 'a' },
            { id: 71, name: 'b' },
          ],
        },
      },
    ],
  })
  expect(await own.remove('catalog_elements', [61, 999])).toEqual([])
  expect([...server.world.catalogElements.keys()]).toEqual([62])
  expect(await own.remove('catalogs', [60, 999])).toEqual([])
  expect([server.world.catalogs.size, server.world.catalogElements.size]).toEqual([0, 0])
  expect(await own.remove('tags', [70])).toEqual([])
  expect(server.world.leads.get(10)?._embedded.tags).toEqual([{ id: 71, name: 'b' }])
  expect(await own.remove('tags', [70])).toEqual([])
})

test('the search of the header finds a phone with another prefix, and the deals of whom it finds', async () => {
  const { own } = await start({
    contacts: [
      { id: 20, name: 'Person', custom_fields_values: [{ field_code: 'PHONE', values: [{ value: '+375290000077' }] }] },
    ],
    companies: [{ id: 30, name: 'Firm' }],
    leads: [{ id: 10, name: 'Deal', _embedded: { contacts: [{ id: 20 }], companies: [{ id: 30 }] } }],
  })
  const found = await own.search('80290000077')
  expect(found.contacts).toEqual({ total: 1, items: [{ id: 20, name: 'Person' }] })
  expect(found.leads.items).toMatchObject([{ id: 10, contact_name: 'Person', company_name: 'Firm' }])
  expect(found.companies).toEqual({ total: 0, items: [] })
  const nothing = await own.search('nobody')
  expect([nothing.leads.total, nothing.contacts.total, nothing.companies.total]).toEqual([0, 0, 0])
})

test('sums count the deals of each stage asked for; a stage of no such pipeline is a fault', async () => {
  const { own } = await start({
    leads: [
      { id: 10, status_id: 102, price: 100 },
      { id: 11, status_id: 102, price: 200 },
      { id: 12, status_id: 103, price: 5 },
    ],
  })
  expect(await own.sums(100, [102, 103, 142])).toEqual(
    new Map([
      [102, { count: 2, total_price: 300 }],
      [103, { count: 1, total_price: 5 }],
      [142, { count: 0, total_price: 0 }],
    ]),
  )
  const refusal = await refusalOf(own.sums(100, [102, 999]))
  expect([refusal.kind, refusal.faults]).toEqual(['not_found', [{ path: '999', code: 'unknown_stage' }]])
})

test('limits are those of the plan, with what is used up counted', async () => {
  const { server, own } = await start({
    limits: { leads: 1 },
    contacts: [{ id: 20 }],
    companies: [{ id: 30 }],
    leads: [{ id: 10 }, { id: 11 }, { id: 12, status_id: 142 }, { id: 13, status_id: 101 }],
  })
  const fields = Object.values(server.world.fields).flat().length
  expect(await own.limits()).toEqual({
    leads: { current: 2, limit: 1 },
    contacts: { current: 2, limit: 100 },
    users: { current: 1, limit: 20 },
    custom_fields: { current: fields, limit: 200 },
    pipelines: { current: 1, limit: 50 },
  })
})

test('the people in one answer are those who are not switched off', async () => {
  const { own } = await start({
    users: [
      { id: 1, name: 'Admin', rights: { is_admin: true } },
      { id: 2, name: 'Gone', rights: { is_active: false } },
      { id: 3, name: 'Free', phone_number: '375290000003', rights: { is_free: true } },
    ],
  })
  const people = await own.people()
  expect(people.map((person) => person.name)).toEqual(['Admin', 'Free'])
  expect(people[1]).toMatchObject({ phone_number: '375290000003', rights: { is_free: true, is_admin: false } })
  expect(people[1]).toMatchObject({ group_name: 'Sales', avatar: null })
})

test('the account at once says what the official dictionaries say', async () => {
  const { amo, own } = await start({
    account: { datetime_settings: { timezone: 'Europe/Moscow' } },
    fields: {
      leads: [
        { id: 501, type: 'select', name: 'Source', enums: [{ id: 1, value: 'Site' }] },
        { id: 502, type: 'date_time', name: 'Visit', is_api_only: true },
      ],
    },
  })
  const account = await own.account()
  expect(account).toMatchObject({ timezone: 'Europe/Moscow', current_user: 1, task_types: [{ id: 1 }, { id: 2 }] })
  const told = (fields: readonly { id: number; type: string; name: string }[]) =>
    fields.map(({ id, type, name }) => ({ id, type, name }))
  for (const entity of ['leads', 'contacts', 'companies'] as const)
    expect(told(account.custom_fields[entity])).toEqual(told(await amo.directory.fields(entity)))
  const own501 = account.custom_fields.leads.find((field) => field.id === 501)
  expect(own501?.enums).toEqual([{ id: 1, value: 'Site' }])
  expect(account.custom_fields.leads.find((field) => field.id === 502)?.is_api_only).toBeTrue()
  expect(account.pipelines).toEqual([...(await amo.directory.pipelines())])
  // The old API calls the first department 0 where the official one says `null`, and knows no roles.
  const who = (await amo.directory.people()).map(({ id, name, email }) => ({ id, name, email }))
  expect(account.users).toMatchObject(who)
})

test('a source is renamed; of one that is not there the write is not known to have happened', async () => {
  const { server, own } = await start({ sources: [{ id: 80, name: 'Old' }] })
  await own.renameSource(80, 'New')
  expect(server.world.sources.get(80)?.name).toBe('New')
  // amo answers with a page of 404, which the client takes for no words of a refusal.
  const refusal = await refusalOf(own.renameSource(81, 'New'))
  expect([refusal.kind, refusal.status]).toEqual(['unknown_outcome', 404])
})

test('a page that has changed its shape is a loud failure, never an empty answer', async () => {
  const server = await startAmo({ leads: [{ id: 10 }] })
  servers.push(server)
  const amo = clientOf({
    fetch: async (url, init) => {
      const answer = await server.fetch(url, init)
      return new Response(JSON.stringify({ data: await answer.json() }), { status: answer.status })
    },
  })
  const own = createPrivate(amo.with({ attempts: 1 }))
  const reads = [own.limits(), own.people(), own.account(), own.search('Deal'), own.sums(100, [102])]
  for (const refusal of await Promise.all(reads.map(refusalOf))) expect(refusal.kind).toBe('unavailable')
  /* The bin is read first: nothing is written. */
  expect((await refusalOf(own.restore('leads', [10]))).kind).toBe('unavailable')
})

test('with writes off the sums are read and nothing is removed', async () => {
  const { server, own } = await start({ leads: [{ id: 10 }] }, { writes: 'off' })
  expect((await own.sums(100, [102])).get(102)?.count).toBe(1)
  expect((await refusalOf(own.remove('leads', [10]))).kind).toBe('writes_off')
  expect(server.world.leads.get(10)?.is_deleted).toBeFalse()
})
