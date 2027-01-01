import { afterEach, expect, test } from 'bun:test'

import type { AmoFetch } from '../src/index.ts'
import { createPrivate } from '../src/private/index.ts'
import { type AmoServer, startAmo, type StartOptions } from '../src/test/index.ts'
import { clientOf, refusalOf } from './support.ts'

/* WHAT THE PAGE READS: the old lists, chats, mail, pictures and the names of tabs. */

const servers: AmoServer[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

/** `bend` stands between the client and the server: a server that does not know what is asked, or answers otherwise. */
async function start(seed: StartOptions = {}, bend?: (fetch: AmoFetch) => AmoFetch) {
  const server = await startAmo(seed)
  servers.push(server)
  const amo = clientOf({ fetch: bend ? bend(server.fetch) : server.fetch })
  return { server, amo, own: createPrivate(amo) }
}

const without =
  (param: string) =>
  (fetch: AmoFetch): AmoFetch =>
  (url, init) => {
    const asked = new URL(url)
    asked.searchParams.delete(param)
    return fetch(asked.href, init)
  }

const T = 1_700_000_000
const leads = (count: number, at: (index: number) => number): StartOptions => ({
  leads: Array.from({ length: count }, (_, index) => ({ id: index + 1, updated_at: at(index) })),
})

async function walk(pages: AsyncIterable<{ items: { id: number }[] }>): Promise<number[]> {
  const ids: number[] = []
  for await (const { items } of pages) ids.push(...items.map((item) => item.id))
  return ids
}

test('an old list is walked whole, many rows of one second included', async () => {
  const { own } = await start(leads(1200, () => T))
  const ids = await walk(own.old.pages('leads'))
  expect(ids.length).toBe(1200)
  expect(new Set(ids).size).toBe(1200)
})

test('a row changed while the list is walked comes again at the end, none is lost', async () => {
  const { server, own } = await start(leads(600, (index) => T + index))
  const ids: number[] = []
  for await (const { items } of own.old.pages('leads')) {
    ids.push(...items.map((item) => item.id))
    server.world.leads.get(10)!.updated_at = T + 10_000
  }
  expect(new Set(ids).size).toBe(600)
  expect(ids.at(-1)).toBe(10)
})

test('rows that leave the second between two pages take no other with them', async () => {
  const { server, own } = await start(leads(700, () => T))
  const ids: number[] = []
  for await (const { items } of own.old.pages('leads')) {
    ids.push(...items.map((item) => item.id))
    /* More of them than a page starts behind what was taken. */
    for (let id = 1; id <= 100; id += 1) server.world.leads.get(id)!.updated_at = T + 1
  }
  expect(new Set(ids).size).toBe(700)
})

test('an old list takes one person or several', async () => {
  const { server, own } = await start({
    users: [{ id: 1 }, { id: 2 }, { id: 3 }],
    leads: [1, 2, 3].map((id) => ({ id, responsible_user_id: id, updated_at: T + id })),
  })
  expect(await walk(own.old.pages('leads', { responsible_user_id: 2 }))).toEqual([2])
  expect(await walk(own.old.pages('leads', { responsible_user_id: [3, 1] }))).toEqual([1, 3])
  expect(server.requests.at(-1)!.query.filter(([name]) => name === 'responsible_user_id[]')).toEqual([
    ['responsible_user_id[]', '3'],
    ['responsible_user_id[]', '1'],
  ])
})

test('only what has changed since a moment comes, and a filter that takes nobody asks nothing', async () => {
  const { server, own } = await start(leads(3, (index) => T + index))
  expect(await walk(own.old.pages('leads', { modifiedSince: T + 1 }))).toEqual([2, 3])
  expect(await walk(own.old.pages('leads', { modifiedSince: T + 100 }))).toEqual([])
  const asked = server.requests.length
  expect(await walk(own.old.pages('leads', { id: [] }))).toEqual([])
  expect(server.requests.length).toBe(asked)
})

test('«since» takes its own second in every list, whatever amo makes of the header', async () => {
  const at = (id: number) => ({ id, updated_at: T + id })
  const { own } = await start({
    leads: [{ id: 10 }],
    contacts: [at(1), at(2)],
    companies: [at(3), at(4)],
    tasks: [1, 2].map((id) => ({ ...at(id), entity_id: 10, entity_type: 'leads' as const, text: 'Call' })),
    notes: [5, 6].map((id) => ({ ...at(id), entity_id: 10, params: { text: 'a' } })),
  })
  expect(await walk(own.old.pages('tasks', { modifiedSince: T + 2 }))).toEqual([2])
  expect(await walk(own.old.pages('notes', { type: 'leads', modifiedSince: T + 6 }))).toEqual([6])
  expect(await walk(own.old.pages('contacts', { modifiedSince: T + 2 }))).toEqual([2])
  expect(await walk(own.old.pages('contacts', { id: [1, 2], modifiedSince: T + 2 }))).toEqual([2])
  expect(await walk(own.old.pages('companies', { id: [3, 4], modifiedSince: T + 100 }))).toEqual([])
  const many = Array.from({ length: 501 }, (_, index) => index + 1)
  expect(await refusalOf(walk(own.old.pages('contacts', { id: many })))).toMatchObject({ kind: 'invalid' })
})

test('an old list whose server does not obey is a failure, never a quiet repeat or a part', async () => {
  const lost = async (bend: (fetch: AmoFetch) => AmoFetch, seed: StartOptions, options = {}) => {
    const { own } = await start(seed, bend)
    return refusalOf(walk(own.old.pages('leads', options)))
  }
  const deaf =
    (fetch: AmoFetch): AmoFetch =>
    (url, init) => {
      const headers = new Headers(init.headers)
      headers.delete('if-modified-since')
      return fetch(url, { ...init, headers })
    }
  const many = leads(700, (index) => T + index)
  expect(await lost(deaf, many)).toMatchObject({ faults: [{ code: 'filter_ignored' }] })
  expect(
    await lost(
      without('limit_offset'),
      leads(700, () => T),
    ),
  ).toMatchObject({ faults: [{ code: 'same_page' }] })
  expect(
    await lost(
      without('id[]'),
      leads(3, () => T),
      { id: [99] },
    ),
  ).toMatchObject({
    faults: [{ code: 'filter_ignored' }],
  })
  const reversed =
    (fetch: AmoFetch): AmoFetch =>
    async (url, init) => {
      const response = await fetch(url, init)
      const body = (await response.json()) as { _embedded: { items: unknown[] } }
      body._embedded.items.reverse()
      return Response.json(body)
    }
  expect(
    await lost(
      reversed,
      leads(3, (index) => T + index),
    ),
  ).toMatchObject({ faults: [{ code: 'unordered' }] })
})

test('contacts, tasks and notes of the old lists keep amo’s names, empty things told plainly', async () => {
  const { own } = await start({
    leads: [{ id: 10, name: 'Deal' }],
    contacts: [{ id: 20, name: 'Person' }],
    companies: [{ id: 30, name: 'Firm' }],
    tasks: [{ id: 40, entity_id: 10, entity_type: 'leads', text: 'Call', complete_till: T }],
    notes: [{ id: 50, entity_id: 10, params: { text: 'a' } }],
  })
  const first = async (pages: AsyncGenerator<{ items: unknown[] }>) => (await pages.next()).value?.items[0]
  expect(await first(own.old.pages('contacts'))).toMatchObject({ id: 20, company: null, tags: [], custom_fields: [] })
  expect(await first(own.old.pages('companies'))).toMatchObject({ id: 30, contacts: { id: [] }, leads: { id: [] } })
  expect(await first(own.old.pages('tasks', { is_completed: false }))).toMatchObject({
    id: 40,
    element_type: 2,
    element_id: 10,
    result: null,
  })
  expect(await first(own.old.pages('notes', { type: 'leads' }))).toMatchObject({ id: 50, note_type: 4, text: 'a' })
})

const CHAT = '00000000-0000-4000-8000-00000000c001'
const CHATS: StartOptions = {
  channel: { id: 'channel', secret: 'secret' },
  contacts: [{ id: 20 }],
  talks: [{ talk_id: 5, chat_id: CHAT, contact_id: 20 }],
  talkMessages: Array.from({ length: 5 }, (_, index) => ({
    talk_id: 5,
    id: `00000000-0000-4000-8000-00000000000${index}`,
    text: `m${index}`,
    created_at: T + index,
  })),
}

const texts = async (pages: AsyncIterable<{ items: { message: { text?: string | null | undefined } }[] }>) => {
  const found = []
  for await (const { items } of pages) found.push(...items.map((item) => item.message.text))
  return found
}

test('the history of a chat comes page by page, the newest first, with a token exchanged when refused', async () => {
  const { server, own } = await start(CHATS)
  const asked = () => server.requests.filter(({ path }) => path.endsWith('/messages')).length
  expect(await texts(own.chats.messages(CHAT, { limit: 2 }))).toEqual(['m4', 'm3', 'm2', 'm1', 'm0'])
  /* Two, two and one: a page that is not full is the last. */
  expect(asked()).toBe(3)
  const pages = []
  for await (const { count, hasNext } of own.chats.messages(CHAT, { limit: 3 })) pages.push([count, hasNext])
  expect(pages).toEqual([
    [3, true],
    [2, false],
  ])
  /* The server forgets the token: 401, then another one. */
  server.reset(CHATS)
  expect(await texts(own.chats.messages(CHAT))).toHaveLength(5)
  expect(await texts(own.chats.messages('00000000-0000-4000-8000-00000000c999'))).toEqual([])
})

test('a message that comes while a chat is read moves the others along; a few unreadable ones are told', async () => {
  const { server, own } = await start(CHATS)
  const found = []
  for await (const { items } of own.chats.messages(CHAT, { limit: 5 })) {
    found.push(items.length)
    server.world.talkMessages.push({ ...server.world.talkMessages[0]!, id: crypto.randomUUID(), created_at: T + 99 })
  }
  expect(found).toEqual([5])
  for (const message of server.world.talkMessages) Object.assign(message, { id: 7 })
  const told = []
  for await (const page of own.chats.messages(CHAT)) told.push([page.items.length, page.rejected.length])
  expect(told).toEqual([[0, 6]])
  expect(await refusalOf(texts(own.chats.messages(CHAT, { limit: 6 })))).toMatchObject({
    faults: [{ code: 'unreadable' }],
  })
})

test('a chat host that passes over `offset` is not read for ever', async () => {
  const { own } = await start(CHATS, without('offset'))
  expect(await refusalOf(texts(own.chats.messages(CHAT, { limit: 2 })))).toMatchObject({
    faults: [{ code: 'same_page' }],
  })
})

const letters = (count: number) => ({ messages: Array.from({ length: count }, (_, id) => ({ id, sent: false })) })

test('the letters of a thread come whole; closed, gone and empty are told apart', async () => {
  const mail = { 1: letters(150), 2: { closed: true, messages: [] }, 3: letters(0) }
  const { own } = await start({ mail })
  const whole = await own.mail.thread(1)
  expect(whole.state === 'ok' && whole.messages.length).toBe(150)
  expect(await own.mail.thread(2)).toEqual({ state: 'closed' })
  expect(await own.mail.thread(9)).toEqual({ state: 'gone' })
  expect(await own.mail.thread(3)).toEqual({ state: 'ok', messages: [] })
})

test('a mail host that passes over `page` is a failure, not half a thread', async () => {
  const { own } = await start({ mail: { 1: letters(150) } }, without('page'))
  expect(await refusalOf(own.mail.thread(1))).toMatchObject({ faults: [{ code: 'same_page' }] })
  /* Nor a page without letters where the thread has some. */
  const hollow = await start(
    { mail: { 1: letters(150) } },
    (fetch) => async (url, init) =>
      url.includes('/threads/') ? Response.json({ items: [], total: 3 }) : fetch(url, init),
  )
  expect(await refusalOf(hollow.own.mail.thread(1))).toMatchObject({ faults: [{ code: 'incomplete' }] })
})

const PHOTO = '/v3/users/00000000-0000-4000-8000-00000000a001/avatar/'

test('a picture of a person is given unread; none is null, a page in its place is a failure', async () => {
  const { own } = await start({ users: [{ id: 1, name: 'A', avatar: `${PHOTO}?1`, rights: { is_admin: true } }] })
  const [person] = await own.people()
  const picture = await own.avatar(person!.avatar!)
  expect((await picture!.bytes()).subarray(1, 4).toString()).toBe('80,78,71')
  expect(await own.avatar('/v3/users/00000000-0000-4000-8000-00000000a002/avatar/')).toBeNull()
  expect(await refusalOf(own.avatar('https://foreign.example/x.png'))).toMatchObject({ kind: 'invalid' })
  const page = (): AmoFetch => async () => new Response('<html></html>', { headers: { 'content-type': 'text/html' } })
  const broken = await start({}, page)
  expect(await refusalOf(broken.own.avatar(PHOTO))).toMatchObject({ faults: [{ code: 'not_a_picture' }] })
})

test('a tab of a widget or a list is renamed in the cards and taken off', async () => {
  const { own } = await start({ widgets: [{ code: 'my_widget' }], catalogs: [{ id: 700, name: 'Goods' }] })
  await own.tabs.rename('leads', 'my_widget', 'Mine')
  await own.tabs.rename('leads', 700, 'Things')
  const names = (await own.tabs.list('leads')).map((tab) => [tab.id, tab.name])
  expect(names).toContainEqual(['my_widget', 'Mine'])
  expect(names).toContainEqual(['700', 'Things'])
  expect(await own.tabs.unlink('leads', 'my_widget')).toBeTrue()
  expect(await own.tabs.unlink('leads', 'my_widget')).toBeFalse()
  expect(await refusalOf(own.tabs.rename('leads', 'nobody', 'X'))).toMatchObject({ kind: 'not_found' })
})

test('a widget’s tab that is on the card takes its new name, and a name amo has not kept is not taken for done', async () => {
  const { own } = await start({ widgets: [{ code: 'my_widget' }] })
  await own.tabs.rename('leads', 'my_widget', 'One')
  await own.tabs.rename('leads', 'my_widget', 'Two')
  expect((await own.tabs.list('leads')).find((tab) => tab.id === 'my_widget')?.name).toBe('Two')
  const otherwise =
    (fetch: AmoFetch): AmoFetch =>
    async (url, init) => {
      const response = await fetch(url, init)
      const text = await response.text()
      return new Response(url.includes('linked_types/set') ? text.replaceAll('"Mine"', '"Theirs"') : text, response)
    }
  const bent = await start({ widgets: [{ code: 'my_widget' }] }, otherwise)
  expect(await refusalOf(bent.own.tabs.rename('leads', 'my_widget', 'Mine'))).toMatchObject({
    kind: 'unknown_outcome',
  })
})

test('writing to the chats of deals is refused when amo says so', async () => {
  const { server, own } = await start()
  await own.chats.sendToLeads([], 'x')
  expect(server.requests).toEqual([])
  await own.chats.sendToLeads([1, 2], 'hello')
  expect(server.requests.at(-1)?.body).toMatchObject({ message: 'hello', entity: { type: 2 } })
})
