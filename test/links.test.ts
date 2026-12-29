import { afterEach, expect, test } from 'bun:test'

import { type AmoServer, type Seed, startAmo } from '../src/test/index.ts'
import { clientOf, refusalOf } from './support.ts'

/* TIES BETWEEN CARDS AND WITH ELEMENTS OF LISTS. */

const servers: AmoServer[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

async function start(seed: Seed = {}) {
  const server = await startAmo(seed)
  servers.push(server)
  return { server, amo: clientOf({ fetch: server.fetch }) }
}

const SEED: Seed = {
  leads: [{ id: 11 }, { id: 12 }],
  contacts: [{ id: 5 }, { id: 6 }],
  companies: [{ id: 7 }, { id: 8 }],
  catalogs: [{ id: 30 }],
  catalogElements: [
    { id: 31, catalog_id: 30 },
    { id: 32, catalog_id: 30 },
  ],
}

test('elements are tied with a quantity that a repeat changes, and a fraction is kept', async () => {
  const { amo } = await start(SEED)
  await amo.leads.link(11, { catalog_elements: [{ id: 31, catalog_id: 30, quantity: 2 }] })
  await amo.leads.link(11, { catalog_elements: [{ id: 31, catalog_id: 30, quantity: 2.5 }] })
  expect(await amo.leads.links(11)).toEqual([
    { to_entity_id: 31, to_entity_type: 'catalog_elements', metadata: { quantity: 2.5, catalog_id: 30 } },
  ])
  expect(
    (await refusalOf(amo.leads.link(11, { catalog_elements: [{ id: 31, catalog_id: 30, quantity: 0 }] }))).kind,
  ).toBe('invalid')
})

test('of several ties amo makes what it can and refuses the whole: the outcome is not known', async () => {
  const { amo } = await start(SEED)
  /* Alone, nothing can have been written. */
  expect((await refusalOf(amo.leads.link(11, { contacts: [999] }))).kind).toBe('invalid')
  const half = await refusalOf(amo.leads.link(11, { contacts: [999, 5] }))
  expect(half.kind).toBe('unknown_outcome')
  expect(await amo.leads.links(11)).toHaveLength(1)

  const many = await refusalOf(
    amo.leads.linkMany([
      { id: 999, contacts: [6] },
      { id: 12, contacts: [6] },
    ]),
  )
  expect(many.kind).toBe('unknown_outcome')
  expect(await amo.leads.links(12)).toHaveLength(1)
})

test('a refusal of a link names nobody: who is not there is asked for, and named where he was given', async () => {
  const { server, amo } = await start(SEED)
  const told = async (work: Promise<unknown>) => {
    const { kind, faults } = await refusalOf(work)
    return [kind, ...faults.map(({ path, code }) => `${path} ${code}`)]
  }
  expect(await told(amo.leads.link(11, { contacts: [999] }))).toEqual(['invalid', 'contacts.0 not_found'])
  expect(await told(amo.leads.link(11, { contacts: [5, 999], companies: [998] }))).toEqual([
    'unknown_outcome',
    'contacts.1 not_found',
    'companies.0 not_found',
  ])
  /* Nothing can have been tied when each of the ties lacks its card. */
  expect(await told(amo.leads.link(11, { contacts: [999], companies: [998] }))).toEqual([
    'invalid',
    'contacts.0 not_found',
    'companies.0 not_found',
  ])
  /* An element that its list has not, and one of a list that is not there. */
  const elements = [
    { id: 31, catalog_id: 30 },
    { id: 33, catalog_id: 30 },
    { id: 32, catalog_id: 77 },
  ]
  expect(await told(amo.leads.link(11, { catalog_elements: elements }))).toEqual([
    'unknown_outcome',
    'catalog_elements.1 not_found',
    'catalog_elements.2 not_found',
  ])
  /* The card itself, once however many ties name it. */
  expect(await told(amo.leads.link(99, { contacts: [5, 6] }))).toEqual(['invalid', 'id not_found'])
  const many = amo.leads.linkMany([
    { id: 99, contacts: [5] },
    { id: 12, contacts: [6, 999] },
  ])
  expect(await told(many)).toEqual(['unknown_outcome', '0.id not_found', '1.contacts.1 not_found'])
  /* A question about a refused write that fails does not take the place of its outcome. */
  server.trap('html', { on: 'GET /api/v4/contacts' })
  expect(await told(amo.with({ attempts: 1 }).leads.link(11, { contacts: [5, 999] }))).toEqual(['unknown_outcome'])
})

test('the main contact is the one said to be, and a deal has one company', async () => {
  const { amo } = await start(SEED)
  await amo.leads.link(11, { contacts: [5, 6], companies: [7] })
  await amo.leads.link(11, { contacts: [{ id: 6, is_main: true }], companies: [8] })
  const links = await amo.leads.links(11)
  expect(links.map(({ to_entity_id, metadata }) => [to_entity_id, metadata?.main_contact])).toEqual([
    [5, false],
    [6, true],
    [8, undefined],
  ])
})

test('filters amo does not take are kept by the library: a type alone, an element without its list', async () => {
  const { server, amo } = await start(SEED)
  await amo.leads.link(11, { contacts: [5], catalog_elements: [{ id: 31, catalog_id: 30 }] })
  expect(await amo.leads.links(11, { to_entity_type: 'contacts' })).toMatchObject([{ to_entity_id: 5 }])
  const element = await amo.leads.links(11, { to_entity_type: 'catalog_elements', to_entity_id: 31 })
  expect(element).toMatchObject([{ to_entity_id: 31 }])
  expect(
    await amo.leads.links(11, { to_catalog_id: 30, to_entity_type: 'catalog_elements', to_entity_id: 32 }),
  ).toEqual([])
  expect(server.requests.at(-1)?.ignored).toEqual([])
})

test('links of many cards: who does not exist is not there, and empties nothing', async () => {
  const leads = Array.from({ length: 60 }, (_, index) => ({ id: 100 + index }))
  const { server, amo } = await start({ ...SEED, leads })
  await amo.leads.linkMany([
    { id: 100, contacts: [5] },
    { id: 159, contacts: [6] },
  ])
  const found = await amo.leads.linksOf([...leads.map(({ id }) => id), 999])
  expect(found.size).toBe(60)
  expect(found.get(100)?.map((link) => link.to_entity_id)).toEqual([5])
  expect(found.get(159)?.map((link) => link.to_entity_id)).toEqual([6])
  expect(found.get(101)).toEqual([])
  expect(found.has(999)).toBe(false)
  /* Nothing tied at all is an empty list for each, not a missing card. */
  expect([...(await amo.leads.linksOf([101, 102])).values()]).toEqual([[], []])
  expect(server.requests.every(({ ignored }) => ignored.length === 0)).toBe(true)
})

test('untying: what was not tied is no fault, an element goes by its list', async () => {
  const { amo } = await start(SEED)
  await amo.leads.link(11, { contacts: [5], catalog_elements: [{ id: 31, catalog_id: 30 }] })
  await amo.leads.unlink(11, { catalog_elements: [{ id: 31, catalog_id: 30 }], contacts: [5, 6] })
  expect(await amo.leads.links(11)).toEqual([])
  await amo.leads.unlinkMany([{ id: 999, contacts: [5] }])
})

test('who follows a deal', async () => {
  const { amo } = await start({ ...SEED, subscriptions: { 11: [{ subscriber_id: 1, type: 'user' }] } })
  expect(await amo.leads.subscribers(11)).toEqual([{ subscriber_id: 1, type: 'user' }])
  expect(await amo.leads.subscribers(12)).toEqual([])
  expect(await amo.leads.subscribers(999)).toBeNull()
})

const faultsOf = async (asking: Promise<unknown>) =>
  (await refusalOf(asking)).faults.map(({ path, code }) => `${path} ${code}`)

test('a card that goes while its links are read empties nothing of the others', async () => {
  const server = await startAmo({ ...SEED, leads: [{ id: 11, _embedded: { contacts: [{ id: 5 }] } }, { id: 12 }] })
  servers.push(server)
  let reads = 0
  const amo = clientOf({
    fetch: (url, init) => {
      /* 12 is there when its existence is asked, and gone by the second reading of the links. */
      if (url.includes('/leads/links') && ++reads === 2) server.world.leads.get(12)!.is_deleted = true
      return server.fetch(url, init)
    },
  })
  const found = await amo.leads.linksOf([11, 12, 999])
  expect([...found].map(([id, links]) => [id, links.length])).toEqual([[11, 1]])
})

test('an untying taken in and not done is not reported as done', async () => {
  const { server, amo } = await start({ ...SEED, leads: [{ id: 11, _embedded: { contacts: [{ id: 5 }] } }] })
  server.trap('accepted_202', { on: 'POST /api/v4/{entity}/{id}/unlink' })
  expect((await refusalOf(amo.leads.unlink(11, { contacts: [5] }))).kind).toBe('unknown_outcome')
})

test('a refused batch of ties names the card by its place in what was given', async () => {
  const { amo } = await start(SEED)
  const element = (price_id: number) => ({ catalog_elements: [{ id: 31, catalog_id: 30, price_id }] })
  /* amo counts ties, three of them here before the bad one. */
  const bad = await refusalOf(
    amo.leads.linkMany([
      { id: 11, contacts: [5, 6] },
      { id: 12, ...element(999) },
    ]),
  )
  expect([bad.kind, bad.faults.map(({ path }) => path)]).toEqual(['invalid', ['1.metadata.price_id']])
  expect(
    await faultsOf(
      amo.leads.linkMany([
        { id: 11, contacts: [5] },
        { id: 0, contacts: [0] },
      ]),
    ),
  ).toEqual(['1.id wrong_kind', '1.contacts.0 too_small'])
  expect(await faultsOf(amo.leads.unlinkMany([{ id: 11 }, { id: 0 }]))).toEqual(['1.id wrong_kind'])
})

test('250 ties a request, and no id of nought anywhere', async () => {
  const { server, amo } = await start(SEED)
  const many = Array.from({ length: 251 }, (_, index) => index + 1)
  expect(await faultsOf(amo.leads.link(11, { contacts: many }))).toEqual([' too_many'])
  for (const asked of [amo.leads.unlink(0, { contacts: [5] }), amo.leads.links(0), amo.leads.linksOf([11, 0])])
    expect((await refusalOf(asked)).kind).toBe('invalid')
  expect(server.requests).toEqual([])
})

test('links of many cards are narrowed as those of one', async () => {
  const { amo } = await start(SEED)
  await amo.leads.link(11, { contacts: [5], companies: [7] })
  const found = await amo.leads.linksOf([11], { to_entity_type: 'companies' })
  expect(found.get(11)?.map(({ to_entity_id }) => to_entity_id)).toEqual([7])
})
