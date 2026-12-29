import { expect, test } from 'bun:test'

import { createAmo } from '../src/index.ts'
import { type Change, createAmoHandler } from '../src/test/index.ts'

/* THE TEST SERVER WITHOUT A PORT: for an emulator that serves amo's page beside its own things. */

const HOME = 'https://example.amocrm.ru'
const ask = (path: string, init?: RequestInit) => new Request(`${HOME}${path}`, init)
const KEY = { headers: { authorization: 'Bearer key' } }

test('it answers what amo has, and leaves the rest to its host', async () => {
  const amo = createAmoHandler({ leads: [{ id: 1001, name: 'Deal' }] })
  const answer = await amo.handle(ask('/api/v4/leads/1001', KEY))
  expect(answer?.status).toBe(200)
  expect(answer?.headers.get('content-type')).toBe('application/hal+json')
  expect(await answer?.json()).toMatchObject({ id: 1001, name: 'Deal' })
  expect((await amo.handle(ask('/api/v4/leads/1', KEY)))?.status).toBe(204)
  expect(await amo.handle(ask('/leads/detail/1001'))).toBeNull()
  expect(await amo.handle(ask('/ajax/v1/nobody/knows', KEY))).toBeNull()
  expect(amo.requests.map(({ status }) => status)).toEqual([200, 204])
})

test('a request without a key is refused, unless it comes from the page', async () => {
  const outside = createAmoHandler()
  expect((await outside.handle(ask('/api/v4/account')))?.status).toBe(401)
  const page = createAmoHandler({ page: true, users: [{ id: 7, name: 'Employee' }] })
  expect(await (await page.handle(ask('/api/v4/account')))?.json()).toMatchObject({ current_user_id: 7 })
  const own = { headers: { 'x-requested-with': 'XMLHttpRequest' } }
  expect((await page.handle(ask('/ajax/v4/help/limits', own)))?.status).toBe(200)
  page.keys = ['key-1']
  expect((await page.handle(ask('/api/v4/account', KEY)))?.status).toBe(401)
})

test('another account takes the place of the first, with nothing left of it', async () => {
  const amo = createAmoHandler({ leads: [{ id: 1001, name: 'Deal' }] })
  amo.trap('unavailable')
  amo.keys = ['key-1']
  await amo.handle(ask('/api/v4/leads', KEY))
  amo.reset({ leads: [{ id: 2002, name: 'Other' }] })
  expect(amo.requests).toEqual([])
  expect(amo.keys).toBeUndefined()
  expect([...amo.world.leads.keys()]).toEqual([2002])
  expect((await amo.handle(ask('/api/v4/leads/2002', KEY)))?.status).toBe(200)
  amo.world.leads.clear()
  amo.reset()
  expect([...amo.world.leads.keys()]).toEqual([1001])
})

test('a broken connection is a rejection, a silence lasts until the caller gives up', async () => {
  const amo = createAmoHandler({ leads: [{ id: 1001, name: 'Deal' }] })
  amo.trap('lost_answer', { times: 1 })
  const save = ask('/api/v4/leads', { ...KEY, method: 'POST', body: '[{"name":"New"}]' })
  expect(await amo.handle(save).catch((error: unknown) => error)).toBeInstanceOf(TypeError)
  expect(amo.world.leads.size).toBe(2)
  amo.trap('hang', { times: 1 })
  const waiting = amo.handle(ask('/api/v4/leads', { ...KEY, signal: AbortSignal.timeout(30) }))
  expect(await waiting.catch((error: Error) => error.name)).toBe('TimeoutError')
  amo.trap('cut_off', { times: 1 })
  const cut = await amo.handle(ask('/api/v4/leads', KEY))
  expect(cut?.status).toBe(200)
  expect(await cut?.text().catch((error: unknown) => error)).toBeInstanceOf(TypeError)
})

test('the client talks to it as to amo', async () => {
  const handler = createAmoHandler({ leads: [{ id: 1001, name: 'Deal' }] })
  const amo = createAmo({
    origin: HOME,
    tokens: { get: () => 'key' },
    writes: 'on',
    async fetch(url, init) {
      const answer = await handler.handle(new Request(url, init))
      if (!answer) throw new Error(`no such address: ${url}`)
      return answer
    },
  })
  await amo.leads.update(1001, { price: 5 })
  expect(await amo.leads.get(1001)).toMatchObject({ price: 5 })
})

