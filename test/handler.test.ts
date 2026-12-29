import { expect, test } from 'bun:test'

import { createAmo } from '../src/index.ts'
import { createAmoHandler } from '../src/test/index.ts'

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
