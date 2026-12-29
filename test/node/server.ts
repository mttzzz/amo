// The traps of the wire, on real sockets: `bun test` runs these cases through server.test.ts, and
// `node test/node/server.ts` runs the same ones in Node.

import assert from 'node:assert/strict'

import { startAmo, type AmoServer } from '../../src/test/index.ts'

const headers = { authorization: 'Bearer key' }

const read = (server: AmoServer) => fetch(`${server.origin}/api/v4/leads`, { headers })

const create = (server: AmoServer) =>
  fetch(`${server.origin}/api/v4/leads`, { method: 'POST', headers, body: '[{"name":"New"}]' })

const start = () => startAmo({ leads: [{ id: 1001, name: 'First' }] })

export const transportCases: Record<string, () => Promise<void>> = {
  async 'no_answer: nothing done, and the caller is not quietly answered by a retry'() {
    await using server = await start()
    await (await read(server)).text()
    server.trap('no_answer', { times: 1 })
    await assert.rejects(read(server))
    server.trap('no_answer', { times: 1 })
    await assert.rejects(create(server))
    assert.equal(server.world.leads.size, 1)
    assert.deepEqual(
      server.requests.map((request) => request.status),
      [200, null, null],
    )
  },

  async 'lost_answer and gateway_timeout: the deal is there although nobody said so'() {
    await using server = await start()
    server.trap('lost_answer', { times: 1 })
    await assert.rejects(create(server))
    assert.equal(server.world.leads.size, 2)
    server.trap('gateway_timeout', { times: 1, wait: 30 })
    const answer = await create(server)
    assert.equal(answer.status, 504)
    assert.match(answer.headers.get('content-type') ?? '', /^text\/html/)
    await answer.text()
    assert.equal(server.world.leads.size, 3)
  },

  async 'cut_off breaks the answer in the middle, broken_json ends it there'() {
    await using server = await start()
    server.trap('cut_off', { times: 1 })
    await assert.rejects(async () => (await read(server)).text())
    server.trap('broken_json', { times: 1 })
    const answer = await read(server)
    assert.equal(answer.status, 200)
    const text = await answer.text()
    assert.ok(text.startsWith('{'))
    assert.throws(() => JSON.parse(text), SyntaxError)
  },

  async 'hang: the deadline of the caller ends the wait, close ends it too'() {
    const server = await start()
    server.trap('hang')
    await assert.rejects(
      server.fetch('https://example.amocrm.ru/api/v4/leads', { headers, signal: AbortSignal.timeout(100) }),
      { name: 'TimeoutError' },
    )
    const waiting = assert.rejects(read(server))
    while (server.requests.length < 2) await new Promise((resolve) => setTimeout(resolve, 5))
    await server.close()
    await waiting
  },
}

if (import.meta.main) {
  for (const [name, run] of Object.entries(transportCases)) {
    await run()
    console.log(`ok ${name}`)
  }
}