test('whoever listens hears what each write has changed, and nothing of the rest', async () => {
  const amo = createAmoHandler({
    page: true,
    fields: { leads: [{ id: 501, name: 'Text', type: 'text' }] },
    leads: [{ id: 1001, name: 'Deal', price: 5 }],
  })
  const heard: Change[] = []
  const stop = amo.onChange((change) => heard.push(change))
  const send = (method: string, path: string, body: unknown) =>
    amo.handle(ask(path, { method, body: JSON.stringify(body) }))
  await amo.handle(ask('/api/v4/leads'))
  await send('PATCH', '/api/v4/leads/1001', { price: 5 })
  await send('PATCH', '/api/v4/leads/1001', {
    price: 7,
    custom_fields_values: [{ field_id: 501, values: [{ value: 'x' }] }],
  })
  await send('PATCH', '/api/v4/leads/1001', { price: 'nonsense' })
  await send('POST', '/api/v4/leads/1001/notes', [{ note_type: 'common', params: { text: 'x' } }])
  const form = { method: 'POST', body: new URLSearchParams([['ID[]', '1001']]) }
  await amo.handle(ask('/ajax/leads/multiple/delete/', { ...form, headers: { 'x-requested-with': 'XMLHttpRequest' } }))
  expect(heard.slice(0, 3)).toMatchObject([
    { entity: 'leads', id: 1001, action: 'update', fields: ['price', 'custom_fields_values:501'] },
    { entity: 'notes', action: 'add', parent: { entity: 'leads', id: 1001 } },
    { entity: 'leads', id: 1001, action: 'delete', fields: [] },
  ])
  stop()
  const count = heard.length
  await send('POST', '/api/v4/leads', [{ name: 'New' }])
  expect(heard).toHaveLength(count)
})

test('a write that was accepted and is done during a read is heard then', async () => {
  const amo = createAmoHandler({ page: true, leads: [{ id: 1001, price: 5 }] })
  const heard: Change[] = []
  amo.onChange((change) => heard.push(change))
  amo.trap('accepted_202', { done: 'later', times: 1 })
  await amo.handle(ask('/api/v4/leads/1001', { method: 'PATCH', body: '{"price":7}' }))
  expect(heard).toEqual([])
  await amo.handle(ask('/api/v4/account'))
  expect(heard).toMatchObject([{ entity: 'leads', id: 1001, action: 'update', fields: ['price'] }])
})

test('the way into the bin and out of it is heard, a removal for good too, and nothing of what stays in the bin', async () => {
  const amo = createAmoHandler({
    page: true,
    leads: [{ id: 1001 }],
    tasks: [{ id: 7, text: 'Call', complete_till: 1_800_000_000 }],
  })
  const heard: Change[] = []
  amo.onChange((change) => heard.push(change))
  const press = (path: string, name: string, id: number) =>
    amo.handle(
      ask(path, {
        method: 'POST',
        body: new URLSearchParams([[name, `${id}`]]),
        headers: { 'x-requested-with': 'XMLHttpRequest' },
      }),
    )
  await press('/ajax/leads/multiple/delete/', 'ID[]', 1001)
  await press('/ajax/todo/multiple/delete', 'ID[]', 7)
  await press('/ajax/restore/leads', 'IDS[]', 1001)
  expect(heard).toMatchObject([
    { entity: 'leads', id: 1001, action: 'delete', fields: [] },
    { entity: 'tasks', id: 7, action: 'delete', fields: [] },
    { entity: 'leads', id: 1001, action: 'restore' },
  ])
})

test('a silence ends at once for a caller who has given up already', async () => {
  const amo = createAmoHandler()
  amo.trap('hang')
  const given = new Error('given up')
  const asked = amo.handle(ask('/api/v4/leads', { ...KEY, signal: AbortSignal.abort(given) }))
  expect(await asked.catch((error: unknown) => error)).toBe(given)
})

test('the access key of a step dies when its refresh key is exchanged', async () => {
  const amo = createAmoHandler()
  const { clientId, clientSecret, redirectUri } = amo.signIn
  const exchange = async (grant: Record<string, unknown>) => {
    const body = JSON.stringify({
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      ...grant,
    })
    const answer = await amo.handle(ask('/oauth2/access_token', { method: 'POST', body }))
    return (await answer!.json()) as { access_token: string; refresh_token: string }
  }
  const opens = async (key: string) =>
    (await amo.handle(ask('/api/v4/account', { headers: { authorization: `Bearer ${key}` } })))?.status
  const first = await exchange({ grant_type: 'authorization_code', code: amo.signIn.install().get('code') })
  expect(await opens(first.access_token)).toBe(200)
  const second = await exchange({ grant_type: 'refresh_token', refresh_token: first.refresh_token })
  expect(await opens(first.access_token)).toBe(401)
  expect(await opens(second.access_token)).toBe(200)
})
