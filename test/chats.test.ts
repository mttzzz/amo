import { afterEach, expect, test } from 'bun:test'
import { createHmac } from 'node:crypto'

import { createBudget } from '../src/budget.ts'
import { type AmojoOptions, createAmojo, readHook, signedHeaders } from '../src/chats/index.ts'
import { type AmoServer, startAmo, type StartOptions } from '../src/test/index.ts'
import { refusalOf } from './support.ts'

/* THE CHATS OF AMO: their signature, the requests of a channel and its hooks. */

const servers: AmoServer[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

const CHANNEL = { id: '344a5002-f8ca-454d-af3d-396180102ac7', secret: 'f2d7f8704eff95087ed45b23ba99c0b5aac8278e' }
const ACCOUNT = '52e591f7-c98f-4255-8495-827210138c81'

async function start(seed: StartOptions = {}, options: Partial<AmojoOptions> = {}) {
  const server = await startAmo({ channel: CHANNEL, ...seed })
  servers.push(server)
  const amojo = createAmojo({
    channelId: CHANNEL.id,
    channelSecret: CHANNEL.secret,
    budget: createBudget({ perSecond: 1000 }),
    fetch: server.fetch,
    writes: 'on',
    ...options,
  })
  return { server, amojo }
}

const sender = { id: 'client-1', name: 'Example Client', profile: { phone: '375290000001' } }
const message = { msgid: 'm-1', conversation_id: 'c-1', sender, message: { type: 'text' as const, text: 'Hello' } }

test('the signature is that of the example of amo', () => {
  const body = `{"account_id":"${ACCOUNT}","title":"ChatsIntegration","hook_api_version":"v2"}`
  const headers = signedHeaders(CHANNEL.secret, {
    method: 'POST',
    path: `/v2/origin/custom/${CHANNEL.id}/connect`,
    body,
    date: new Date('2021-12-15T23:12:55Z'),
  })
  expect(headers).toEqual({
    date: 'Wed, 15 Dec 2021 23:12:55 +0000',
    'content-type': 'application/json',
    'content-md5': '2fbcb3c652b61e24e004daddfc73d0ce',
    'x-signature': '81211856ce0c5095f3e1a90c0a38dc9d736cfd55',
  })
})

test('a connected channel speaks for a person: a chat, messages of every kind, a change, history newest first', async () => {
  const { server, amojo } = await start()
  const { scope_id } = await amojo.connect({ account_id: ACCOUNT, title: 'Example' })
  const chats = amojo.scope(scope_id)

  const chat = await chats.createChat({ conversation_id: 'c-1', user: sender })
  expect((await chats.createChat({ conversation_id: 'c-1', user: sender })).id).toBe(chat.id)
  /* Sent with a time of its own, which amo keeps. */
  const at = 1_639_604_761

  const { msgid } = await chats.send({ ...message, timestamp: at })
  expect(server.world.amojo.messages[0]).toMatchObject({ timestamp: at, msec_timestamp: at * 1000 })
  await chats.send({
    ...message,
    msgid: 'm-2',
    silent: true,
    message: { type: 'file', media: 'https://example.com/a.pdf', file_name: 'a.pdf', file_size: 10 },
  })
  await chats.edit({ msgid: 'm-1', conversation_id: 'c-1', message: { type: 'text', text: 'Changed' } })
  await chats.react({ msgid: 'm-1', conversation_id: 'c-1', user: { id: 'client-1' }, type: 'react', emoji: '👍' })
  await chats.typing({ conversation_id: 'c-1', sender: { id: 'client-1' } })
  await chats.deliveryStatus(msgid, { status_code: -1, error_code: 905, error: 'Not sent' })

  /* By amo's id of the chat, not by your own. */
  const told = (await Array.fromAsync(chats.history(chat.id))).flatMap(({ items }) => items)
  expect(told.map(({ message: one }) => one.client_id)).toEqual(['m-2', 'm-1'])
  expect(told[1]?.message.text).toBe('Changed')
  const failed = { status_code: -1, delivery_status: -1, error_code: 905 }
  expect(server.world.amojo.messages[0]?.delivery_status).toMatchObject(failed)
  expect(await Array.fromAsync(chats.history('c-1'))).toEqual([])
})

/* A way out that answers in amo's place where `answer` has something to say. */
const faked =
  (server: AmoServer, answer: (url: URL, init: RequestInit) => Response | undefined) =>
  async (url: string, init: RequestInit) =>
    answer(new URL(url), init) ?? server.fetch(url, init)

async function answering(
  answer: (url: URL, init: RequestInit) => Response | undefined,
  options: Partial<AmojoOptions> = {},
) {
  const { server } = await start()
  const asked: string[] = []
  const way = faked(server, (url, init) => {
    asked.push(url.pathname)
    return answer(url, init)
  })
  const { amojo } = await start({}, { fetch: way, ...options })
  return { amojo, asked }
}

const SCOPE = `${CHANNEL.id}_${ACCOUNT}`

test('a 404 passes whatever its body, as many times as the manners allow', async () => {
  for (const body of ['', '<html>404 Not Found</html>', '{"detail":"not found"}']) {
    const { amojo, asked } = await answering(() => new Response(body, { status: 404 }), { pausesMs: [0] })
    await refusalOf(amojo.scope(SCOPE).send(message))
    expect(asked).toHaveLength(3)
  }
  const twice = await answering(() => new Response('', { status: 404 }), { attempts: 2 })
  await refusalOf(twice.amojo.scope(SCOPE).send(message))
  expect(twice.asked).toHaveLength(2)
})

test('nothing but a 404 is sent again: a lost answer may have arrived', async () => {
  const { server, amojo } = await start()
  const { scope_id } = await amojo.connect({ account_id: ACCOUNT })
  server.trap('lost_answer', { on: 'POST /v2/origin/custom/{part}' })
  expect((await refusalOf(amojo.scope(scope_id).send(message))).kind).toBe('unknown_outcome')
  expect(server.requests.filter((request) => request.path.endsWith(scope_id))).toHaveLength(1)
  expect(server.world.amojo.messages).toHaveLength(1)
})

test('the deadline of the caller in the pause after a 404 is told as his own reason', async () => {
  const deadline = new AbortController()
  const mine = new Error('my deadline')
  const { amojo } = await answering(
    () => {
      setTimeout(() => deadline.abort(mine), 20)
      return new Response('', { status: 404 })
    },
    { signal: deadline.signal },
  )
  const reason: unknown = await amojo
    .scope(SCOPE)
    .send(message)
    .then(
      () => undefined,
      (error: unknown) => error,
    )
  expect(reason).toBe(mine)
})

test('a message sent again is the first one, also after its answer was lost; in another chat it is another', async () => {
  const { server, amojo } = await start()
  const { scope_id } = await amojo.connect({ account_id: ACCOUNT })
  const chats = amojo.scope(scope_id)
  server.trap('lost_answer', { on: 'POST /v2/origin/custom/{part}', times: 1 })
  expect((await refusalOf(chats.send(message))).kind).toBe('unknown_outcome')
  const first = server.world.amojo.messages[0]!.msgid
  expect((await chats.send(message)).msgid).toBe(first)
  /* An edit cannot be made so: the first text stays, and amo says nothing of it. */
  expect((await chats.send({ ...message, message: { type: 'text', text: 'Another' } })).msgid).toBe(first)
  expect(server.world.amojo.messages.map((one) => one.message.text)).toEqual(['Hello'])
  expect((await chats.send({ ...message, conversation_id: 'c-2' })).msgid).not.toBe(first)
  expect(server.world.amojo.messages).toHaveLength(2)
})

test('an old message stands in the history by its own moment', async () => {
  const { server, amojo } = await start()
  const { scope_id } = await amojo.connect({ account_id: ACCOUNT })
  const chats = amojo.scope(scope_id)
  const now = 1_800_000_000
  for (const [msgid, timestamp] of [
    ['b', now],
    ['c', now + 5],
    ['a', now - 10_800],
  ] as const) {
    await chats.send({ ...message, msgid, timestamp, silent: true })
  }
  const pages = await Array.fromAsync(chats.history(server.world.amojo.messages[0]!.chat_id))
  expect(pages.flatMap(({ items }) => items.map((one) => one.message.client_id))).toEqual(['c', 'b', 'a'])
})

const stored = (count: number) => ({
  messages: Array.from({ length: count }, (_, index) => ({
    timestamp: index + 1,
    sender: { id: 's' },
    message: { id: String(index + 1), type: 'text' },
  })),
})
const json = (value: unknown) => new Response(JSON.stringify(value))

test('a history is walked past a full and past a short page, and a page that repeats is a failure', async () => {
  const all = stored(120).messages
  const paged = await answering((url) => {
    const offset = Number(url.searchParams.get('offset'))
    /* One of the first page is not told. */
    return json({ messages: all.slice(offset, offset + 50).slice(0, offset === 0 ? 49 : 50) })
  })
  const told = (await Array.fromAsync(paged.amojo.scope(SCOPE).history('chat'))).flatMap(({ items }) => items)
  expect(told).toHaveLength(119)

  const deaf = await answering(() => json(stored(50)))
  const refusal = await refusalOf(Array.fromAsync(deaf.amojo.scope(SCOPE).history('chat')))
  expect(refusal.faults[0]?.code).toBe('same_page')

  const odd = await answering(() => json({ messages: [...stored(1).messages, { nonsense: true }] }))
  const [page] = await Array.fromAsync(odd.amojo.scope(SCOPE).history('chat'))
  expect(page?.rejected).toEqual([{ nonsense: true }])
})

test('what amo cannot take is refused here: no chat, a file without its size, milliseconds for seconds', async () => {
  const { server, amojo } = await start()
  const chats = amojo.scope(`${CHANNEL.id}_${ACCOUNT}`)
  const file = { type: 'file', media: 'https://example.com/a.pdf', file_name: 'a.pdf' }

  for (const wrong of [
    { ...message, conversation_id: undefined },
    { ...message, message: file },
    { ...message, timestamp: Date.now() },
  ]) {
    const refusal = await refusalOf(chats.send(wrong as Parameters<typeof chats.send>[0]))
    expect(refusal.kind).toBe('invalid')
  }
  expect(server.requests).toHaveLength(0)
})

test('a message refused with 404 for a while is sent again, and only then fails', async () => {
  const { server, amojo } = await start()
  const { scope_id } = await amojo.connect({ account_id: ACCOUNT })
  const on = 'POST /v2/origin/custom/{part}'
  server.trap('switched_off', { on, status: 404, text: 'not found', times: 1 })
  await amojo.scope(scope_id).send(message)
  expect(server.world.amojo.messages).toHaveLength(1)

  server.trap('switched_off', { on, status: 404, text: 'not found' })
  expect((await refusalOf(amojo.scope(scope_id).send(message))).kind).toBe('not_found')
  expect(server.requests.filter((request) => request.path.endsWith(scope_id))).toHaveLength(5)
})

test('a channel without a secret, an origin with a slash and what amo cannot take are refused at once', async () => {
  const options = { channelId: CHANNEL.id, channelSecret: CHANNEL.secret }
  expect(() => createAmojo({ ...options, channelSecret: '' })).toThrow('invalid')
  expect(() => createAmojo({ ...options, origin: 'https://amojo.kommo.com/' })).toThrow('bare')
  expect(() => readHook('{}', 'ab', '')).toThrow('invalid')

  const { server, amojo } = await start()
  expect(() => amojo.scope('')).toThrow('invalid')
  const chats = amojo.scope(SCOPE)
  const refused = [
    chats.send({ ...message, msec_timestamp: 1_639_604_761 }),
    chats.react({ conversation_id: 'c-1', user: { id: 'u' }, type: 'react' }),
    chats.deliveryStatus('m', { status_code: -1 } as Parameters<typeof chats.deliveryStatus>[1]),
    amojo.connect({ account_id: ACCOUNT, hook_api_version: 'v1' as 'v2' }),
  ]
  for (const asking of refused) expect((await refusalOf(asking)).kind).toBe('invalid')
  expect(server.requests).toHaveLength(0)
})

test('a wrong secret, an account not connected and writes left off are told apart', async () => {
  const stranger = await start({}, { channelSecret: '0'.repeat(40) })
  expect((await refusalOf(stranger.amojo.connect({ account_id: ACCOUNT }))).kind).toBe('unauthorized')
  /* «Not connected» is the one refusal that means `false`. */
  expect((await refusalOf(stranger.amojo.disconnect({ account_id: ACCOUNT }))).kind).toBe('unauthorized')

  const { amojo, server } = await start()
  expect(await amojo.disconnect({ account_id: ACCOUNT })).toBe(false)
  const unconnected = await refusalOf(amojo.scope(`${CHANNEL.id}_${ACCOUNT}`).send(message))
  expect(unconnected.faults).toEqual([{ path: 'channel', code: 'switched_off' }])
  /* No passing 404: it is not asked again. */
  expect(server.requests.filter((request) => request.path.endsWith(`_${ACCOUNT}`))).toHaveLength(1)
  await amojo.connect({ account_id: ACCOUNT })
  expect(await amojo.disconnect({ account_id: ACCOUNT })).toBe(true)

  const off = createAmojo({ channelId: CHANNEL.id, channelSecret: CHANNEL.secret, fetch: server.fetch })
  expect((await refusalOf(off.connect({ account_id: ACCOUNT }))).kind).toBe('writes_off')
})

test('a sender the client has shut out and incoming messages closed for payment are told apart', async () => {
  const told = (status: number, body: object) => {
    const amojo = createAmojo({
      channelId: CHANNEL.id,
      channelSecret: CHANNEL.secret,
      fetch: async () => new Response(JSON.stringify(body), { status }),
      writes: 'on',
    })
    return refusalOf(amojo.scope(`${CHANNEL.id}_${ACCOUNT}`).send(message))
  }
  expect(await told(403, { message: 'sender blocked by receiver' })).toMatchObject({
    kind: 'forbidden',
    faults: [{ path: 'receiver', code: 'blocked_sender' }],
  })
  expect((await told(402, { error_type: 'PAYMENT_ERROR', error_code: 402 })).kind).toBe('not_paid')
})

const hook = JSON.stringify({
  account_id: ACCOUNT,
  time: 1639572261,
  action: {
    reaction: {
      msgid: 'x',
      user: { id: 'u' },
      conversation: { id: 'a', client_id: 'c-1' },
      type: 'react',
      emoji: '😍',
    },
  },
})
const signatureOf = (body: string) => createHmac('sha1', CHANNEL.secret).update(body).digest('hex')

const written = {
  account_id: ACCOUNT,
  time: 1,
  message: {
    conversation: { id: 'a', client_id: 'c-1' },
    sender: { id: 's' },
    receiver: { id: 'r' },
    timestamp: 1,
    message: { id: 'm', type: 'text', text: 'Hi\u0000there' },
  },
}
const read = (value: unknown) => {
  const body = JSON.stringify(value)
  return readHook(body, signatureOf(body), CHANNEL.secret)
}

test('a message and «is typing» are read, and a hook that cannot be read says which field', () => {
  const one = read(written)
  expect(one?.kind === 'message' && one.message.message.text).toBe('Hithere')
  const typing = { user: { id: 'u' }, conversation: { id: 'a' }, expired_at: 5 }
  const two = read({ account_id: ACCOUNT, time: 1, action: { typing } })
  expect(two?.kind === 'typing' && two.action.typing.expired_at).toBe(5)

  const faulty = { ...written, message: { ...written.message, message: { id: 'm', type: 'text', text: null } } }
  expect(() => read(faulty)).toThrow('message.message.text')
  expect(() => read({ receiver: 'r' })).toThrow('unknown_hook')
  expect(() => readHook('no json', signatureOf('no json'), CHANNEL.secret)).toThrow('not_json')
})

test('a hook is read only when its signature is that of the very bytes', () => {
  const reaction = readHook(new TextEncoder().encode(hook), signatureOf(hook), CHANNEL.secret)
  expect(reaction?.kind === 'reaction' && reaction.action.reaction.emoji).toBe('😍')
  /* amo's Russian example signs the body without the blanks at its ends. */
  expect(readHook(`${hook}\n`, signatureOf(hook), CHANNEL.secret)?.kind).toBe('reaction')
  expect(readHook(`${hook}\n`, signatureOf(`${hook}\n`), CHANNEL.secret)?.kind).toBe('reaction')

  const rewritten = JSON.stringify(JSON.parse(hook), null, 2)
  expect(readHook(rewritten, signatureOf(hook), CHANNEL.secret)).toBeNull()
  expect(readHook(hook, null, CHANNEL.secret)).toBeNull()
  expect(readHook(hook, 'zz', CHANNEL.secret)).toBeNull()
})
