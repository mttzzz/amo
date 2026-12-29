// A server that behaves like amo, with its traps: `startAmo(seed)`.

import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http'

import { parseForm } from './form.ts'
import { htmlPage, problem, type Ctx, type Reply } from './reply.ts'
import { checkPattern, covers, findRoute, isDocumented, withoutSlash, type TrapOn } from './routes.ts'
import { TRAPS, type Trap, type TrapName, type TrapSettings } from './traps.ts'
import type { World } from './types.ts'
import { createWorld, type Seed } from './world.ts'

export { TRAPS, type Trap, type TrapName, type TrapSettings } from './traps.ts'
export type { TrapOn } from './routes.ts'
export type * from './types.ts'
export type { FieldInput, Seed, SeedCard, SeedEmbedded, SeedField, SeedPipeline, SeedUnsorted } from './world.ts'

export interface StartOptions extends Seed {
  /** The clock of the account, in seconds. */
  now?: number | (() => number)
  /** A free one by default. */
  port?: number
  /** Above this many requests in a sliding second of real time the answer is 429. */
  perSecond?: number
  /** Keeps connections open between requests, as amo does: then a client may repeat by itself what a closed one lost. */
  keepAlive?: boolean
}

export interface TrapOptions extends TrapSettings {
  /** Everything by default. */
  on?: TrapOn
  /** How many requests it spoils; until taken away by default. */
  times?: number
}

export interface SeenRequest {
  method: string
  path: string
  /** Decoded pairs, in order. */
  query: [string, string][]
  /** Parsed JSON; the text itself when it is not JSON. */
  body: unknown
  /** `null`: nothing has been answered. */
  status: number | null
  /** What amo swallows in silence: unknown parameters, keys of the body, entities that are not there. */
  ignored: string[]
}

export interface AmoServer extends AsyncDisposable {
  readonly origin: string
  /** For a client that keeps its real origin: the request comes here, whatever its host. */
  fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>
  readonly world: World
  readonly requests: SeenRequest[]
  /** When set, only these bearer keys are accepted. */
  keys: string[] | undefined
  /** Makes amo misbehave. The answer takes the trap away. */
  trap: (name: TrapName, options?: TrapOptions) => () => void
  close: () => Promise<void>
}

interface Armed {
  name: TrapName
  on: TrapOn
  left: number
  settings: TrapSettings
}

/** The header `fetch` of the server names the host of the request by. */
const HOST_HEADER = 'x-amo-host'

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

function parsed(text: string, type: string | undefined): { body: unknown; garbled: boolean } {
  if (!text) return { body: undefined, garbled: false }
  if (type?.startsWith('application/x-www-form-urlencoded')) return { body: parseForm(text), garbled: false }
  try {
    return { body: JSON.parse(text), garbled: false }
  } catch {
    return { body: text, garbled: true }
  }
}

function send(request: IncomingMessage, response: ServerResponse, reply: Reply, keepAlive: boolean): void {
  if (reply.drop === 'hang') return
  if (reply.drop === 'close') {
    request.socket.destroy()
    return
  }
  const json = reply.json === undefined ? undefined : JSON.stringify(reply.json)
  const body = Buffer.from(reply.raw ?? json ?? reply.html ?? '')
  const type =
    reply.type ??
    (json !== undefined
      ? `application/${reply.status < 400 ? 'hal' : 'problem'}+json`
      : reply.html !== undefined
        ? 'text/html; charset=utf-8'
        : undefined)
  // One request a connection, unless asked: a client would repeat in silence what a closed one has lost.
  if (!keepAlive) response.shouldKeepAlive = false
  response.writeHead(reply.status, {
    ...reply.headers,
    ...(type ? { 'content-type': type } : {}),
    // «Nothing found» has no body but says it is a page.
    ...(reply.status === 204 ? { 'content-type': 'text/html; charset=UTF-8' } : { 'content-length': body.length }),
  })
  if (reply.cut) response.write(body.subarray(0, body.length >> 1), () => setImmediate(() => request.socket.destroy()))
  else response.end(reply.status === 204 ? undefined : body)
}

