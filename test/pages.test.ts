import { afterEach, expect, test } from 'bun:test'

import { createFiles } from '../src/files/index.ts'
import { type Budget, createAmo, type Page } from '../src/index.ts'
import { createPrivate } from '../src/private/index.ts'
import { type AmoServer, startAmo, type StartOptions } from '../src/test/index.ts'
import { clientOf, json, ORIGIN, refusalOf } from './support.ts'

/* WHAT A PAGE SAYS OF THE NEXT ONE, and whom a budget is told the request goes to. */

const servers: AmoServer[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

async function start(seed: StartOptions) {
  const server = await startAmo(seed)
  servers.push(server)
  return { server, amo: clientOf({ fetch: server.fetch }) }
}

const T = 1_800_000_000
const ids = (count: number, from = 1) => Array.from({ length: count }, (_, index) => from + index)
/** How many came on each page, and what the page said of the next one. */
async function told(pages: AsyncIterable<Page<unknown>>): Promise<[number, boolean][]> {
  const found: [number, boolean][] = []
  for await (const { items, hasNext } of pages) found.push([items.length, hasNext])
  return found
}

test('a page says whether there is another; whoever stops at the first has asked once', async () => {
  const { server, amo } = await start({ leads: ids(300).map((id) => ({ id })) })
  expect(await told(amo.leads.pages())).toEqual([
    [250, true],
    [50, false],
  ])
  server.requests.length = 0
  for await (const { hasNext } of amo.leads.pages({ limit: 10, updated: { from: 1 } })) {
    expect(hasNext).toBe(true)
    break
  }
  expect(server.requests).toHaveLength(1)
})

test('a page a little short and without `next` is not called the last, one at most half full is', async () => {
  const sized = (size: number) =>
    clientOf({
      fetch: async (url) =>
        new URL(url).searchParams.get('page') === '1'
          ? json({ _embedded: { tags: ids(size).map((id) => ({ id, name: `t${id}` })) } })
          : new Response(null, { status: 204 }),
    })
  expect(await told(sized(249).tags('leads').pages())).toEqual([[249, true]])
  expect(await told(sized(126).tags('leads').pages())).toEqual([[126, true]])
  expect(await told(sized(125).tags('leads').pages())).toEqual([[125, false]])
})

test('of many ids, and of a list the library itself puts in order, only the very last page is the last', async () => {
  const { amo } = await start({
    account: { is_api_filter_enabled: false },
    fields: { leads: [{ id: 501, type: 'text', name: 'Note' }] },
    leads: ids(300).map((id) => ({
      id,
      updated_at: T - id,
      custom_fields_values: [{ field_id: 501, values: [{ value: 'same' }] }],
    })),
    contacts: ids(3).map((id) => ({ id, name: 'Same name', updated_at: T - id })),
    talks: ids(30).map((talk_id) => ({ talk_id, contact_id: 1 })),
    notes: ids(300).map((id) => ({ id, entity_id: 1, params: { text: 'x' } })),
  })
  const both: [number, boolean][] = [
    [250, true],
    [50, false],
  ]
  /* Each portion is a whole list to amo, which says «no more» of the first one too. */
  expect(await told(amo.notes('leads').pages({ id: ids(300) }))).toEqual(both)
  const talks = await told(amo.talks.pages({ talk_id: ids(30) }))
  expect(talks.map(([, hasNext]) => hasNext)).toEqual([...talks.slice(1).map(() => true), false])
  expect(talks.length).toBeGreaterThan(1)
  /* Without the paid filter the cards are found by amo's page and read by their ids. */
  expect(await told(amo.leads.pages({ fields: { 501: 'same' } }))).toEqual(both)
  expect(await told(amo.leads.pages({ fields: { 501: 'same' }, order: 'updated_at' }))).toEqual(both)
  const named = { query: 'Same name', order: 'updated_at', limit: 2 } as const
  expect(await told(amo.contacts.pages(named))).toEqual([
    [2, true],
    [1, false],
  ])
})

test('buyers, files of a card, the old lists, a chat and a calendar say it too', async () => {
  const chat = '00000000-0000-4000-8000-00000000c001'
  const { amo } = await start({
    account: { customers_mode: 'segments' },
    leads: ids(600).map((id) => ({ id })),
    customers: ids(3).map((id) => ({ id, name: 'Ann' })),
    drive: { files: ids(300).map((id) => ({ name: `${id}.txt`, cards: [{ entity: 'leads' as const, id: 1 }] })) },
    channel: { id: 'channel', secret: 'secret' },
    contacts: [{ id: 20 }],
    talks: [{ talk_id: 5, chat_id: chat, contact_id: 20 }],
    talkMessages: [{ talk_id: 5, text: 'hello', created_at: T }],
  })
  expect(await told(amo.customers.pages({ limit: 2 }))).toEqual([
    [2, true],
    [1, false],
  ])
  const files = await told(createFiles(amo).of('leads', 1).pages())
  expect(files.map(([, hasNext]) => hasNext)).toEqual([...files.slice(1).map(() => true), false])
  const own = createPrivate(amo)
  const old = await told(own.old.pages('leads'))
  expect(old.map(([, hasNext]) => hasNext)).toEqual([true, false])
  /* The host of the chats never says that there is no more: only the next page does. */
  expect(await told(own.chats.messages(chat))).toEqual([[1, true]])
  const days = []
  for await (const { day, hasNext } of own.tasks.calendar({ from: '2027-01-01', to: '2027-01-03' }))
    days.push([day, hasNext])
  expect(days).toEqual([
    ['2027-01-01', true],
    ['2027-01-02', true],
    ['2027-01-03', false],
  ])
})

test('bad elements alone on a page are told and hold nobody up, ten of them are a changed amo', async () => {
  const bad = (count: number) =>
    clientOf({ fetch: async () => json({ _embedded: { tasks: ids(count).map((id) => ({ id, text: 5 })) } }) })
  const pages = await Array.fromAsync(bad(9).tasks.pages({ id: ids(9) }))
  expect(pages).toMatchObject([{ items: [], hasNext: false }])
  expect(pages[0]?.rejected).toHaveLength(9)
  /* Of a list by time too: an exchange that asks for the last minutes would stand still until somebody writes more. */
  expect(await Array.fromAsync(bad(1).tasks.pages({ updated: { from: T } }))).toMatchObject([{ rejected: [{ id: 1 }] }])
  expect(
    (
      await refusalOf(
        bad(10)
          .tasks.pages({ id: ids(10) })
          .next(),
      )
    ).faults[0]?.code,
  ).toBe('unreadable')
  /* Where a caller gets no `rejected`, one of them is a failure as before. */
  expect((await refusalOf(bad(1).leads.byIds([1]))).kind).toBe('unavailable')

  const { server, amo } = await start({
    events: [{ type: 'lead_added', entity_type: 'lead', entity_id: 1 }],
    leads: [{ id: 1 }],
    drive: { files: [{ name: 'a.txt' }] },
  })
  server.trap('bad_element')
  const [events] = await Array.fromAsync(amo.events.pages())
  expect([events?.items, events?.rejected.length]).toEqual([[], 1])
  /* A file nobody can read does not prove that Drive has filtered, and the count would be that of all. */
  const spoilt = createFiles(
    clientOf({
      fetch: async (url, init) =>
        new URL(url).pathname === '/v1.0/files'
          ? json({ _embedded: { files: [{ uuid: 5 }] } })
          : server.fetch(url, init),
    }),
  )
  expect((await refusalOf(spoilt.count({ name: 'a.txt' }))).faults[0]?.code).toBe('filter_ignored')
})

test('a budget is told the host of every request and of every 429', async () => {
  const turns: string[] = []
  const limited: string[] = []
  const budget: Budget = {
    turn: async (_priority, _signal, host = 'nobody') => {
      turns.push(host)
      return 0
    },
    limited: (host = 'nobody') => void limited.push(host),
  }
  const account = { drive_url: 'https://drive-b.amocrm.ru', _embedded: { datetime_settings: { timezone: 'UTC' } } }
  const amo = createAmo({
    origin: ORIGIN,
    tokens: { get: () => 'key' },
    budget,
    pausesMs: [0],
    fetch: async (url) => {
      const { pathname, hostname } = new URL(url)
      if (pathname === '/api/v4/account')
        return json({ id: 1, name: 'x', subdomain: 'example', amojo_id: 'a', ...account })
      if (pathname === '/ajax/v1/chats/session') {
        const session = { access_token: 'token', expired_at: 4_000_000_000, user: { id: 'u', name: 'U' } }
        return json({ response: { chats: { session } } })
      }
      return new Response('', { status: hostname === 'example.amocrm.ru' ? 204 : 429 })
    },
  })
  const once = amo.with({ attempts: 1 })
  await once.leads.get(1)
  expect(turns.splice(0)).toEqual(['example.amocrm.ru'])
  /* Drive has a budget of its own unless it is given this one. */
  expect((await refusalOf(createFiles(once, { budget }).pages().next())).kind).toBe('limited')
  expect(turns.splice(0)).toEqual(['example.amocrm.ru', 'drive-b.amocrm.ru'])
  expect(limited.splice(0)).toEqual(['drive-b.amocrm.ru'])
  const { chats } = createPrivate(once)
  expect((await refusalOf(chats.messages('00000000-0000-4000-8000-00000000c001').next())).kind).toBe('limited')
  /* Who the account is to the chats, a token for them, and the chat itself. */
  expect(turns).toEqual(['example.amocrm.ru', 'example.amocrm.ru', 'amojo.amocrm.ru'])
  expect(limited).toEqual(['amojo.amocrm.ru'])
})

test('an account closed for too many requests is a limit of its own host', async () => {
  const limited: (string | undefined)[] = []
  const amo = clientOf({
    budget: { turn: async () => 0, limited: (host) => void limited.push(host) },
    fetch: async () => json({ detail: 'Forbidden' }, 403),
  })
  expect((await refusalOf(amo.leads.get(1))).kind).toBe('blocked')
  expect(limited).toEqual(['example.amocrm.ru'])
})
