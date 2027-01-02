// What amo answers, without a port: the state of an account, its traps, and one request after another.

import { createHash } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'

import { parseForm } from '../form.ts'
import { refusedSignature } from './amojo.ts'
import { refusedScope } from './drive.ts'
import { refusedSession } from './private-chats.ts'
import { htmlPage, problem, type Ctx, type Reply } from './reply.ts'
import { checkPattern, covers, findRoute, isDocumented, withoutSlash, type TrapOn } from './routes.ts'
import { createSignIn, isSignIn, type SignIn, type SignInSettings } from './sign-in.ts'
import { TRAPS, type Trap, type TrapName, type TrapSettings } from './traps.ts'
import type { World } from './types.ts'
import { type Change, changesBetween, looksOf } from './watch.ts'
import { createWorld, type Seed } from './world.ts'

export interface AccountOptions extends Seed {
  /** The clock of the account, in seconds. */
  now?: number | (() => number)
  /** Above this many requests in a sliding second of real time the answer is 429. */
  perSecond?: number
  /** The integration whose keys `signIn` gives out. */
  signIn?: SignInSettings
  /** Requests without a key come from amo's own page, with the cookies of `account.current_user_id`. Else they are 401. */
  page?: boolean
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
  /** Which key it came with, never the key: `keyMark(key)` of it. `null`: none. */
  key: string | null
  /** `null`: nothing has been answered. */
  status: number | null
  /** What amo swallows in silence: unknown parameters, keys of the body, entities that are not there. */
  ignored: string[]
}

/** A key by eight signs that tell it from others and give nothing away. */
export const keyMark = (key: string): string => createHash('sha256').update(key).digest('hex').slice(0, 8)
const markOf = (authorization: unknown): string | null =>
  typeof authorization === 'string' ? keyMark(authorization.replace(/^Bearer /u, '')) : null

/** An account of amo that lives in this process. */
export interface Account {
  readonly world: World
  readonly requests: SeenRequest[]
  /** When set, only these bearer keys are accepted. */
  keys: string[] | undefined
  /** Installs and removes the integration, signs what amo signs. Once it has given out a pair, only its keys (and `keys`)
   *  are accepted. */
  readonly signIn: SignIn
  /** Makes amo misbehave. The answer takes the trap away. */
  trap: (name: TrapName, options?: TrapOptions) => () => void
  /** Hears what each request has changed, in order, when its answer is ready. The answer of `onChange` ends it. */
  onChange: (hear: (change: Change) => void) => () => void
  /** Another account in its place, the first one when nothing is said: no traps, no keys, no requests seen. */
  reset: (seed?: Seed) => void
}

export interface Asked {
  method: string
  url: URL
  headers: IncomingHttpHeaders
  raw: Buffer
}

export interface AccountInside extends Account {
  /** The answer, and the record of the request for whoever sends it off. */
  receive: (asked: Asked) => { entry: SeenRequest; reply: Reply }
  /** Whether this server knows the address at all. */
  knows: (method: string, url: URL) => boolean
}

/* A moment as PHP reads the header; what it cannot read it passes over. */
function since(header: string | undefined): number | undefined {
  const moment = header === undefined ? Number.NaN : Date.parse(header)
  return Number.isNaN(moment) ? undefined : Math.floor(moment / 1000)
}