export async function startAmo(options: StartOptions = {}): Promise<AmoServer> {
  const { now = () => Date.now() / 1000, port = 0, perSecond, keepAlive = false, ...seed } = options
  const seconds = () => Math.floor(typeof now === 'function' ? now() : now)
  const world = createWorld(seed, seconds())
  const requests: SeenRequest[] = []
  const traps: Armed[] = []
  const timers = new Set<NodeJS.Timeout>()
  let pending: (() => void)[] = []
  let answered: number[] = []
  let origin = ''
  let keys: string[] | undefined

  function answer(entry: SeenRequest, url: URL, headers: IncomingHttpHeaders, garbled: boolean): Reply {
    if (perSecond !== undefined) {
      const moment = performance.now()
      answered = answered.filter((time) => moment - time < 1000)
      if (answered.length >= perSecond) return problem(429, 'Too Many Requests')
      answered.push(moment)
    }
    const { method } = entry
    let path = withoutSlash(url.pathname)
    // An id of nought falls out of the path: `GET /leads/0` is the list.
    if (method === 'GET') path = path.replace(/^(?<list>\/api\/v4\/(?:leads|contacts|companies|tasks))\/0$/, '$<list>')
    const found = findRoute(method, path)
    const ctx: Ctx = {
      world,
      params: found?.params ?? [],
      path,
      query: url.searchParams,
      body: entry.body,
      now: seconds(),
      origin: url.origin,
      ignore: (what) => entry.ignored.push(what),
      noFilters: false,
      firstPage: false,
      renamed: traps.some((trap) => trap.name === 'renamed'),
    }
    const handle = (): Reply => {
      const key = /^Bearer (?<key>.+)$/.exec(headers.authorization ?? '')?.groups?.key
      const known = key !== undefined && (!keys || keys.includes(key))
      // amo's own page addresses answer only to what looks like its page, and every refusal is a page.
      if (/^\/(?:ajax|private)\//.test(path)) {
        if (headers['x-requested-with'] !== 'XMLHttpRequest') return htmlPage(403)
        if (!known) return htmlPage(401)
        return found ? found.route.handler(ctx) : htmlPage(404)
      }
      if (!known) return problem(401, 'Invalid user name or password')
      if (!found && isDocumented(method, path)) {
        // A gap of ours must not pass for an answer of amo.
        console.error(`The test server of @mttzzz/amo does not know ${method} ${path} yet`)
        return problem(501, `The test server does not know ${method} ${path} yet`)
      }
      if (!found) return problem(404, `Cannot ${method} https://${url.host}${url.pathname.replace('/api/v4', '')}!`)
      if (garbled) return problem(400, 'Invalid request data')
      return found.route.handler(ctx)
    }
    let done: Reply | undefined
    const work = () => (done ??= handle())
    for (const armed of traps) {
      if (armed.left === 0 || !covers(armed.on, method, path, found?.route)) continue
      const trap: Trap = TRAPS[armed.name]
      const later = () => pending.push(work)
      const reply = trap.answer({ ctx, method, work, later, settings: armed.settings })
      if (!reply) continue
      armed.left -= 1
      return reply
    }
    return work()
  }

  async function serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const text = await readBody(request)
    const host = request.headers[HOST_HEADER]
    const url = new URL(request.url!, typeof host === 'string' ? host : `http://${request.headers.host}`)
    const { body, garbled } = parsed(text, request.headers['content-type'])
    const entry: SeenRequest = {
      method: request.method!,
      path: url.pathname,
      query: [...url.searchParams],
      body,
      status: null,
      ignored: [],
    }
    requests.push(entry)

    const due = pending
    pending = []
    let reply: Reply
    try {
      reply = answer(entry, url, request.headers, garbled)
      for (const work of due) work()
    } catch (error) {
      // A fault of the test server itself must be seen, not read as a fault of amo.
      console.error(error)
      reply = problem(500, `The test server failed: ${String(error)}`)
    }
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
  origin = `http://127.0.0.1:${address.port}`

  async function close(): Promise<void> {
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
    server.closeAllConnections()
    const closed = Promise.withResolvers<void>()
    server.close(() => closed.resolve())
    await closed.promise
  }

  return {
    origin,
    world,
    requests,
    get keys() {
      return keys
    },
    set keys(value) {
      keys = value
    },
    fetch: async (input, init) => {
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
    trap: (name, { on = '*', times, ...settings } = {}) => {
      if (!Object.hasOwn(TRAPS, name)) throw new Error(`no trap '${name}'`)
      checkPattern(on)
      if (times !== undefined && !(Number.isInteger(times) && times > 0)) throw new Error(`times: ${times}`)
      const armed = { name, on, left: times ?? Number.POSITIVE_INFINITY, settings }
      traps.push(armed)
      return () => {
        const place = traps.indexOf(armed)
        if (place >= 0) traps.splice(place, 1)
      }
    },
    close,
    [Symbol.asyncDispose]: close,
  }
}
