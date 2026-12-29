import type { Budget, Priority } from './budget.ts'
import { AmoError, type AmoErrorKind } from './errors.ts'
import { orGiveUp, sleep } from './time.ts'
import { exchange, type Request, requestOf, TIMEOUT_MS } from './wire.ts'

/** The key of the account. What kind it is and who exchanges it is the project's. */
export interface Tokens {
  /** Asked before every request and once more after a 401: somebody may have changed the key beside us. */
  get: () => Promise<string> | string
  /** amo refuses `stale` and `get` knows no other: exchange it, or `null` when that is not for us. Within one client it is
   *  asked once for a key, however many requests have met the refusal. */
  renew?: (stale: string) => Promise<string | null> | string | null
}

export type AmoFetch = (url: string, init: RequestInit) => Promise<Response>

/** One attempt, for logs and measurements. */
export interface Observation {
  operation: string
  status: number | undefined
  /** `undefined`: it succeeded. `given_up`: the deadline of the caller ended a read. */
  kind: AmoErrorKind | 'given_up' | undefined
  /** From the start of the request to the end of the answer. */
  ms: number
  /** Before that, in the queue of the budget. */
  waitedMs: number
  /** From 1. */
  attempt: number
}

export interface TransportOptions {
  origin: string
  tokens: Tokens
  budget: Budget
  /** The way out. When it throws, `neverSent` of the error says whether a write may be repeated: `true` when not a byte has
   *  left through any of its exits, `false` when one may have carried it. */
  fetch: AmoFetch
  writes: 'on' | 'off'
  priority: Priority
  /** How often a request is tried, 4 by default. A write is repeated only when amo has surely not done it. */
  attempts: number
  /** How long the first, the second... attempt of a read may take, the last one holds for those after it. */
  timeoutsMs?: readonly number[]
  signal?: AbortSignal
  /** Asked with the rights of this person: only the key of an administrator may do so. */
  asUser?: number
  observe?: (observation: Observation) => void
  /** The account itself, when `origin` is another host of amo: there a refused key is tried before anything is said of it. */
  home?: string
  /** The right this host asks of a key. Drive answers 401, not 403, to a key without it: that is `forbidden`, and the key
   *  is not exchanged for it. */
  scope?: string
  /** A host that takes a signature of the request instead of the key (the chats of amo): its headers, made anew for every
   *  attempt. `body` is the text that goes out, empty without one. */
  sign?: (request: { method: string; url: string; body: string }) => Record<string, string>
}

export type Scalar = string | number | boolean

export interface Parts {
  path?: Readonly<Record<string, string | number>>
  query?: Readonly<Record<string, Scalar | readonly Scalar[] | undefined>>
  body?: unknown
  /** Beside the library's own, never instead of them: `if-modified-since`. */
  headers?: Readonly<Record<string, string>>
  /** A form instead of JSON: amo's own page speaks so. */
  form?: Readonly<Record<string, Scalar | readonly Scalar[]>>
  /** Bytes sent as they are: a part of a file. */
  raw?: Uint8Array<ArrayBuffer>
  /** A whole address amo has given (a part of an upload, a download link): sent as it is and without the key, the address
   *  itself is the permission. The operation stays a template, so no error holds the address. */
  url?: string
  /** On success `body` of the answer is the `Response` itself, unread: a download. The time limit ends with the headers. */
  isStream?: boolean
  /** A success of this address may come without a body: it is not the silence it would be elsewhere. */
  mayBeEmpty?: boolean
  /** A question asked by POST: it is repeated like a GET, and goes with `writes: 'off'` too. */
  isRead?: boolean
}

export interface Answer {
  status: number
  /** `null` stands for 204, nothing found, and for the 202 of a write: accepted, not done yet. */
  body: unknown
  isRead: boolean
}

export interface Transport {
  /** The account's own address, also after `with({ origin })` for another host of amo. */
  readonly origin: string
  /** `operation` is a method and the template of a path, `GET /api/v4/leads/{id}`. What comes back is not checked. */
  send: (operation: string, parts?: Parts) => Promise<Answer>
  /** The same key, way out and manners for another host of amo (Drive), which may have its own budget and right. */
  with: (changed: Partial<Pick<TransportOptions, 'origin' | 'budget' | 'scope' | 'sign'>>) => Transport
  /** How often the manners allow to try, and their deadline. */
  readonly attempts: number
  readonly signal: AbortSignal | undefined
}

const PAUSES_MS = [300, 1000, 3000] as const
/* Now and then amo does not answer one request at all, for a minute, while the same one asked again takes half a second. So
   where a person waits the first tries are short. */
const PATIENCE_MS = { high: [10_000, 20_000, TIMEOUT_MS], low: [TIMEOUT_MS] } as const
const KEY_CHANGES = 2
/* Whoever walks over things closed to him asks about the key now and then, not beside every request. */
const KEY_BELIEVED_MS = 10_000
const ACCOUNT = 'GET /api/v4/account'
/* amo opens such an account again by itself and does not say when. */
const BLOCKED_MS = 15 * 60_000

