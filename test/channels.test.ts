import { afterEach, expect, test } from 'bun:test'

import type { AmoOptions } from '../src/index.ts'
import { type AmoServer, startAmo, type StartOptions } from '../src/test/index.ts'
import { clientOf, refusalOf } from './support.ts'

/* WHERE PEOPLE COME FROM AND HOW ONE TALKS TO THEM: sources, buttons, bots, templates, talks, short links, webhooks. */

const servers: AmoServer[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

async function start(seed: StartOptions = {}, options: Partial<AmoOptions> = {}) {
  const server = await startAmo(seed)
  servers.push(server)
  return { server, amo: clientOf({ fetch: server.fetch, ...options }) }
}

const sent = (server: AmoServer, method: string, path: string) =>
  server.requests.filter((request) => request.method === method && request.path === path)

/* A way out that has its own say: `go` asks the test server, what it returns is what the client hears. */
type Way = (url: URL, method: string, go: () => Promise<Response>) => Response | Promise<Response>
async function through(seed: StartOptions, way: Way, options: Partial<AmoOptions> = {}) {
  const server = await startAmo(seed)
  servers.push(server)
  const fetch = async (url: string, init: RequestInit) =>
    way(new URL(url), init.method ?? 'GET', () => server.fetch(url, init))
  return { server, amo: clientOf({ fetch, ...options }) }
}
const answered = (value: unknown, status = 200) =>
  new Response(value === undefined ? null : JSON.stringify(value), { status })

/* The answer of the server with one thing in every source of it changed. */
const altered = async (go: () => Promise<Response>, patch: object) => {
  const answer = (await (await go()).json()) as { _embedded: { sources: object[] } }
  return answered({ _embedded: { sources: answer._embedded.sources.map((source) => ({ ...source, ...patch })) } })
}

const talkIds = async (pages: AsyncGenerator<{ items: { talk_id: number }[] }>) =>
  (await Array.fromAsync(pages)).flatMap(({ items }) => items.map(({ talk_id }) => talk_id))

test('a source is found by the name the integration gave it, and that name is its own', async () => {
  const { amo } = await start()
  const made = await amo.sources.create({ external_id: 'site', name: 'Site' })
  await amo.sources.create({ external_id: 'shop', name: 'Shop' })

  expect(await amo.sources.all({ external_id: 'site' })).toMatchObject([{ id: made.id, name: 'Site' }])
  const twice = await refusalOf(amo.sources.create({ external_id: 'site', name: 'Again' }))
  expect(twice.faults).toEqual([{ path: '0.external_id', code: 'SourceAlreadyExists' }])
  /* amo would swallow a new name of the source's own in silence. */
  const change = { external_id: 'other' } as { name?: string }
  expect((await refusalOf(amo.sources.update(made.id, change))).kind).toBe('invalid')
})

test('after sources are made every failure says «look first», the deadline of the caller too', async () => {
  const input = { external_id: 'site', name: 'Site' }
  const deadline = new AbortController()
  const late = await through({}, (_url, method, go) => {
    if (method !== 'GET') return go()
    deadline.abort(new Error('my deadline'))
    return Promise.reject(deadline.signal.reason)
  })
  expect((await refusalOf(late.amo.with({ signal: deadline.signal }).sources.create(input))).kind).toBe(
    'unknown_outcome',
  )
  expect(late.server.world.sources.size).toBe(1)

  const unread = await through({}, (_url, method, go) => (method === 'GET' ? answered(undefined, 204) : go()))
  expect((await refusalOf(unread.amo.sources.create(input))).faults).toEqual([{ path: '0', code: 'not_read_back' }])

  /* It comes back under its old name, and the change that would set it right finds nothing. */
  const unwritten = await through({}, (_url, method, go) => {
    if (method !== 'PATCH') return go()
    const errors = [{ request_id: '0', errors: { code: 'EntityNotFound', path: 'id', detail: 'not found' } }]
    return answered({ errors, title: 'Bad Request', status: 400 }, 400)
  })
  const old = await unwritten.amo.sources.create(input)
  await unwritten.amo.sources.remove(old.id)
  const renamed = await refusalOf(unwritten.amo.sources.create({ ...input, name: 'New' }))
  expect(renamed.kind).toBe('unknown_outcome')
  expect(renamed.faults).toEqual([{ path: String(old.id), code: 'missing' }])
})

test('a source is told as amo has it stored, and put into the pipeline asked for', async () => {
  /* What the next read back says otherwise than what was written. */
  let otherwise: object | undefined = { pipeline_id: 777, name: 'Old' }
  const moved = await through({}, async (_url, method, go) => {
    if (method !== 'GET' || !otherwise) return go()
    const patch = otherwise
    otherwise = undefined
    return altered(go, patch)
  })
  /* Revived under its old name in another pipeline, none asked: renamed, and told in the pipeline it has. */
  const made = await moved.amo.sources.create({ external_id: 'a', name: 'A' })
  expect(made).toMatchObject({ name: 'A', pipeline_id: 777 })
  expect(sent(moved.server, 'PATCH', '/api/v4/sources')).toHaveLength(1)

  otherwise = { pipeline_id: 777 }
  const [pipeline] = moved.server.world.pipelines.keys()
  const asked = await moved.amo.sources.create({ external_id: 'b', name: 'B', pipeline_id: pipeline! })
  expect(asked.pipeline_id).toBe(pipeline!)
  expect(sent(moved.server, 'PATCH', '/api/v4/sources')).toHaveLength(2)
})

test('what amo cannot take of a source or a template is not sent', async () => {
  const { server, amo } = await start({ chatTemplates: [{ id: 5 }] })
  const many = Array.from({ length: 51 }, (_, index) => ({ external_id: `s${index}`, name: 'S' }))
  const refused = [
    amo.sources.createMany(many),
    amo.sources.create({ external_id: 'ы', name: 'S' }),
    amo.sources.create({ external_id: 'x'.repeat(41), name: 'S' }),
    amo.sources.get(0),
    amo.sources.remove(0),
  ]
  for (const asking of refused) expect((await refusalOf(asking)).kind).toBe('invalid')
  expect(await amo.sources.update(1, {})).toBeNull()
  expect(await amo.chatTemplates.update(5, { name: undefined })).toBeNull()
  /* A key left `undefined` is no change: neither sent nor told as written. */
  const nothing = [{ id: 5, outcome: 'nothing' as const, updated_at: null }]
  expect(await amo.chatTemplates.updateMany([{ id: 5, name: undefined }])).toEqual(nothing)
  expect(await amo.sources.updateMany([{ id: 5, name: undefined }])).toEqual(nothing)
  expect(server.requests).toHaveLength(0)
})

test('what amo would refuse or take wrong is refused before it is asked', async () => {
  const { server, amo } = await start()
  const domains = Array.from({ length: 11 }, (_, index) => `a${index}.example.com`)
  const text = [{ handler: 'show' as const, params: { type: 'text' as const, value: 'x'.repeat(81) } }]
  const refused = [
    amo.websiteButtons.create({ pipeline_id: 100, trusted_websites: domains }),
    amo.bots.stop(1, { entity_id: 20, entity_type: 'contacts' } as unknown as { entity_id: number }),
    amo.bots.continue({ bot: 'salesbot', bot_id: 0, continue_id: 7 }),
    amo.bots.continue({ bot: 'salesbot', bot_id: 1, continue_id: 7 }, { execute_handlers: text }),
    amo.chatTemplates.update(5, { buttons: [] }),
    amo.talks.send(1, {}),
    amo.contactChats.all({ contact_id: 0 }),
  ]
  for (const asking of refused) expect((await refusalOf(asking)).kind).toBe('invalid')
  expect(server.requests).toHaveLength(0)
})

test('more templates than a page of amo holds are all read', async () => {
  const chatTemplates = Array.from({ length: 60 }, (_, index) => ({ id: index + 1 }))
  const { amo } = await start({ chatTemplates })
  const pages = await Array.fromAsync(amo.chatTemplates.pages())
  expect(pages.flatMap(({ items }) => items)).toHaveLength(60)
})

test('what amo ignores of a filter is sorted out of every list', async () => {
  const { server, amo } = await start({
    sources: [
      { id: 1, external_id: 'a' },
      { id: 2, external_id: 'b' },
    ],
    bots: [
      { id: 1, type_functionality: 'regular' },
      { id: 2, type_functionality: 'nps' },
    ],
    chatTemplates: [
      { id: 1, external_id: 'a' },
      { id: 2, external_id: 'b' },
    ],
    talks: [
      { talk_id: 1, contact_id: 3, entity_type: 'lead', entity_id: 10 },
      { talk_id: 2, contact_id: 4, entity_type: 'customer', entity_id: 10, is_in_work: false },
    ],
    talkMessages: [
      { talk_id: 1, id: 'old', created_at: 100 },
      { talk_id: 1, id: 'new', created_at: 200 },
    ],
    contacts: [{ id: 3 }, { id: 4 }],
    channel: { id: 'channel', secret: 'secret' },
    webhooks: [{ destination: 'https://example.com/a' }, { destination: 'https://example.com/b' }],
  })
  server.trap('filters_ignored')
  const items = async <T>(pages: AsyncGenerator<{ items: T[] }>) =>
    (await Array.fromAsync(pages)).flatMap((page) => page.items)

  expect((await amo.sources.all({ external_id: 'b' })).map(({ id }) => id)).toEqual([2])
  expect((await items(amo.bots.pages({ id: [2] }))).map(({ id }) => id)).toEqual([2])
  expect((await items(amo.bots.pages({ type_functionality: ['regular'] }))).map(({ id }) => id)).toEqual([1])
  expect((await items(amo.chatTemplates.pages({ external_id: 'b' }))).map(({ id }) => id)).toEqual([2])
  expect(await talkIds(amo.talks.pages({ talk_id: 2 }))).toEqual([2])
  expect(await talkIds(amo.talks.pages({ contact_id: 4 }))).toEqual([2])
  expect(await talkIds(amo.talks.pages({ only_in_work: true }))).toEqual([1])
  expect(await talkIds(amo.talks.pages({ entity_type: 'lead', entity_id: 10 }))).toEqual([1])
  expect((await items(amo.talks.messages(1, { created: { from: 150 } }))).map(({ id }) => id)).toEqual(['new'])
  const hooks = await amo.webhooks.all({ destination: 'https://example.com/b' })
  expect(hooks.map(({ destination }) => destination)).toEqual(['https://example.com/b'])

  /* The chats of contacts take no `filter[…]`: a server that ignores theirs is played. */
  const everyone = [
    { contact_id: 3, chat_id: 'x' },
    { contact_id: 4, chat_id: 'y' },
  ]
  const deaf = await through({}, () => answered({ _embedded: { chats: everyone } }))
  expect(await deaf.amo.contactChats.all({ contact_id: 4 })).toEqual([everyone[1]!])
  expect((await refusalOf(deaf.amo.contactChats.all({ contact_id: 9 }))).faults[0]?.code).toBe('filter_ignored')
})

test('a source made again after its removal is called as asked, though amo brings back the old name', async () => {
  const { server, amo } = await start()
  const old = await amo.sources.create({ external_id: 'site', name: 'Old' })
  await amo.sources.remove(old.id)

  const made = await amo.sources.create({ external_id: 'site', name: 'New' })
  expect(made).toMatchObject({ id: old.id, name: 'New' })
  expect((await amo.sources.get(old.id))?.name).toBe('New')
  expect(sent(server, 'PATCH', '/api/v4/sources')).toHaveLength(1)
})

test('a missing source among several changed or removed does not take the others with it', async () => {
  const { server, amo } = await start()
  const [site, shop] = await amo.sources.createMany([
    { external_id: 'site', name: 'Site' },
    { external_id: 'shop', name: 'Shop' },
  ])

  const changed = await amo.sources.updateMany([
    { id: 999_999, name: 'Nobody' },
    { id: site!.id, name: 'Site 2' },
  ])
  expect(changed.map(({ outcome }) => outcome)).toEqual(['missing', 'written'])
  expect(server.world.sources.get(site!.id)?.name).toBe('Site 2')

  expect(await amo.sources.removeMany([site!.id, 999_999, shop!.id])).toEqual([999_999])
  expect(await amo.sources.all()).toEqual([])
  expect(await amo.sources.remove(site!.id)).toBe(false)
})

test('an integration without a widget hears which switch stops it', async () => {
  const { server, amo } = await start()
  server.trap('switched_off', {
    on: 'POST /api/v4/sources',
    text: 'Integration needs widget to perform this operation',
  })
  const refusal = await refusalOf(amo.sources.create({ external_id: 'site', name: 'Site' }))
  expect(refusal.kind).toBe('switched_off')
  expect(refusal.faults[0]?.path).toBe('widget')
})

test('a button for a site needs a domain unless it is for an app, and takes a chat', async () => {
  const { server, amo } = await start()
  const [pipeline] = server.world.pipelines.keys()
  const none = await refusalOf(amo.websiteButtons.create({ pipeline_id: pipeline! }))
  expect(none.kind).toBe('invalid')
  expect(server.requests).toHaveLength(0)

  const { source_id } = await amo.websiteButtons.create({ pipeline_id: pipeline!, trusted_websites: ['example.com'] })
  await amo.websiteButtons.addOnlineChat(source_id)
  expect((await amo.websiteButtons.get(source_id, { scripts: true }))?.script).toContain('<script')
  expect(await amo.websiteButtons.get(source_id + 1000)).toBeNull()
  /* Its sources are no sources of the integration. */
  expect(await amo.sources.all()).toEqual([])
})

const BOTS: StartOptions = {
  leads: [{ id: 10 }],
  contacts: [{ id: 20 }],
  bots: [
    { id: 1, active: true },
    { id: 2, active: false },
  ],
  botWaits: [7],
}

test('a bot tells whether it is a favourite of the key’s person only when asked', async () => {
  const { amo } = await start({ bots: [{ id: 1, is_favorite: true }] })
  expect(await amo.bots.get(1)).not.toHaveProperty('is_favorite')
  expect((await amo.bots.get(1, { favorite: true }))?.is_favorite).toBeTrue()
})

test('a bot that is switched off or not there is told before amo answers 202 to nothing', async () => {
  const { server, amo } = await start(BOTS)
  const on = { entity_id: 10, entity_type: 'leads' as const }

  const off = await refusalOf(amo.bots.run(2, on))
  expect(off.kind).toBe('switched_off')
  expect(off.faults[0]?.path).toBe('bot')
  expect(
    (
      await refusalOf(
        amo.bots.runMany([
          { bot_id: 1, ...on },
          { bot_id: 3, ...on },
        ]),
      )
    ).kind,
  ).toBe('not_found')
  expect((await refusalOf(amo.bots.runMany([{ bot_id: 2, ...on }]))).kind).toBe('switched_off')
  const old = { bot_id: 2, entity_id: 10, entity_type: 'leads' as const }
  expect((await refusalOf(amo.bots.runOld([old]))).kind).toBe('switched_off')
  const many = Array.from({ length: 101 }, (_, index) => ({ bot_id: 1, ...on, entity_id: index + 1 }))
  expect((await refusalOf(amo.bots.runMany(many))).faults[0]?.code).toBe('too_many')
  const twice = [
    { bot_id: 1, ...on },
    { bot_id: 1, ...on },
  ]
  expect((await refusalOf(amo.bots.runMany(twice))).faults[0]?.code).toBe('twice')
  expect(server.world.botRuns).toEqual([])

  await amo.bots.run(1, on)
  expect(server.world.botRuns).toEqual([{ bot_id: 1, ...on }])
})

test('a card that is not there refuses all runs, a contact without a chat only fails the call', async () => {
  const { server, amo } = await start(BOTS)
  const refusal = await refusalOf(
    amo.bots.runMany([
      { bot_id: 1, entity_id: 10, entity_type: 'leads' },
      { bot_id: 1, entity_id: 11, entity_type: 'leads' },
    ]),
  )
  expect(refusal.kind).toBe('forbidden')
  expect(refusal.faults).toEqual([{ path: 'entity_id', code: 'not_found_or_no_rights' }])
  expect(server.world.botRuns).toEqual([])
  /* The older address says «not all» in a flag, the present one fails: the deal's bot runs either way. */
  const deal = { bot_id: 1, entity_id: 10 }
  const contact = { bot_id: 1, entity_id: 20 }
  const both = [
    { ...contact, entity_type: 'contacts' as const },
    { ...deal, entity_type: 'leads' as const },
  ]
  expect(await amo.bots.runOld(both)).toBe(false)
  expect((await refusalOf(amo.bots.runMany(both))).kind).toBe('unknown_outcome')
  expect(server.world.botRuns).toEqual([both[1]!, both[1]!])
})

test('the step of a widget is continued by the ids of its return address alone, once', async () => {
  const { server, amo } = await start(BOTS)
  const waiting = 'https://elsewhere.example.org/api/v4/salesbot/1/continue/7'
  const reply = { data: { status: 'ok' }, execute_handlers: [{ handler: 'goto', params: { type: 'finish', step: 0 } }] }
  await amo.bots.continue(waiting, reply as Parameters<typeof amo.bots.continue>[1])

  expect(server.world.botReplies).toEqual([{ continue_id: 7, body: reply }])
  expect((await refusalOf(amo.bots.continue(waiting))).kind).toBe('not_found')
  expect((await refusalOf(amo.bots.continue('https://example.amocrm.ru/nothing'))).kind).toBe('invalid')
  expect((await refusalOf(amo.bots.continue('/api/v4/salesbot/1/continue/7'))).kind).toBe('invalid')
})

test('removing a template that is not there is false, though amo calls it a fault of its own', async () => {
  const { amo } = await start({ chatTemplates: [{ id: 5 }] })
  expect(await amo.chatTemplates.remove(5)).toBe(true)
  expect(await amo.chatTemplates.remove(5)).toBe(false)
})

test('a removal is taken for done only when amo says 500 and the template is gone', async () => {
  const seed = { chatTemplates: [{ id: 5 }] }
  const kept = await through(seed, (_url, method, go) => (method === 'DELETE' ? answered({ status: 500 }, 500) : go()))
  expect((await refusalOf(kept.amo.chatTemplates.remove(5))).kind).toBe('unknown_outcome')
  expect(kept.server.world.chatTemplates.size).toBe(1)

  /* Done, and the answer is a gateway's: that is no 500 of amo. */
  const lost = await through(seed, async (_url, method, go) => {
    const answer = await go()
    return method === 'DELETE' ? answered({ status: 502 }, 502) : answer
  })
  expect((await refusalOf(lost.amo.chatTemplates.remove(5))).status).toBe(502)

  const blind = await through(
    seed,
    (_url, method) => (method === 'DELETE' ? answered({ status: 500 }, 500) : answered('down', 502)),
    { writes: 'on' },
  )
  const refusal = await refusalOf(blind.amo.with({ attempts: 1 }).chatTemplates.remove(5))
  expect([refusal.kind, refusal.status]).toEqual(['unknown_outcome', 500])
})

test('a review that was taken without a word, or told in another shape, is to be looked at', async () => {
  const seed: StartOptions = {
    chatTemplates: [{ id: 5, type: 'waba' }],
    sources: [{ external_id: 'wa', services: [{ type: 'whatsapp', params: { waba: true }, pages: [] }] }],
  }
  for (const trap of ['bad_element', 'accepted_202'] as const) {
    const { server, amo } = await start(seed)
    server.trap(trap, { on: 'POST /api/v4/chats/templates/{id}/review', done: 'later' })
    expect((await refusalOf(amo.chatTemplates.review(5))).kind).toBe('unknown_outcome')
  }
})

test('templates keep emoji, change all but the missing ones, and are found by their external id', async () => {
  const { amo } = await start()
  const made = await amo.chatTemplates.create({ name: 'Hi', content: 'Hello 😀', external_id: 'hi' })
  await amo.chatTemplates.create({ name: 'Bye', content: 'Bye' })

  const changed = await amo.chatTemplates.updateMany([
    { id: made.id, name: 'Hi 2' },
    { id: 999_999, name: 'Nobody' },
  ])
  expect(changed.map(({ outcome }) => outcome)).toEqual(['written', 'missing'])
  const pages = await Array.fromAsync(amo.chatTemplates.pages({ external_id: 'hi' }))
  expect(pages.flatMap(({ items }) => items)).toMatchObject([{ name: 'Hi 2', content: 'Hello 😀' }])
})

test('a review with no WhatsApp Business source is a switch, not an empty success', async () => {
  const { server, amo } = await start({ chatTemplates: [{ id: 5, type: 'waba' }, { id: 6 }] })
  const refusal = await refusalOf(amo.chatTemplates.review(5))
  expect(refusal.faults).toEqual([{ path: 'waba', code: 'switched_off' }])
  expect((await refusalOf(amo.chatTemplates.review(6))).kind).toBe('invalid')

  await amo.sources.create({
    external_id: 'wa',
    name: 'WhatsApp',
    services: [{ type: 'whatsapp', params: { waba: true }, pages: [] }],
  })
  const [review] = await amo.chatTemplates.review(5)
  const decided = await amo.chatTemplates.setReview(5, review!.id, { status: 'approved' })
  expect(decided.status).toBe('approved')
  expect(server.world.chatTemplates.get(5)?.reviews[0]?.status).toBe('approved')
})

const TALKS: StartOptions = {
  talks: [
    { talk_id: 1, entity_type: 'lead', entity_id: 10, contact_id: 3 },
    { talk_id: 2, entity_type: 'lead', entity_id: 11, contact_id: 4, is_in_work: false, status: 'closed' },
  ],
}

test('talks of one card are asked in the form amo obeys, and a filter it ignores is a failure', async () => {
  const { server, amo } = await start(TALKS)
  expect(await talkIds(amo.talks.pages({ entity_type: 'lead', entity_id: 10 }))).toEqual([1])
  expect(await talkIds(amo.talks.pages({ only_in_work: true }))).toEqual([1])
  expect(sent(server, 'GET', '/api/v4/talks').flatMap((request) => request.ignored)).toEqual([])

  server.trap('filters_ignored', { on: 'GET /api/v4/talks' })
  const refusal = await refusalOf(talkIds(amo.talks.pages({ entity_type: 'lead', entity_id: 99 })))
  expect(refusal.faults[0]?.code).toBe('filter_ignored')
})

test('more talks than amo takes at once are asked for in several requests', async () => {
  const talks = Array.from({ length: 30 }, (_, index) => ({ talk_id: index + 1 }))
  const { server, amo } = await start({ talks })
  const ids = talks.map(({ talk_id }) => talk_id)
  /* One named twice comes once, though the two stand in different portions. */
  expect(await talkIds(amo.talks.pages({ talk_id: [...ids, 1] }))).toEqual(ids)
  const asked = sent(server, 'GET', '/api/v4/talks').map(
    (request) => request.query.filter(([name]) => name === 'filter[talk_id][]').length,
  )
  expect(asked.filter((count) => count > 25)).toEqual([])
  expect(await talkIds(amo.talks.pages({ talk_id: [] }))).toEqual([])
})

test('without a channel messages are closed to the key and chats are a switch', async () => {
  const { amo } = await start(TALKS)
  const messages = await refusalOf(talkIds(amo.talks.messages(1) as never))
  expect(messages.kind).toBe('forbidden')
  const chats = await refusalOf(amo.contactChats.all({ contact_id: 3 }))
  expect(chats.faults).toEqual([{ path: 'channel', code: 'switched_off' }])
})

test('with a channel messages are read and written, chats are linked and found', async () => {
  const { amo } = await start({
    ...TALKS,
    channel: { id: 'channel', secret: 'secret' },
    contacts: [{ id: 3 }],
    talkMessages: [{ talk_id: 1, id: 'first', created_at: 100 }],
  })
  await amo.talks.send(1, { text: 'Hello' })
  const texts = (await Array.fromAsync(amo.talks.messages(1, { created: { from: 100 } }))).flatMap(({ items }) => items)
  expect(texts.map(({ text }) => text)).toEqual(['Hello', 'Hello'])

  await amo.contactChats.link([{ contact_id: 3, chat_id: 'chat-1' }])
  expect(await amo.contactChats.all({ chat_id: 'chat-1' })).toMatchObject([{ contact_id: 3 }])
  expect(await amo.contactChats.all({ contact_id: [] })).toEqual([])
  await amo.talks.close(1)
  expect((await refusalOf(amo.talks.close(1))).faults).toEqual([{ path: 'talk_id', code: 'closed' }])
})

test('a message of a talk may have a recipient of no type, and a link amo does not name all of is told', async () => {
  const message = { id: 'm', created_at: 1, recipient: { id: 'b', type: null } }
  const { amo } = await through({}, (url) =>
    url.pathname.endsWith('/messages')
      ? answered({ _embedded: { messages: [message] } })
      : answered({ _embedded: { chats: [{ contact_id: 3, chat_id: 'a' }] } }),
  )
  const [page] = await Array.fromAsync(amo.talks.messages(1))
  expect(page?.items).toHaveLength(1)
  const links = [
    { contact_id: 3, chat_id: 'a' },
    { contact_id: 4, chat_id: 'b' },
  ]
  expect((await refusalOf(amo.contactChats.link(links))).faults).toEqual([{ path: 'chats', code: 'not_all' }])
})

test('short links come in the order asked, and a missing contact is named by its id', async () => {
  const { server, amo } = await start({ contacts: [{ id: 3 }, { id: 4 }] })
  const links = await amo.shortLinks.createMany([
    { url: 'https://example.com/a', contact_id: 4 },
    { url: 'https://example.com/a', contact_id: 3 },
  ])
  expect(links.map((link) => link.metadata?.entity_id)).toEqual([4, 3])
  expect(links[0]?.url).not.toBe(links[1]?.url)

  const some = [
    { url: 'https://example.com/a', contact_id: 3 },
    { url: 'https://example.com/a', contact_id: 9 },
  ]
  const missing = await refusalOf(amo.shortLinks.createMany(some))
  expect(missing.kind).toBe('not_found')
  expect(missing.faults).toEqual([{ path: '9', code: 'not_found' }])
  expect(server.world.shortLinks).toHaveLength(2)
  const mail = await refusalOf(amo.shortLinks.create({ url: 'mailto:a@example.com', contact_id: 3 }))
  expect(mail.faults[0]?.path).toBe('url')
})

test('a button in no pipeline is read', async () => {
  const button = { source_id: 1, button_id: 2, pipeline_id: null }
  const { amo } = await through({}, () => answered(button))
  expect((await amo.websiteButtons.get(1))?.pipeline_id).toBeNull()
})

test('a subscription is made once, kept, changed, and made anew after amo has switched it off', async () => {
  const { server, amo } = await start()
  const hook = { destination: 'https://example.com/lib-hook', settings: ['add_lead', 'add_task'] as const }

  expect((await amo.webhooks.ensure(hook)).done).toBe('created')
  expect((await amo.webhooks.ensure(hook)).done).toBe('kept')
  const upper = { destination: 'https://EXAMPLE.com/LIB-hook', settings: ['add_lead'] as const }
  const changed = await amo.webhooks.ensure(upper)
  expect(changed.done).toBe('changed')
  expect(changed.webhook.settings).toEqual(['add_lead'])
  expect(server.world.webhooks.size).toBe(1)

  server.world.webhooks.values().next().value!.disabled = true
  const revived = await amo.webhooks.ensure(hook)
  expect(revived.done).toBe('revived')
  expect(revived.webhook.disabled).toBe(false)

  expect(await amo.webhooks.unsubscribe(hook.destination)).toBe(true)
  expect(await amo.webhooks.unsubscribe(hook.destination)).toBe(false)
})

const HOOK = 'https://example.com/lib-hook'

test('a hook of other events, another order or another spelling is changed, a wrong one refused', async () => {
  const { server, amo } = await start({ webhooks: [{ destination: HOOK, settings: ['add_lead'] }] })
  const ensure = async (input: Parameters<typeof amo.webhooks.ensure>[0]) => (await amo.webhooks.ensure(input)).done

  expect(await ensure({ destination: HOOK, settings: ['add_task'] })).toBe('changed')
  expect(await ensure({ destination: HOOK, settings: ['add_task'], sort: 5 })).toBe('changed')
  expect(await ensure({ destination: HOOK.toUpperCase(), settings: ['add_task'] })).toBe('changed')
  expect(server.world.webhooks.values().next().value).toMatchObject({ destination: HOOK.toUpperCase(), sort: 5 })

  const refused = [
    amo.webhooks.subscribe({ destination: 'ftp://example.com/hook', settings: ['add_lead'] }),
    amo.webhooks.subscribe({ destination: HOOK, settings: ['add_nothing' as 'add_lead'] }),
  ]
  const before = server.requests.length
  for (const asking of refused) expect((await refusalOf(asking)).kind).toBe('invalid')
  expect(server.requests).toHaveLength(before)
})

test('the address of a hook stays out of the urls of requests; an account holds a hundred', async () => {
  const hooks = Array.from({ length: 99 }, (_, place) => ({ destination: `${HOOK}/${place}`, settings: ['add_lead'] }))
  const { server, amo } = await start({ webhooks: hooks })
  const wanted = { destination: `${HOOK}/secret`, settings: ['add_lead'] as const }
  expect((await amo.webhooks.ensure(wanted)).done).toBe('created')
  expect((await amo.webhooks.ensure(wanted)).done).toBe('kept')
  expect(await amo.webhooks.all({ destination: wanted.destination })).toHaveLength(1)
  expect(JSON.stringify(server.requests.map(({ path, query }) => [path, query]))).not.toContain('secret')

  const refused = await refusalOf(amo.webhooks.ensure({ ...wanted, destination: `${HOOK}/more` }))
  expect(refused).toMatchObject({ kind: 'invalid', faults: [{ code: 'limit_reached' }] })
})

test('a hook taken away to be made anew keeps its order, and whatever fails then says «look first»', async () => {
  const seed: StartOptions = { webhooks: [{ destination: HOOK, settings: ['add_lead'], disabled: true, sort: 7 }] }
  const wanted = { destination: HOOK, settings: ['add_lead'] as const }
  const revived = await start(seed)
  expect((await revived.amo.webhooks.ensure(wanted)).webhook).toMatchObject({ sort: 7, disabled: false })

  const unsent = await through(seed, (_url, method, go) => {
    if (method === 'POST') throw Object.assign(new Error('no way out'), { code: 'ECONNREFUSED' })
    return go()
  })
  const refusal = await refusalOf(unsent.amo.with({ attempts: 1 }).webhooks.ensure(wanted))
  expect([refusal.kind, refusal.reason]).toEqual(['unknown_outcome', 'unavailable'])

  const deadline = new AbortController()
  const late = await through(seed, async (_url, method, go) => {
    if (method === 'DELETE') return go()
    if (method !== 'POST') return go()
    deadline.abort(new Error('my deadline'))
    throw deadline.signal.reason
  })
  expect((await refusalOf(late.amo.with({ signal: deadline.signal }).webhooks.ensure(wanted))).kind).toBe(
    'unknown_outcome',
  )

  /* Nothing was there to take away, and the answer to the subscription says it is still off. */
  const stuck = await through(seed, (_url, method, go) => (method === 'DELETE' ? answered({ status: 404 }, 404) : go()))
  expect((await refusalOf(stuck.amo.webhooks.ensure(wanted))).faults).toEqual([
    { path: 'disabled', code: 'still_disabled' },
  ])
})
