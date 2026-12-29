import { afterEach, expect, test } from 'bun:test'

import type { AmoFetch } from '../src/index.ts'
import { createPrivate, type MergeReceipt } from '../src/private/index.ts'
import { type AmoServer, startAmo, type StartOptions } from '../src/test/index.ts'
import { clientOf, refusalOf } from './support.ts'

/* A MERGE AND ITS UNDOING: which merge is meant, what the receipt holds, what amo is sent. */

const servers: AmoServer[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

type Bend = (fetch: AmoFetch) => AmoFetch

function client(server: AmoServer, bend?: Bend) {
  const amo = clientOf({ fetch: bend ? bend(server.fetch) : server.fetch })
  return { amo, own: createPrivate(amo.with({ attempts: 1 })) }
}

const phone = (value: string) => [{ field_id: 602, values: [{ value, enum_code: 'WORK' }] }] as never

const SEED: StartOptions = {
  users: [{ id: 1, name: 'Admin', rights: { is_admin: true } }],
  account: { customers_mode: 'segments' },
  pipelines: [
    {
      id: 100,
      is_main: true,
      _embedded: {
        statuses: [
          { id: 102, name: 'First' },
          { id: 103, name: 'Second' },
        ],
      },
    },
  ],
  fields: {
    contacts: [{ id: 602, name: 'Phone', type: 'multitext', code: 'PHONE' }],
    leads: [{ id: 500, name: 'Note', type: 'text' }],
  },
  contacts: [
    { id: 1, name: 'One', custom_fields_values: phone('+375290000001') },
    { id: 2, name: 'Two', custom_fields_values: phone('+375290000002') },
    { id: 3, name: 'Three', custom_fields_values: phone('+375290000003') },
  ],
  companies: [
    { id: 30, name: 'Firm' },
    { id: 31, name: 'Another' },
  ],
  catalogs: [{ id: 700, name: 'Goods', type: 'products' }],
  catalogElements: [{ id: 710, catalog_id: 700, name: 'Pen' }],
  customers: [{ id: 5, name: 'Buyer' }],
  elementLinks: [{ entity_type: 'contacts', entity_id: 2, element_id: 710, catalog_id: 700, quantity: 2 }],
  links: [
    {
      entity_type: 'leads',
      entity_id: 10,
      to_entity_type: 'contacts',
      to_entity_id: 1,
      metadata: { main_contact: true },
    },
    { entity_type: 'leads', entity_id: 10, to_entity_type: 'companies', to_entity_id: 30 },
    { entity_type: 'leads', entity_id: 11, to_entity_type: 'companies', to_entity_id: 31 },
  ],
  leads: [
    {
      id: 10,
      name: 'A',
      pipeline_id: 100,
      status_id: 102,
      price: 100,
      custom_fields_values: [{ field_id: 500, values: [{ value: 'A &amp; B' }] }] as never,
      _embedded: { tags: [{ id: 71, name: 'a' }] },
    },
    { id: 11, name: 'B', pipeline_id: 100, status_id: 103, price: 200, _embedded: { tags: [{ id: 72, name: 'b' }] } },
    { id: 12, name: 'Untagged', pipeline_id: 100, status_id: 102 },
    { id: 13, name: 'Tagged', pipeline_id: 100, status_id: 102, _embedded: { tags: [{ id: 73, name: 'c' }] } },
  ],
}

async function start(bend?: Bend) {
  const server = await startAmo(SEED)
  servers.push(server)
  return { server, ...client(server, bend) }
}

const phones = (server: AmoServer) =>
  server.world.contacts
    .get(1)!
    .custom_fields_values!.flatMap((field) => field.values.map((value) => String(value.value)))
    .toSorted()

test('an id that is no card’s number is refused before anything is asked', async () => {
  const { server, own } = await start()
  expect((await refusalOf(own.duplicates.merge('contacts', [1, 0]))).kind).toBe('invalid')
  expect(server.requests).toEqual([])
})

test('two merges into one card go one at a time: neither loses what the other has brought', async () => {
  const urls: string[] = []
  const { server, own } = await start((fetch) => (url, init) => {
    urls.push(decodeURIComponent(url))
    return fetch(url, init)
  })
  await Promise.all([own.duplicates.merge('contacts', [1, 2]), own.duplicates.merge('contacts', [1, 3])])
  expect(phones(server)).toEqual(['+375290000001', '+375290000002', '+375290000003'])
  /* The second reads its cards only after the first has merged them. */
  const read = urls.findIndex((url) => url.includes('filter[id][]=3'))
  expect(read).toBeGreaterThan(urls.findIndex((url) => url.endsWith('/save')))
})

test('the merges of a card are told the latest first, and a receipt without a mark undoes its own', async () => {
  const { server, own } = await start()
  let first: MergeReceipt | undefined
  await own.duplicates.merge('contacts', [1, 2], {
    onReceipt: (receipt) => {
      first = receipt
    },
  })
  await own.duplicates.merge('contacts', [1, 3])
  expect((await own.duplicates.history('contacts', 1)).map((merge) => merge.merged)).toEqual([[3], [2]])
  await own.duplicates.undo(first!)
  expect([2, 3].map((id) => server.world.contacts.get(id)!.is_deleted)).toEqual([false, true])
  const never = { what: 'contacts' as const, id: 1, merged: [999], before: [], earlier: [] }
  expect((await refusalOf(own.duplicates.undo(never))).kind).toBe('not_found')
})

test('a mark that stood in the feed before is not taken for this merge’s', async () => {
  const { server, own } = await start()
  await own.duplicates.undo(await own.duplicates.merge('contacts', [1, 2]))
  let isSaved = false
  let known: unknown
  /* A feed that has not heard of the new merge yet. */
  const late = client(server, (fetch) => async (url, init) => {
    isSaved ||= url.endsWith('/save')
    if (!url.includes('events_timeline')) return fetch(url, init)
    if (!isSaved) known = await (await fetch(url, init)).json()
    return Response.json(known)
  })
  expect((await late.own.duplicates.merge('contacts', [1, 2])).hash).toBeUndefined()
})

test('a feed that cannot be read to its end, or an entry of another shape, is not «no merges»', async () => {
  const { server, own } = await start()
  await own.duplicates.merge('contacts', [1, 2])
  const endless = client(server, (fetch) => async (url, init) => {
    const body = (await (await fetch(url, init)).json()) as object
    return Response.json({ ...body, _links: { prev: { href: '/older?page=1' } } })
  })
  expect(await refusalOf(endless.own.duplicates.history('contacts', 1))).toMatchObject({ kind: 'unavailable' })
  const renamed = client(server, (fetch) => async (url, init) => {
    const text = await (await fetch(url, init)).text()
    return Response.json(JSON.parse(text.replaceAll('unmerge_hash', 'mark')))
  })
  expect(await refusalOf(renamed.own.duplicates.history('contacts', 1))).toMatchObject({ kind: 'unavailable' })
})

interface JobsAnswer {
  response: { multiactions: { status: { data?: { job_id: number; status: number; processed_count: number }[] } } }
}

/** What the server says of a job, changed by `change`; a job it does not know is made up by it. */
const told =
  (change: (job: { job_id: number; status: number; processed_count: number }) => object): Bend =>
  (fetch) =>
  async (url, init) => {
    const response = await fetch(url, init)
    if (!url.includes('multiactions/status')) return response
    const body = (await response.json()) as JobsAnswer
    const asked = Number(new URL(url).searchParams.get('request[multiactions][status][0][job_id]'))
    const [job = { job_id: asked, status: 3, processed_count: 0 }] = body.response.multiactions.status.data ?? []
    return Response.json({ response: { multiactions: { status: { data: [{ total: 0, ...job, ...change(job) }] } } } })
  }

test('a job that failed is «nothing done» only while the cards are there; the wait is as long as asked', async () => {
  /* Failed, the server says, once it has done its work: the cards that were to go are gone. */
  const gone = await start(told((job) => (job.status === 3 ? { status: 4, processed_count: 0 } : {})))
  expect((await refusalOf(gone.own.duplicates.merge('contacts', [1, 2]))).kind).toBe('unknown_outcome')
  const queued = await start(told(() => ({ status: 1 })))
  const waiting = queued.own.duplicates.merge('contacts', [1, 2], { timeoutMs: 1 })
  expect((await refusalOf(waiting)).kind).toBe('unknown_outcome')
  const merged = await start()
  const { hash } = await merged.own.duplicates.merge('contacts', [1, 2])
  const stuck = client(
    merged.server,
    told(() => ({ status: 1 })),
  )
  const undoing = stuck.own.duplicates.undo({ hash: hash! }, { timeoutMs: 1 })
  expect((await refusalOf(undoing)).kind).toBe('unknown_outcome')
  /* A save that starts nothing: the cards are all there. */
  const accepted = { response: { multiactions: { set: { errors: [], data: [{ job_id: 5 }] } } } }
  const failing = told(() => ({ status: 4, processed_count: 0 }))
  const idle = await start(
    (fetch) => (url, init) =>
      url.endsWith('/save') ? Promise.resolve(Response.json(accepted)) : failing(fetch)(url, init),
  )
  expect((await refusalOf(idle.own.duplicates.merge('contacts', [1, 2]))).kind).toBe('invalid')
})

test('the receipt holds buyers, products and the main contact; amo is sent what is preferred, texts as they are', async () => {
  const { server, own } = await start()
  server.world.customerLinks.push({ customer_id: 5, to_entity_type: 'contacts', to_entity_id: 2, metadata: null })
  const contacts = await own.duplicates.merge('contacts', [1, 2])
  expect(contacts.before[1]).toMatchObject({ customers: [5], elements: [{ id: 710, quantity: 2 }] })
  expect(contacts.before[1]!.elements[0]!.price_id).toBeNumber()
  const deals = await own.duplicates.merge('leads', [10, 11], {
    prefer: { company: 11, price: 11, status: 11, tags: 11 },
  })
  expect(deals.before[0]).toMatchObject({ main_contact: 1 })
  const sent = server.requests.findLast((request) => request.path.endsWith('/save'))!
  expect(sent.body).toMatchObject({
    result_element: {
      COMPANY_UID: '31',
      /* As amo's own account of the cards writes it. */
      PRICE: '200 ₽',
      STATUS: '103',
      PIPELINE_ID: '100',
      TAGS: ['72'],
      cfv: { 500: 'A &amp; B' },
    },
  })
  /* The tags of a named card that has none are none. */
  const bare = await start()
  await bare.own.duplicates.merge('leads', [13, 12], { prefer: { tags: 12 } })
  expect(bare.server.world.leads.get(13)!._embedded.tags).toEqual([])
  expect(bare.server.requests.find((request) => request.path.endsWith('/save'))!.body).not.toHaveProperty(
    'result_element.TAGS',
  )
})