export function createTransport(options: TransportOptions): Transport {
  const { origin, home = origin, tokens, budget, writes, priority, attempts, signal, observe } = options
  const timeoutsMs = options.timeoutsMs ?? PATIENCE_MS[priority]
  const keyNow = (request: Request) => (request.isKeyless ? '' : tokens.get())

  function tell(observation: Observation): void {
    try {
      observe?.(observation)
    } catch {
      /* A fault of the project's journal must not take the place of what has become of a write. */
    }
  }

  async function attempt(request: Request, key: string, number: number): Promise<Answer> {
    const { operation } = request
    const queuedAt = performance.now()
    const comeBackMs = await budget.turn(priority, signal)
    if (comeBackMs > 0) throw new AmoError('limited', { operation, retryAfterMs: comeBackMs })
    const startedAt = performance.now()
    const seen = (status: number | undefined, kind: Observation['kind']): Observation => {
      const ms = performance.now() - startedAt
      return { operation, status, kind, ms, waitedMs: startedAt - queuedAt, attempt: number }
    }
    try {
      const limitMs = request.isRead ? (timeoutsMs[number - 1] ?? timeoutsMs.at(-1) ?? TIMEOUT_MS) : TIMEOUT_MS
      const answer = await exchange(options, request, key, limitMs)
      tell(seen(answer.status, undefined))
      return answer
    } catch (error) {
      if (error instanceof AmoError) {
        if (error.kind === 'limited' || error.kind === 'blocked') budget.limited()
        tell(seen(error.status, error.kind))
      } else tell(seen(undefined, 'given_up'))
      throw error
    }
  }

  let believed = { key: '', until: 0 }

  /**
   * amo refuses a key with the same words when it is dead, when one method does not take it, and when the whole account is closed.
   * By one refusal nobody may be switched off: what does the account itself say to this key? `null`: it opens.
   */
  async function refusalOfAccount(key: string): Promise<AmoErrorKind | null> {
    if (believed.key === key && performance.now() < believed.until) return null
    try {
      await attempt(requestOf({ ...options, origin: home, asUser: undefined }, ACCOUNT, {}), key, 1)
      believed = { key, until: performance.now() + KEY_BELIEVED_MS }
      return null
    } catch (error) {
      if (!(error instanceof AmoError)) throw error
      if (believed.key === key) believed = { key: '', until: 0 }
      return error.kind
    }
  }

  /** After a 401: a newer key, or the same one when it is good after all. `null`: this was the last. */
  async function anotherKey(stale: string): Promise<string | null> {
    const known = await tokens.get()
    if (known !== stale) return known
    if ((await refusalOfAccount(stale)) === null) return stale
    /* While the account was asked another request may have brought a new one: a refresh key is not spent twice. */
    const present = await tokens.get()
    if (present !== stale) return present
    /* The exchange goes on for the others when this caller gives up. */
    const renewed = (await orGiveUp(Promise.resolve(tokens.renew?.(stale)), signal)) ?? null
    return renewed === stale ? null : renewed
  }

  /** Is it this thing the key may not touch, or is everything closed to it? */
  async function meaningOf(refusal: AmoError, key: string): Promise<AmoError> {
    const isExplained = refusal.scopes !== undefined || refusal.faults.length > 0
    if (isExplained || (await refusalOfAccount(key)) !== 'forbidden') return refusal
    budget.limited()
    const { operation, status } = refusal
    return new AmoError('blocked', { operation, status, retryAfterMs: BLOCKED_MS })
  }

  async function run(request: Request, key: string, number: number, keyChanges: number): Promise<Answer> {
    try {
      return await attempt(request, key, number)
    } catch (error) {
      if (!(error instanceof AmoError) || request.isKeyless) return again(error, request, number, keyChanges)
      if (error.kind === 'forbidden') throw await meaningOf(error, key)
      if (error.kind !== 'unauthorized') return again(error, request, number, keyChanges)
      const next = keyChanges < KEY_CHANGES ? await anotherKey(key) : null
      if (next !== null) return run(request, next, number, keyChanges + 1)
      /* A good key, and this method refuses it time and again. */
      const { operation, status } = error
      throw believed.key === key ? new AmoError('forbidden', { operation, status, reason: 'the key is good' }) : error
    }
  }

  async function again(error: unknown, request: Request, number: number, keyChanges: number): Promise<Answer> {
    if (!(error instanceof AmoError)) throw error
    /* Of a write both mean that amo has done nothing. Without a status it was the budget that refused. */
    const isPassing = error.kind === 'unavailable' || (error.kind === 'limited' && error.status !== undefined)
    if (!isPassing || number >= attempts) throw error
    await sleep(PAUSES_MS[number - 1] ?? PAUSES_MS[2], signal)
    return run(request, await keyNow(request), number + 1, keyChanges)
  }

  return {
    origin: home,
    attempts,
    signal,
    with: (changed) => createTransport({ ...options, home, ...changed }),
    async send(operation, parts = {}) {
      const request = requestOf(options, operation, parts)
      if (!request.isRead && writes === 'off') throw new AmoError('writes_off', { operation })
      return run(request, await keyNow(request), 1, 0)
    },
  }
}
