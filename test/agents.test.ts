import { afterEach, expect, test } from 'bun:test'

import { type AmoServer, startAmo } from '../src/test/index.ts'
import { clientOf, refusalOf } from './support.ts'

/* AGENTS OF AMMA. */

const servers: AmoServer[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

async function start() {
  const server = await startAmo()
  servers.push(server)
  return clientOf({ fetch: server.fetch })
}

const AGENT = {
  name: 'Helper',
  description: 'Answers about delivery',
  system_prompt: 'Be short.',
  mcp: { url: 'https://example.com/mcp', headers: { authorization: 'Bearer example' } },
} as const

test('an agent is made, read, changed and removed; its headers are never read back', async () => {
  const amo = await start()
  expect(await amo.agents.all()).toEqual([])
  const made = await amo.agents.create(AGENT)
  expect(made.mcp).toMatchObject({ has_headers: true, transport: 'streamable-http' })
  expect(JSON.stringify(made)).not.toContain('Bearer')
  expect(await amo.agents.all()).toMatchObject([{ id: made.id, name: 'Helper' }])
  expect(await amo.agents.update(made.id, { is_active: false })).toMatchObject({ is_active: false, name: 'Helper' })
  expect(await amo.agents.remove(made.id)).toBe(true)
  expect(await amo.agents.remove(made.id)).toBe(false)
  expect(await amo.agents.get(made.id)).toBeNull()
})

test('what amo would refuse or lose is told before the request', async () => {
  const amo = await start()
  const reserved = { ...AGENT, mcp: { url: AGENT.mcp.url, headers: { 'X-User-Id': '1' } } }
  expect((await refusalOf(amo.agents.create(reserved))).kind).toBe('invalid')
  expect((await refusalOf(amo.agents.create({ ...AGENT, mcp: { url: 'http://example.com/mcp' } }))).kind).toBe(
    'invalid',
  )
  /* An empty id would fall out of the path and name the list. */
  expect((await refusalOf(amo.agents.remove(''))).kind).toBe('invalid')
})
