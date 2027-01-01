import type { Budget, Priority } from './budget.ts'
import { AmoError, type AmoErrorKind } from './errors.ts'
import { orGiveUp, sleep } from './time.ts'
import { exchange, type Held, type Request, requestOf, TIMEOUT_MS, urlOf } from './wire.ts'

/** A key, or a key and where its account lives now: an account may change its address, and the client follows. */
export type AccountKey = string | { key: string; origin: string }

/** The key of the account. What kind it is and who exchanges it is the project's. */
export interface Tokens {
  /** Asked before every request and once more after a 401: somebody may have changed the key beside us. */
  get: () => Promise<AccountKey> | AccountKey
  /** amo refuses `stale` and `get` knows no other: exchange it, or `null` when that is not for us. Within one client it is
   *  asked once for a key, however many requests have met the refusal. **What `get` and `renew` throw comes out of the
   *  request as it is and is not repeated**: «somebody else is exchanging it, come back in a quarter of an hour» is an
   *  error of yours, or `new AmoError('unavailable', { retryAfterMs })`. */
  renew?: (stale: string) => Promise<AccountKey | null> | AccountKey | null
  /** amo knows no account at the address any more and says it is at `to`: write that down, and `get` gives it from now on.
   *  Without it, or when `get` still gives the former one, the request fails with `moved`. */
  move?: (to: string) => Promise<void> | void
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

/** How a request has ended, with all its attempts: what amo has said last. */
export interface Ending {
  operation: string
  status: number | undefined
  /** `undefined`: it succeeded. `given_up`: the deadline of the caller. `thrown`: an error of the project's own, out of its
   *  `tokens` or its `budget`. */
  kind: AmoErrorKind | 'given_up' | 'thrown' | undefined
  /** How often the request itself was sent; 0 when it never left. */
  sent: number
  /** From the call to its end, queue and pauses included. */
  ms: number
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
  /** The pause after the first, the second... attempt, the last one holds for those after it. */
  pausesMs?: readonly number[]
  signal?: AbortSignal
  /** Asked with the rights of this person: only the key of an administrator may do so. */
  asUser?: number
  observe?: (observation: Observation) => void
  ended?: (ending: Ending) => void
  /** Asked from amo's own page: the cookies of the employee stand for a key. */
  isPage?: boolean
  /** A host that takes a token of its own in this header instead of the key: Drive in amo's own page. `tokens` gives that
   *  token; a refused one says nothing of the account, so it is renewed once and no more. */
  keyHeader?: string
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
  /** The `Date` header, amo's clock when it answered: whoever cannot trust his own reads it. */
  date?: string | null
}

export interface Transport {
  /** The account's own address, also after `with({ origin })` for another host of amo. */
  readonly origin: string
  /** `operation` is a method and the template of a path, `GET /api/v4/leads/{id}`. What comes back is not checked. */
  send: (operation: string, parts?: Parts) => Promise<Answer>
  /** The same key, way out and manners for another host of amo (Drive), which may have its own budget and right. */
  with: (
    changed: Partial<
      Pick<TransportOptions, 'origin' | 'budget' | 'scope' | 'sign' | 'timeoutsMs' | 'signal' | 'tokens' | 'keyHeader'>
    >,
  ) => Transport
  /** How often the manners allow to try, and their deadline. */
  readonly attempts: number
  readonly signal: AbortSignal | undefined
  /** The pause between this attempt, counted from 1, and the next, for whoever repeats a work of several requests. The
   *  deadline ends it with its reason. */
  pauseAfter: (attempt: number) => Promise<void>
}

const PAUSES_MS: readonly number[] = [300, 1000, 3000]
/* Now and then amo does not answer one request at all, for a minute, while the same one asked again takes half a second. So
   where a person waits the first tries are short. */
const PATIENCE_MS = { high: [10_000, 20_000, TIMEOUT_MS], low: [TIMEOUT_MS] } as const
const KEY_CHANGES = 2
/* Whoever walks over things closed to him asks about the key now and then, not beside every request. */
const KEY_BELIEVED_MS = 10_000
const ACCOUNT = 'GET /api/v4/account'
/* amo opens such an account again by itself and does not say when. */
const BLOCKED_MS = 15 * 60_000

function tell<T>(hear: ((told: T) => void) | undefined, told: T): void {
  try {
    hear?.(told)
  } catch {
    /* A fault of the project's journal must not take the place of what has become of a write. */
  }
}

export function createTransport(options: TransportOptions): Transport {
  const { origin, tokens, budget, writes, priority, attempts, signal, observe, ended, keyHeader } = options
  /* Where the account lives, as far as is known; `origin` may be another host of amo. */
  let { home = origin } = options
  const isHome = home === origin
  const keyChangesAllowed = keyHeader === undefined ? KEY_CHANGES : 1
  const timeoutsMs = options.timeoutsMs ?? PATIENCE_MS[priority]
  const { pausesMs = PAUSES_MS } = options

  const pauseAfter = (number: number): Promise<void> => sleep(pausesMs[number - 1] ?? pausesMs.at(-1) ?? 0, signal)

  function held(given: AccountKey): Held {
    if (typeof given === 'string') return { key: given, origin: isHome ? home : origin }
    home = given.origin
    return { key: given.key, origin: isHome ? home : origin }
  }
  /* The store of the project may hang as well as amo. */
  const present = async (): Promise<Held> => held(await orGiveUp(Promise.resolve(tokens.get()), signal))
  const keyNow = async (request: Request): Promise<Held> => (request.isKeyless ? held('') : present())

  async function heardLimit(host: string): Promise<void> {
    try {
      await orGiveUp(Promise.resolve(budget.limited(host)), signal)
    } catch {
      /* The 429 itself is what the caller has to hear. */
    }
  }

  async function attempt(request: Request, by: Held, number: number): Promise<Answer> {
    const { operation } = request
    const { host } = new URL(urlOf(request, by.origin))
    const queuedAt = performance.now()
    const comeBackMs = await budget.turn(priority, signal, host)
    if (comeBackMs > 0) throw new AmoError('limited', { operation, retryAfterMs: comeBackMs })
    const startedAt = performance.now()
    request.sent += 1
    const seen = (status: number | undefined, kind: Observation['kind']): Observation => {
      const ms = performance.now() - startedAt
      return { operation, status, kind, ms, waitedMs: startedAt - queuedAt, attempt: number }
    }
    try {
      const limitMs = request.isRead ? (timeoutsMs[number - 1] ?? timeoutsMs.at(-1) ?? TIMEOUT_MS) : TIMEOUT_MS
      const answer = await exchange(options, request, by, limitMs)
      tell(observe, seen(answer.status, undefined))
      return answer
    } catch (error) {
      if (error instanceof AmoError) {
        if (error.kind === 'limited') await heardLimit(host)
        tell(observe, seen(error.status, error.kind))
      } else tell(observe, seen(undefined, 'given_up'))
      throw error
    }
  }

  let believed: { key: string; until: number } | undefined

  /**
   * amo refuses a key with the same words when it is dead, when one method does not take it, and when the whole account is closed.
   * By one refusal nobody may be switched off: what does the account itself say to this key? `null`: it opens.
   */
  async function refusalOfAccount(key: string): Promise<AmoError | null> {
    if (believed?.key === key && performance.now() < believed.until) return null
    try {
      await attempt(requestOf({ ...options, asUser: undefined }, ACCOUNT, {}), { key, origin: home }, 1)
      believed = { key, until: performance.now() + KEY_BELIEVED_MS }
      return null
    } catch (error) {
      if (!(error instanceof AmoError)) throw error
      if (believed?.key === key) believed = undefined
      return error
    }
  }

  /** What the account has said, told of the request that met it: nothing of it was done. A 403 of the account itself is that of
   *  an account closed for too many requests. */
  async function ofAccount({ kind, status, movedTo, retryAfterMs }: AmoError, operation: string): Promise<AmoError> {
    if (kind !== 'forbidden') return new AmoError(kind, { operation, status, movedTo, retryAfterMs })
    await heardLimit(new URL(home).host)
    return new AmoError('blocked', { operation, status, retryAfterMs: BLOCKED_MS })
  }

  /** After a 401: a newer key, or the same one when it is good after all. `null`: this was the last. An error: what the
   *  account has said instead of opening or refusing the key. */
  async function anotherKey(stale: Held, operation: string): Promise<Held | AmoError | null> {
    const known = await present()
    if (known.key !== stale.key) return known
    if (keyHeader === undefined) {
      const refusal = await refusalOfAccount(stale.key)
      if (refusal === null) return stale
      /* While the account was asked another request may have brought a new one: a refresh key is not spent twice. */
      const newer = await present()
      if (newer.key !== stale.key) return newer
      /* An account that is silent, unpaid or closed has not said that the key is dead: it is not exchanged for that. */
      if (refusal.kind !== 'unauthorized') return ofAccount(refusal, operation)
    }
    /* The exchange goes on for the others when this caller gives up. */
    const renewed = (await orGiveUp(Promise.resolve(tokens.renew?.(stale.key)), signal)) ?? null
    if (renewed === null) return null
    const next = held(renewed)
    return next.key === stale.key ? null : next
  }

  /** The account lives elsewhere: the way there, when the project has written it down. */
  async function movedKey({ movedTo }: AmoError, by: Held): Promise<Held | null> {
    if (movedTo === undefined || !tokens.move) return null
    await tokens.move(movedTo)
    const next = await present()
    return next.origin === by.origin ? null : next
  }

  /** Is it this thing the key may not touch, or is everything closed to it? */
  async function meaningOf(refusal: AmoError, key: string): Promise<AmoError> {
    const isExplained = refusal.scopes !== undefined || refusal.faults.length > 0
    /* The token of another host says nothing to the account. */
    if (isExplained || keyHeader !== undefined) return refusal
    if ((await refusalOfAccount(key))?.kind !== 'forbidden') return refusal
    return ofAccount(refusal, refusal.operation ?? '')
  }

  async function run(request: Request, by: Held, number: number, keyChanges: number): Promise<Answer> {
    try {
      return await attempt(request, by, number)
    } catch (error) {
      if (!(error instanceof AmoError) || request.isKeyless) return again(error, request, number, keyChanges)
      if (error.kind === 'forbidden') throw await meaningOf(error, by.key)
      const isMoved = error.kind === 'moved'
      if (!isMoved && error.kind !== 'unauthorized') return again(error, request, number, keyChanges)
      const isLast = keyChanges >= keyChangesAllowed
      const next = isLast ? null : await (isMoved ? movedKey(error, by) : anotherKey(by, request.operation))
      if (next instanceof AmoError) return again(next, request, number, keyChanges)
      if (next !== null) return run(request, next, number, keyChanges + 1)
      /* A good key, and this method refuses it time and again. */
      const { operation, status } = error
      if (isMoved) throw error
      throw believed?.key === by.key
        ? new AmoError('forbidden', { operation, status, reason: 'the key is good' })
        : error
    }
  }

  async function again(error: unknown, request: Request, number: number, keyChanges: number): Promise<Answer> {
    if (!(error instanceof AmoError)) throw error
    /* Of a write both mean that amo has done nothing. Without a status it was the budget that refused. */
    const isPassing = error.kind === 'unavailable' || (error.kind === 'limited' && error.status !== undefined)
    if (!isPassing || number >= attempts) throw error
    await pauseAfter(number)
    return run(request, await keyNow(request), number + 1, keyChanges)
  }

  return {
    get origin() {
      return home
    },
    attempts,
    signal,
    pauseAfter,
    with: (changed) => createTransport({ ...options, origin: isHome ? home : origin, home, ...changed }),
    async send(operation, parts = {}) {
      const request = requestOf(options, operation, parts)
      if (!request.isRead && writes === 'off') throw new AmoError('writes_off', { operation })
      const calledAt = performance.now()
      const end = (status: number | undefined, kind: Ending['kind']): void =>
        tell(ended, { operation, status, kind, sent: request.sent, ms: performance.now() - calledAt })
      try {
        const answer = await run(request, await keyNow(request), 1, 0)
        end(answer.status, undefined)
        return answer
      } catch (error) {
        if (error instanceof AmoError) end(error.status, error.kind)
        else end(undefined, signal?.aborted ? 'given_up' : 'thrown')
        throw error
      }
    },
  }
}
