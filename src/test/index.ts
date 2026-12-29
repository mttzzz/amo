// A server that behaves like amo, with its traps: `startAmo(seed)`, or `createAmoHandler(seed)` without a port.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'

import { type Account, type AccountInside, type AccountOptions, createAccount } from './amo.ts'
import type { Reply } from './reply.ts'

export { keyMark } from './amo.ts'
export type { Account, AccountOptions, SeenRequest, TrapOptions } from './amo.ts'
export type { Change } from './watch.ts'
export { TRAPS, type Trap, type TrapName, type TrapSettings } from './traps.ts'
export type { TrapOn } from './routes.ts'
export type { SignIn, SignInSettings } from './sign-in.ts'
export type * from './types.ts'
export type { SeedDrive, SeedFile } from './drive.ts'
export type { Seed, SeedCard, SeedEmbedded, SeedField, SeedFieldValue, SeedPipeline, SeedUnsorted } from './world.ts'

export interface StartOptions extends AccountOptions {
  /** A free one by default. */
  port?: number
  /** Keeps connections open between requests, as amo does: then a client may repeat by itself what a closed one lost. */
  keepAlive?: boolean
}

export interface AmoServer extends Account, AsyncDisposable {
  readonly origin: string
  /** For a client that keeps its real origin: the request comes here, whatever its host. */
  fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>
  close: () => Promise<void>
}

export interface AmoHandler extends Account {
  /**
   * Answers a request as amo does, for a program that has a server of its own. `null`: this is no address the test server
   * knows. What breaks a connection cannot be shown without one: then the promise is rejected (`no_answer`, `lost_answer`) or
   * waits for the signal of the request (`hang`).
   */
  handle: (request: Request) => Promise<Response | null>
}

/** The header `fetch` of the server names the host of the request by. */
const HOST_HEADER = 'x-amo-host'

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks)
}

function bodyOf(reply: Reply): { body: Buffer; headers: Record<string, string> } {
  const json = reply.json === undefined ? undefined : JSON.stringify(reply.json)
  const body = reply.bytes ? Buffer.from(reply.bytes) : Buffer.from(reply.raw ?? json ?? reply.html ?? '')
  const type =
    reply.type ??
    (json !== undefined
      ? `application/${reply.status < 400 ? 'hal' : 'problem'}+json`
      : reply.html !== undefined || reply.status === 204
        ? // «Nothing found» has no body but says it is a page.
          'text/html; charset=UTF-8'
        : undefined)
  return { body, headers: { ...reply.headers, ...(type !== undefined && { 'content-type': type }) } }
}

function send(request: IncomingMessage, response: ServerResponse, reply: Reply, keepAlive: boolean): void {
  if (reply.drop === 'hang') return
  if (reply.drop === 'close') {
    request.socket.destroy()
    return
  }
  const { body, headers } = bodyOf(reply)
  // One request a connection, unless asked: a client would repeat in silence what a closed one has lost.
  if (!keepAlive) response.shouldKeepAlive = false
  response.writeHead(reply.status, reply.status === 204 ? headers : { ...headers, 'content-length': body.length })
  if (reply.cut) response.write(body.subarray(0, body.length >> 1), () => setImmediate(() => request.socket.destroy()))
  else response.end(reply.status === 204 ? undefined : body)
}

/** The account without its inner side, its changing parts still read live. */
const shown = (account: AccountInside): Account => ({
  get world() {
    return account.world
  },
  get signIn() {
    return account.signIn
  },
  get keys() {
    return account.keys
  },
  set keys(value) {
    account.keys = value
  },
  requests: account.requests,
  trap: account.trap,
  onChange: account.onChange,
  reset: account.reset,
})

/** The test server on a free port of 127.0.0.1, in Bun or Node. Node strips no types inside `node_modules`: there the
 *  package is loaded with `node --import tsx` or bundled into the build. */
