import { afterEach, expect, setSystemTime, test } from 'bun:test'

import { AmoError, createAmo, createBudget, isAmoError } from '../src/index.ts'
import {
  createMemoryStore,
  createOAuth,
  createTokens,
  deathOf,
  type KeyStore,
  type LockedKeys,
  originOf,
} from '../src/oauth/index.ts'
import { type AmoServer, startAmo, type StartOptions } from '../src/test/index.ts'

/* SIGNING IN AN INTEGRATION AND KEEPING ITS KEYS. */

const HOME = 'https://example.amocrm.ru'
const servers: AmoServer[] = []
afterEach(async () => {
  setSystemTime()
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

async function start(options: StartOptions = {}) {
  const server = await startAmo({ leads: [{ id: 1001, name: 'Deal' }], ...options })
  servers.push(server)
  const { clientId, clientSecret, redirectUri } = server.signIn
  const oauth = createOAuth({ clientId, clientSecret, redirectUri, fetch: server.fetch })
  const exchanges = () => server.requests.filter(({ path }) => path === '/oauth2/access_token').length
  return { server, oauth, exchanges }
}

async function installed(options?: StartOptions) {
  const all = await start(options)
  const given = all.oauth.readInstalled(all.server.signIn.install())
  if (!given) throw new Error('no installation')
  return { ...all, pair: await all.oauth.exchangeCode(given.origin, given.code) }
}

/** The same store with a row that does something else. */
const changed = (store: KeyStore, more: Partial<LockedKeys>): KeyStore => ({
  read: store.read,
  alone: (work) => store.alone((row) => work({ ...row, ...more })),
})

const refusalOf = async (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => {
      throw new Error('it was not refused')
    },
    (error: unknown) => error,
  )

test('an installation brings a pair of keys that opens the account', async () => {
  const { server, oauth, pair } = await installed()
  expect(pair).toMatchObject({ origin: HOME, account_id: 1, user_id: 1, api_domain: 'api-a.amocrm.ru' })
  expect(pair.scopes).toContain('crm')
  expect(pair.expires_at - Date.now() / 1000).toBeWithin(86_390, 86_401)
  const amo = createAmo({ origin: pair.origin, tokens: { get: () => pair.access_token }, fetch: server.fetch })
  expect(await amo.leads.get(1001)).toMatchObject({ id: 1001 })
  const [first, second] = [server.signIn.install(), server.signIn.install()].map((query) => query.get('code') ?? '')
  const again = await refusalOf(oauth.exchangeCode(HOME, first ?? ''))
  expect(again).toMatchObject({
    kind: 'invalid',
    faults: [{ path: 'hint', code: 'Authorization code has been revoked' }],
  })
  expect((await oauth.exchangeCode(HOME, second ?? '')).account_id).toBe(1)
})

test('the secret is sent to an account of amo only', async () => {
  const { server, oauth } = await start()
  const query = (more: Record<string, string>) => {
    const all = server.signIn.install('state-1')
    for (const [key, value] of Object.entries(more)) all.set(key, value)
    return all
  }
  expect(oauth.readInstalled(query({}))).toMatchObject({ origin: HOME, state: 'state-1' })
  expect(oauth.readInstalled(server.signIn.install())?.state).toBeNull()
  for (const referer of [
    'example.com',
    'amocrm.ru.example.com',
    'example.amocrm.ru/x',
    'a.b.amocrm.ru',
    'example.amocrm.ru\n',
    '',
  ])
    expect(oauth.readInstalled(query({ referer }))).toBeNull()
  expect(oauth.readInstalled(query({ client_id: 'another' }))).toBeNull()
  expect(oauth.readInstalled(new URLSearchParams({ error: 'access_denied', referer: 'example.amocrm.ru' }))).toBeNull()
  expect(originOf('Example.Kommo.com')).toBe('https://example.kommo.com')
  for (const origin of ['https://example.com', 'http://example.amocrm.ru', 'https://example.amocrm.ru/x'])
    expect(await refusalOf(oauth.exchangeCode(origin, 'code'))).toBeInstanceOf(TypeError)
  expect(server.requests).toEqual([])
})

test('a lost answer of a refresh is asked for again and loses nothing; of a code it is not known what became', async () => {
  const { server, oauth, pair, exchanges } = await installed()
  server.trap('lost_answer', { on: 'POST /oauth2/access_token', times: 1 })
  const next = await oauth.refresh(HOME, pair.refresh_token)
  expect(exchanges()).toBe(3)
  expect(next.access_token).not.toBe(pair.access_token)
  expect((await oauth.refresh(HOME, next.refresh_token)).account_id).toBe(1)
  const code = String(server.signIn.install().get('code'))
  server.trap('lost_answer', { on: 'POST /oauth2/access_token', times: 1 })
  expect(await refusalOf(oauth.exchangeCode(HOME, code))).toMatchObject({ kind: 'unknown_outcome' })
})

test('a spent key works for half an hour; after that the newer pair is somewhere else', async () => {
  const { oauth, pair } = await installed()
  const now = Date.now()
  const next = await oauth.refresh(HOME, pair.refresh_token)
  setSystemTime(now + 29 * 60_000)
  expect((await oauth.refresh(HOME, pair.refresh_token)).account_id).toBe(1)
  setSystemTime(now + 45 * 60_000)
  expect(deathOf(await refusalOf(oauth.refresh(HOME, pair.refresh_token)))).toBe('outrun')
  expect((await oauth.refresh(HOME, next.refresh_token)).account_id).toBe(1)
})

test('of a dead key amo tells why; every other refusal is not about the key', async () => {
  const { server, oauth, pair } = await installed()
  const second = await oauth.refresh(HOME, pair.refresh_token)
  await oauth.refresh(HOME, second.refresh_token)
  expect(deathOf(await refusalOf(oauth.refresh(HOME, pair.refresh_token)))).toBe('outrun')
  expect(deathOf(await refusalOf(oauth.refresh(HOME, 'nonsense')))).toBe('broken')
  /* A row that has lost its key. */
  expect(deathOf(await refusalOf(oauth.refresh(HOME, undefined as never)))).toBe('broken')
  const stranger = createOAuth({ ...server.signIn, clientId: 'another', fetch: server.fetch })
  expect(deathOf(await refusalOf(stranger.refresh(HOME, second.refresh_token)))).toBeNull()
  const elsewhere = createOAuth({ ...server.signIn, redirectUri: 'https://example.com/x', fetch: server.fetch })
  expect(await refusalOf(elsewhere.refresh(HOME, second.refresh_token))).toMatchObject({
    kind: 'unauthorized',
    faults: [],
  })
  server.signIn.remove()
  expect(deathOf(await refusalOf(oauth.refresh(HOME, second.refresh_token)))).toBe('removed')
})

test('ten requests over a dead key exchange it once, in all programs together', async () => {
  const { server, oauth, pair, exchanges } = await installed()
  const store = createMemoryStore({ ...pair, access_token: 'dead' })
  const budget = createBudget({ perSecond: 1000 })
  const clients = [1, 2].map(() =>
    createAmo({ origin: HOME, tokens: createTokens({ oauth, store, writes: 'on' }), budget, fetch: server.fetch }),
  )
  const leads = await Promise.all([1, 2, 3, 4, 5].flatMap(() => clients.map((amo) => amo.leads.get(1001))))
  expect(leads.map((lead) => lead?.id)).toEqual(Array(10).fill(1001))
  expect(exchanges()).toBe(2)
})

test('a program stopped between the exchange and the write leaves nothing broken behind', async () => {
  const { oauth, pair } = await installed()
  const store = createMemoryStore(pair)
  const stopped = changed(store, { save: () => Promise.reject(new Error('stopped')) })
  expect(await refusalOf(createTokens({ oauth, store: stopped, writes: 'on' }).refresh())).toMatchObject({
    message: 'stopped',
  })
  const key = await createTokens({ oauth, store, writes: 'on' }).refresh()
  expect(key).toBeString()
  expect(store.ended).toBeNull()
  expect((await store.read())?.access_token).toBe(key ?? '')
})

test('the nightly exchange renews a good key, and tells the store of a removal', async () => {
  const { server, oauth, pair } = await installed()
  const store = createMemoryStore(pair)
  const tokens = createTokens({ oauth, store, writes: 'on' })
  const key = await tokens.refresh()
  expect(key).not.toBe(pair.access_token)
  expect(await tokens.get()).toEqual({ key: key ?? '', origin: HOME })
  server.signIn.remove()
  expect(await tokens.refresh()).toBeNull()
  expect(store.ended).toBe('removed')
  expect(isAmoError(await refusalOf(Promise.resolve(tokens.get())), 'unauthorized')).toBe(true)
  expect(await tokens.refresh()).toBeNull()
})

test('nobody is removed because amo is silent, refuses the integration or does not let our address in', async () => {
  const { server, oauth, pair } = await installed()
  const store = createMemoryStore(pair)
  const tokens = createTokens({ oauth, store, writes: 'on' })
  for (const trap of ['unavailable', 'ip_refused'] as const) {
    const free = server.trap(trap, { on: 'POST /oauth2/access_token' })
    expect(isAmoError(await refusalOf(tokens.refresh()))).toBe(true)
    free()
  }
  const wrong = createOAuth({ ...server.signIn, clientId: 'another', fetch: server.fetch })
  expect(isAmoError(await refusalOf(createTokens({ oauth: wrong, store, writes: 'on' }).refresh()))).toBe(true)
  expect(store.ended).toBeNull()
  expect(await tokens.refresh()).toBeString()
}, 30_000)

test('an account that has moved, or is looked for in the wrong zone, is found and not called removed', async () => {
  const { server, oauth, pair } = await installed()
  const store = createMemoryStore(pair)
  const tokens = createTokens({ oauth, store, writes: 'on' })
  /* There amo says «revoked» of a key that is alive at home. */
  await store.move('https://example.kommo.com')
  expect(await tokens.refresh()).toBeString()
  expect((await store.read())?.origin).toBe(HOME)
  const free = server.trap('renamed')
  await store.move('https://old.amocrm.ru')
  expect(await tokens.refresh()).toBeString()
  expect((await store.read())?.origin).toBe('https://renamed.amocrm.ru')
  free()
})

test('a client follows its account to a new address, and the row knows it from then on', async () => {
  const { server, oauth, pair } = await installed()
  const store = createMemoryStore(pair)
  const amo = createAmo({
    origin: HOME,
    tokens: createTokens({ oauth, store, writes: 'on' }),
    fetch: server.fetch,
    writes: 'on',
  })
  server.trap('renamed')
  await amo.leads.update(1001, { name: 'Moved' })
  expect(server.world.leads.get(1001)?.name).toBe('Moved')
  expect((await store.read())?.origin).toBe('https://renamed.amocrm.ru')
  const asked = server.requests.length
  expect((await amo.with({ priority: 'low' }).leads.get(1001))?.name).toBe('Moved')
  expect(server.requests.length - asked).toBe(1)
  /* A copy of production writes nothing down. */
  const other = createMemoryStore(pair)
  const copy = createAmo({ origin: HOME, tokens: createTokens({ oauth, store: other }), fetch: server.fetch })
  expect(await refusalOf(copy.leads.get(1001))).toMatchObject({ kind: 'moved', movedTo: 'https://renamed.amocrm.ru' })
  expect((await other.read())?.origin).toBe(HOME)
})

test('two programs at night exchange a key once: what is young enough is left alone', async () => {
  const { oauth, pair, exchanges } = await installed()
  const store = createMemoryStore(pair)
  const [one, two] = [createTokens({ oauth, store, writes: 'on' }), createTokens({ oauth, store, writes: 'on' })]
  setSystemTime(Date.now() + 13 * 3_600_000)
  const night = { ifExpiresWithin: 12 * 3600 }
  const key = await one.refresh(night)
  expect(key).not.toBe(pair.access_token)
  expect(await two.refresh(night)).toBe(key)
  expect(exchanges()).toBe(2)
  expect(await two.refresh()).not.toBe(key)
  /* A key that does not say when it ends is exchanged. */
  const current = await store.read()
  const unsaid = createMemoryStore({ ...current!, access_token: 'no-end' })
  expect(await createTokens({ oauth, store: unsaid, writes: 'on' }).refresh(night)).not.toBe('no-end')
})

test('a program stopped after it has found the new address leaves a row that still works', async () => {
  const { oauth, pair } = await installed()
  const store = createMemoryStore({ ...pair, origin: 'https://example.kommo.com' })
  const stopped = changed(store, { save: () => Promise.reject(new Error('stopped')) })
  expect(await refusalOf(createTokens({ oauth, store: stopped, writes: 'on' }).refresh())).toMatchObject({
    message: 'stopped',
  })
  expect(await createTokens({ oauth, store, writes: 'on' }).refresh()).toBeString()
  expect(store.ended).toBeNull()
})

test('what comes of an old pair does not touch the pair of a new installation', async () => {
  const { server, oauth, pair } = await installed()
  const store = createMemoryStore(pair)
  /* A lock that does not hold. */
  const loose: KeyStore = { ...store, alone: (work) => work(store) }
  server.signIn.remove()
  const query = oauth.readInstalled(server.signIn.install())
  const fresh = await oauth.exchangeCode(HOME, query?.code ?? '')
  const slow = {
    ...oauth,
    async refresh(origin: string, key: string) {
      await store.save(fresh)
      return oauth.refresh(origin, key)
    },
  }
  expect(await createTokens({ oauth: slow, store: loose, writes: 'on' }).refresh()).toBe(fresh.access_token)
  expect(store.ended).toBeNull()
  expect(await store.read()).toMatchObject({ refresh_token: fresh.refresh_token })
  /* And the pair of a new installation waits for its turn. */
  const order: string[] = []
  const strict = createTokens({
    oauth,
    store: changed(store, { save: async () => void order.push('saved') }),
    writes: 'on',
  })
  const work = store.alone(async () => void order.push('before'))
  await Promise.all([work, strict.install(fresh)])
  expect(order).toEqual(['before', 'saved'])
})

test('a copy of production exchanges nothing', async () => {
  const { server, oauth, pair, exchanges } = await installed()
  const store = createMemoryStore({ ...pair, access_token: 'dead' })
  const tokens = createTokens({ oauth, store })
  const amo = createAmo({ origin: HOME, tokens, fetch: server.fetch })
  expect(await refusalOf(amo.leads.get(1001))).toMatchObject({ kind: 'unauthorized' })
  expect(await refusalOf(tokens.refresh())).toMatchObject({ kind: 'writes_off' })
  expect(exchanges()).toBe(1)
})

test('a refused exchange is never the answer to the request that needed the key', async () => {
  const { server, oauth, pair } = await installed()
  const kindOf = async (origin: string, exchanger = oauth, refresh_token = pair.refresh_token) => {
    const store = createMemoryStore({ access_token: `${pair.access_token}dead`, refresh_token, origin })
    const tokens = createTokens({ oauth: exchanger, store, writes: 'on' })
    const amo = createAmo({ origin: HOME, tokens, fetch: server.fetch })
    return refusalOf(amo.tasks.get(7))
  }
  /* `tasks.get` answers `null` to a 404 of its own. */
  expect(await kindOf('https://gone.amocrm.ru', oauth, 'unknown')).toMatchObject({ kind: 'moved' })
  const wrong = createOAuth({ ...server.signIn, clientId: 'another', fetch: server.fetch })
  expect(await kindOf(HOME, wrong)).toMatchObject({
    kind: 'unauthorized',
    faults: [{ path: 'hint', code: 'Check the `client_id` parameter' }],
  })
})

test('a deadline of the caller ends his waiting for the exchange, not the exchange', async () => {
  const { server, oauth, pair } = await installed()
  const store = createMemoryStore({ ...pair, access_token: 'dead' })
  const tokens = createTokens({ oauth, store, writes: 'on' })
  const amo = createAmo({ origin: HOME, tokens, fetch: server.fetch })
  server.trap('unavailable', { on: 'POST /oauth2/access_token', times: 1 })
  const hurried = await refusalOf(amo.with({ signal: AbortSignal.timeout(100) }).leads.get(1001))
  expect(hurried).toMatchObject({ name: 'TimeoutError' })
  expect(await amo.leads.get(1001)).toMatchObject({ id: 1001 })
})

test('amo refuses the key and knows it: nobody is removed', async () => {
  const { oauth, pair } = await installed()
  const store = createMemoryStore(pair)
  const refuses = { ...oauth, refresh: () => Promise.reject(new AmoError('unauthorized', { status: 401 })) }
  expect(await refusalOf(createTokens({ oauth: refuses, store, writes: 'on' }).refresh())).toMatchObject({
    kind: 'unavailable',
  })
  const expired = new AmoError('unauthorized', { faults: [{ path: 'hint', code: 'Token has expired' }] })
  const old = { ...oauth, refresh: () => Promise.reject(expired) }
  expect(await createTokens({ oauth: old, store, writes: 'on' }).refresh()).toBeNull()
  expect(store.ended).toBe('expired')
})

test('the refresh key is shown to hosts of amo only', async () => {
  const { server, pair } = await installed()
  const claims = (more: object) =>
    `x.${Buffer.from(JSON.stringify({ account_id: 1, sub: '1', ...more })).toString('base64url')}.x`
  const asked: string[] = []
  const oauth = createOAuth({
    ...server.signIn,
    fetch: async (url, init) => {
      asked.push(url)
      return init.method === 'GET' ? Response.json({ id: 1, domain: 'example.com' }) : server.fetch(url, init)
    },
  })
  const addressBy = (more: object) => oauth.addressOf({ ...pair, access_token: claims(more) })
  for (const more of [{ api_domain: 'api.example.com' }, {}]) {
    /* Nobody to ask is no word about the refresh key: nobody is called removed for it. */
    expect(await refusalOf(addressBy(more))).toMatchObject({ kind: 'unavailable' })
  }
  expect(asked).toEqual([])
  /* Nor does a foreign address become the account's. */
  expect(await refusalOf(addressBy({ api_domain: 'api-a.amocrm.ru' }))).toMatchObject({ kind: 'unavailable' })
  expect(asked).toEqual(['https://api-a.amocrm.ru/oauth2/account/current/subdomain'])
})

test('what amo signs is believed, and nothing else', async () => {
  const { server, oauth } = await start()
  const { signIn } = server
  const removal = signIn.remove()
  expect(await oauth.readRemoved(removal)).toEqual({ account_id: 1 })
  for (const [key, value] of [
    ['account_id', '2'],
    ['account_id', 'x'],
    ['signature', 'ab'],
    ['signature', ''],
  ] as const) {
    const forged = new URLSearchParams(removal)
    forged.set(key, value)
    expect(await oauth.readRemoved(forged)).toBeNull()
  }
  expect(await oauth.readPageToken(signIn.pageToken())).toMatchObject({ account_id: 1, user_id: 1, is_admin: true })
  const now = Date.now() / 1000
  const forgeries = [
    { aud: 'https://example.org' },
    { client_uuid: 'another' },
    { exp: now - 120 },
    { nbf: now + 120 },
    { account_id: 'x' },
  ]
  for (const claims of forgeries) {
    expect(await oauth.readPageToken(signIn.pageToken(claims))).toBeNull()
  }
  expect(await oauth.readPageToken(signIn.pageToken({ exp: now - 30 }))).not.toBeNull()
  /* Who a token is for may be a list. */
  const listed = { aud: ['https://example.org', 'https://example.com'] }
  expect(await oauth.readPageToken(signIn.pageToken(listed))).toMatchObject({ account_id: 1 })
  expect(await oauth.readPageToken(signIn.pageToken({ aud: ['https://example.org'] }))).toBeNull()
  const [header = '', payload = '', signature = ''] = signIn.pageToken().split('.')
  const none = Buffer.from('{"typ":"JWT","alg":"none"}').toString('base64url')
  for (const token of [
    `${none}.${payload}.`,
    `${none}.${payload}.${signature}`,
    `${header}.${payload}`,
    `${signIn.pageToken()}.x`,
    'x',
    '',
    '..',
  ])
    expect(await oauth.readPageToken(token)).toBeNull()
  /* Of a bot another hash: a token of one kind is not good for the other. */
  expect(await oauth.readBotToken(signIn.botToken())).toMatchObject({ entity_id: 1001, entity_type: 2 })
  expect(await oauth.readBotToken(signIn.pageToken())).toBeNull()
  expect(await oauth.readBotToken(signIn.botToken({ client_uuid: 'another' }))).toBeNull()
  expect(await oauth.readPageToken(signIn.botToken())).toBeNull()
})

test('the address of the permission tells the integration and the state', async () => {
  const { server, oauth } = await start()
  const url = new URL(oauth.authUrl({ state: 'a b', mode: 'post_message' }))
  expect(url.origin + url.pathname).toBe('https://www.amocrm.ru/oauth')
  expect(Object.fromEntries(url.searchParams)).toEqual({
    client_id: server.signIn.clientId,
    state: 'a b',
    mode: 'post_message',
  })
  expect(new URL(oauth.authUrl({ state: 's', region: 'kommo.com' })).host).toBe('www.kommo.com')
})