interface Armed {
  name: TrapName
  on: TrapOn
  left: number
  settings: TrapSettings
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

/** `x-context-user-id`: the key of an administrator asks with the rights of that person, so what amo takes from the key it
 *  takes from him. Nought and what is no number are no person; one amo does not know, or a free one, is refused. */
function asPerson(world: World, headers: IncomingHttpHeaders, handle: () => Reply): Reply {
  const id = Number(headers['x-context-user-id'])
  if (!(id > 0)) return handle()
  const user = world.users.get(id)
  if (!user || user.rights.is_free) return problem(401, 'Invalid user name or password')
  const own = world.account.current_user_id
  world.account.current_user_id = id
  try {
    return handle()
  } finally {
    world.account.current_user_id = own
  }
}

export function createAccount(options: AccountOptions = {}): AccountInside {
  const { now = () => Date.now() / 1000, perSecond, signIn: integration = {}, page = false, ...first } = options
  const seconds = () => Math.floor(typeof now === 'function' ? now() : now)
  let world = createWorld(first, seconds())
  let signIn = createSignIn(integration, world)
  const requests: SeenRequest[] = []
  const traps: Armed[] = []
  const listeners = new Set<(change: Change) => void>()
  let pending: (() => void)[] = []
  let answered: number[] = []
  let keys: string[] | undefined

  function answer(entry: SeenRequest, url: URL, headers: IncomingHttpHeaders, garbled: boolean, raw: Buffer): Reply {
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
      modifiedSince: since(headers['if-modified-since']),
      range: headers.range,
      takesGzip: /\bgzip\b/u.test(headers['accept-encoding'] ?? ''),
    }
    const handle = (): Reply => {
      const signedIn = signIn.answer(ctx, method, headers)
      if (signedIn) return signedIn
      const key = /^Bearer (?<key>.+)$/.exec(headers.authorization ?? '')?.groups?.key
      const isOurs = key !== undefined && signIn.knows(key)
      const known = key === undefined ? page : isOurs === true || (keys ? keys.includes(key) : isOurs === undefined)
      // amo's own page addresses answer only to what looks like its page, and every refusal is a page.
      if (/^\/(?:ajax|private)\//.test(path)) {
        if (headers['x-requested-with'] !== 'XMLHttpRequest') return htmlPage(403)
        if (!known) return htmlPage(401)
        const token = signIn.disposable(method, path, key !== undefined)
        if (token) return token
        return found ? found.route.handler(ctx) : htmlPage(404)
      }
      // amo's chat host takes the token of a session, and pictures of people are for whoever has the address.
      if (path.startsWith('/v1/chats/'))
        return refusedSession(world, headers, ctx.now) ?? found?.route.handler(ctx) ?? htmlPage(404)
      if (path.startsWith('/v3/users/')) return found ? found.route.handler(ctx) : htmlPage(404)
      // The chats of amo are another host: no key, a signature.
      if (path.startsWith('/v2/origin/'))
        return refusedSignature(world, method, url.pathname, headers, raw) ?? found?.route.handler(ctx) ?? htmlPage(404)
      // Drive: the addresses of upload parts and the links of files are their own permission.
      if (/^\/(?:upload|download|storage)\//.test(path)) return found ? found.route.handler(ctx) : htmlPage(404)
      const token = headers['x-auth-token']
      const refused = refusedScope(ctx, method, typeof token === 'string' ? token : undefined, known ? key : undefined)
      if (refused) return refused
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
    const work = () => (done ??= asPerson(world, headers, handle))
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

  function receive({ method, url, headers, raw }: Asked): { entry: SeenRequest; reply: Reply } {
    // A part of a file is bytes, whatever its type says.
    const { body, garbled } = url.pathname.startsWith('/upload/')
      ? { body: raw, garbled: false }
      : parsed(raw.toString('utf8'), headers['content-type'])
    const entry: SeenRequest = {
      method,
      path: url.pathname,
      query: [...url.searchParams],
      body,
      key: markOf(headers.authorization),
      status: null,
      ignored: [],
    }
    requests.push(entry)

    const due = pending
    pending = []
    /* A write accepted earlier may be done now, whatever this request is. */
    const before = listeners.size > 0 && (method !== 'GET' || due.length > 0) ? looksOf(world) : undefined
    try {
      const reply = answer(entry, url, headers, garbled, raw)
      for (const work of due) work()
      if (before)
        for (const change of changesBetween(before, looksOf(world), seconds()))
          for (const hear of listeners) hear(change)
      /* The clock of the account, not of the machine: a client may set its own by it. */
      const date = new Date(seconds() * 1000).toUTCString()
      return { entry, reply: { ...reply, headers: { date, ...reply.headers } } }
    } catch (error) {
      // A fault of the test server itself must be seen, not read as a fault of amo.
      console.error(error)
      return { entry, reply: problem(500, `The test server failed: ${String(error)}`) }
    }
  }

  return {
    get world() {
      return world
    },
    get signIn() {
      return signIn
    },
    requests,
    get keys() {
      return keys
    },
    set keys(value) {
      keys = value
    },
    receive,
    knows: (method, url) =>
      isSignIn(method, url.pathname) || findRoute(method, withoutSlash(url.pathname)) !== undefined,
    onChange(hear) {
      listeners.add(hear)
      return () => void listeners.delete(hear)
    },
    reset(seed = first) {
      world = createWorld(seed, seconds())
      signIn = createSignIn(integration, world)
      requests.length = 0
      traps.length = 0
      answered = []
      keys = undefined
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
  }
}