export async function startAmo(options: StartOptions = {}): Promise<AmoServer> {
  const { port = 0, keepAlive = false, ...rest } = options
  const account = createAccount(rest)
  const timers = new Set<NodeJS.Timeout>()

  async function serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const raw = await readBody(request)
    const { [HOST_HEADER]: host } = request.headers
    const url = new URL(request.url!, typeof host === 'string' ? host : `http://${request.headers.host}`)
    const { entry, reply } = account.receive({ method: request.method!, url, headers: request.headers, raw })
    const deliver = () => {
      if (!reply.drop) entry.status = reply.status
      send(request, response, reply, keepAlive)
    }
    if (!reply.delay) deliver()
    else {
      const timer = setTimeout(() => {
        timers.delete(timer)
        deliver()
      }, reply.delay)
      timers.add(timer)
    }
  }

  const server = createServer((request, response) => {
    serve(request, response).catch(() => request.socket.destroy())
  })
  const listening = Promise.withResolvers<void>()
  server.once('error', listening.reject)
  server.listen(port, '127.0.0.1', listening.resolve)
  await listening.promise
  const address = server.address()
  if (typeof address !== 'object' || !address) throw new Error('the test server has no port')
  const origin = `http://127.0.0.1:${address.port}`
  // Drive is served here too.
  const homeDrive = (drive_url: string | undefined) => {
    if (drive_url === undefined) account.world.account.drive_url = origin
  }
  homeDrive(options.account?.drive_url)

  async function close(): Promise<void> {
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
    server.closeAllConnections()
    const closed = Promise.withResolvers<void>()
    server.close(() => closed.resolve())
    await closed.promise
  }

  return Object.assign(shown(account), {
    origin,
    reset(seed: Parameters<Account['reset']>[0]) {
      account.reset(seed)
      homeDrive((seed ?? options).account?.drive_url)
    },
    async fetch(input: string | URL | Request, init?: RequestInit) {
      const request = new Request(input, init)
      const url = new URL(request.url)
      const headers = new Headers(request.headers)
      headers.set(HOST_HEADER, url.origin)
      // What else the caller asks of `fetch` (`keepalive`, say) holds here too.
      return fetch(new URL(url.pathname + url.search, origin), {
        /* A port may have belonged to an earlier server: a connection left over from it would be broken. */
        ...(!keepAlive && { keepalive: false }),
        ...init,
        method: request.method,
        headers,
        body: request.body ? await request.arrayBuffer() : undefined,
        signal: init?.signal ?? request.signal,
      })
    },
    close,
    [Symbol.asyncDispose]: close,
  })
}

export function createAmoHandler(options: AccountOptions = {}): AmoHandler {
  const account = createAccount(options)
  return Object.assign(shown(account), {
    async handle(request: Request): Promise<Response | null> {
      const { method, signal } = request
      const url = new URL(request.url)
      if (!account.knows(method, url)) return null
      const raw = Buffer.from(await request.arrayBuffer())
      const { entry, reply } = account.receive({ method, url, headers: Object.fromEntries(request.headers), raw })
      if (reply.delay) await sleep(reply.delay, undefined, { signal })
      if (reply.drop === 'close') throw new TypeError('the test server has closed the connection')
      if (reply.drop === 'hang') {
        /* A signal that has fired will not fire again. */
        signal.throwIfAborted()
        const { promise, reject } = Promise.withResolvers<never>()
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        return promise
      }
      entry.status = reply.status
      const { body, headers } = bodyOf(reply)
      if (reply.status === 204) return new Response(null, { status: 204, headers })
      if (!reply.cut) return new Response(new Uint8Array(body), { status: reply.status, headers })
      const half = new ReadableStream({
        start(stream) {
          stream.enqueue(body.subarray(0, body.length >> 1))
        },
        pull: (stream) => stream.error(new TypeError('the test server has closed the connection')),
      })
      return new Response(half, { status: reply.status, headers })
    },
  })
}
