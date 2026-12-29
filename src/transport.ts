import { setTimeout as sleep } from 'node:timers/promises'

import type { Budget, Priority } from './budget.ts'
import { AmoError, type AmoErrorKind } from './errors.ts'
import { keyScopes } from './key.ts'
import { isNeverSent, reasonOf } from './never-sent.ts'
import { readRefusal } from './refusal.ts'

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
  signal?: AbortSignal
  observe?: (observation: Observation) => void
}

type Scalar = string | number | boolean

export interface Parts {
  path?: Readonly<Record<string, string | number>>
  query?: Readonly<Record<string, Scalar | readonly Scalar[] | undefined>>
  body?: unknown
  /** A form instead of JSON: amo's own page speaks so. */
  form?: Readonly<Record<string, Scalar | readonly Scalar[]>>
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
  /** `operation` is a method and the template of a path, `GET /api/v4/leads/{id}`. What comes back is not checked. */
  send: (operation: string, parts?: Parts) => Promise<Answer>
}

/* amo's own gateway gives up after 20 seconds. */
const TIMEOUT_MS = 30_000
const PAUSES_MS = [300, 1000, 3000] as const
/* amo does not say for how long it refuses. */
const RETRY_AFTER_MS = 60_000
const KEY_CHANGES = 2

function pairsOf(values: Readonly<Record<string, Scalar | readonly Scalar[] | undefined>>): URLSearchParams {
  const pairs = new URLSearchParams()
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) continue
    for (const item of typeof value === 'object' ? value : [value]) pairs.append(key, String(item))
  }
  return pairs
}

function urlOf(origin: string, template: string, { path = {}, query = {} }: Parts): string {
  const filled = template.replaceAll(/\{(?<name>\w+)\}/gu, (_, name: string) => {
    const value = path[name]
    if (value === undefined) throw new TypeError(`${template}: no value for {${name}}`)
    return encodeURIComponent(value)
  })
  const search = pairsOf(query)
  return search.size === 0 ? `${origin}${filled}` : `${origin}${filled}?${search.toString()}`
}

interface Request {
  operation: string
  url: string
  init: { method: string; redirect: 'manual'; keepalive?: boolean; body?: string | URLSearchParams }
  headers: Record<string, string>
  isRead: boolean
}

function requestOf(origin: string, operation: string, parts: Parts): Request {
  const [method = '', template = ''] = operation.split(' ')
  const isRead = parts.isRead ?? method === 'GET'
  const headers: Record<string, string> = { accept: 'application/json' }
  /* Outside its API amo answers only what looks like its own page. */
  if (!template.startsWith('/api/')) headers['x-requested-with'] = 'XMLHttpRequest'
  const init: Request['init'] = { method, redirect: 'manual' }
  /* On a connection that amo closes at this very moment Bun repeats a DELETE by itself. A connection of its own prevents it. */
  if (!isRead) init.keepalive = false
  if (parts.form) init.body = pairsOf(parts.form)
  else if (parts.body !== undefined) {
    headers['content-type'] = 'application/json'
    init.body = JSON.stringify(parts.body)
  }
  return { operation, url: urlOf(origin, template, parts), init, headers, isRead }
}

export const withDeadline = (ms: number, signal?: AbortSignal): AbortSignal =>
  signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms)

/** One request and what its answer means. */
async function exchange(options: TransportOptions, request: Request, key: string): Promise<Answer> {
  const { operation, url, init, headers, isRead } = request
  const { signal } = options
  /* A read that brought nothing sensible; a write whose answer is lost. */
  const lost: AmoErrorKind = isRead ? 'unavailable' : 'unknown_outcome'
  let status: number | undefined
  const failed = (kind: AmoErrorKind, details: ConstructorParameters<typeof AmoError>[1] = {}) =>
    new AmoError(kind, { operation, status, ...details })

  let hasNoAccount = false
  let text = ''
  try {
    const response = await options.fetch(url, {
      ...init,
      headers: { ...headers, authorization: `Bearer ${key}` },
      signal: withDeadline(TIMEOUT_MS, signal),
    })
    status = response.status
    hasNoAccount = response.headers.get('x-error') === 'Account not found'
    text = await response.text()
  } catch (error) {
    if (isNeverSent(error)) throw failed('unavailable', { reason: reasonOf(error) })
    /* Whoever has given up hears his own reason, unless it was a write that may have arrived. */
    if (isRead) signal?.throwIfAborted()
    /* A refusal is a refusal even when its text is lost on the way. */
    if (status === undefined || status < 400 || status >= 500) throw failed(lost, { reason: reasonOf(error) })
  }

  if (status >= 200 && status < 300) {
    if (status === 204 || (status === 202 && !isRead && text === '')) return { status, body: null, isRead }
    let body: unknown = null
    try {
      body = JSON.parse(text)
    } catch (error) {
      throw failed(lost, { reason: text === '' ? 'empty' : reasonOf(error) })
    }
    /* Nought instead of an answer is no «nothing found»: that is 204. */
    if (body === null) throw failed(lost, { reason: 'empty' })
    return { status, body, isRead }
  }
  if (status === 429) throw failed('limited', { retryAfterMs: RETRY_AFTER_MS })
  if (status === 401 && hasNoAccount) throw failed('moved', { movedTo: await presentOrigin(options, key) })
  /* A redirect is not followed: it would carry the key to another host. */
  if (status < 400 || status === 408 || status >= 500) throw failed(lost)
  const { kind, faults } = readRefusal(status, text)
  if (kind === 'passing') throw failed(lost)
  if (kind === 'no_scope') throw failed('forbidden', { scopes: keyScopes(key) })
  throw failed(kind, { faults })
}

/** Where the account lives now. Only a hint: silence here changes nothing. */
async function presentOrigin(options: TransportOptions, key: string): Promise<string | undefined> {
  const { hostname } = new URL(options.origin)
  const home = hostname.endsWith('.kommo.com') ? 'https://www.kommo.com' : 'https://www.amocrm.ru'
  try {
    const response = await options.fetch(`${home}/oauth2/account/subdomain`, {
      method: 'GET',
      headers: { accept: 'application/json', authorization: `Bearer ${key}` },
      redirect: 'manual',
      signal: withDeadline(TIMEOUT_MS / 3, options.signal),
    })
    const told: unknown = await response.json()
    const domain = typeof told === 'object' && told !== null && 'domain' in told ? told.domain : undefined
    /* The key goes where this points next. */
    const isAmo = typeof domain === 'string' && /^[\w-]+\.(?:amocrm\.ru|amocrm\.com|kommo\.com)$/u.test(domain)
    return isAmo && domain !== hostname ? `https://${domain}` : undefined
  } catch {
    return undefined
  }
}

export function createTransport(options: TransportOptions): Transport {
  const { origin, tokens, budget, writes, priority, attempts, signal, observe } = options

  async function newerKey(stale: string): Promise<string | null> {
    const known = await tokens.get()
    if (known !== stale) return known
    const renewed = (await tokens.renew?.(stale)) ?? null
    return renewed === stale ? null : renewed
  }

  async function pause(ms: number): Promise<void> {
    try {
      await sleep(ms, undefined, { signal })
    } catch (error) {
      /* His own reason and not the timer's. */
      signal?.throwIfAborted()
      throw error
    }
  }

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
      const answer = await exchange(options, request, key)
      tell(seen(answer.status, undefined))
      return answer
    } catch (error) {
      if (error instanceof AmoError) {
        if (error.kind === 'limited') budget.limited()
        tell(seen(error.status, error.kind))
      } else tell(seen(undefined, 'given_up'))
      throw error
    }
  }

  async function run(request: Request, key: string, number: number, keyChanges: number): Promise<Answer> {
    try {
      return await attempt(request, key, number)
    } catch (error) {
      if (!(error instanceof AmoError)) throw error
      if (error.kind === 'unauthorized') {
        const next = keyChanges < KEY_CHANGES ? await newerKey(key) : null
        if (next === null) throw error
        return run(request, next, number, keyChanges + 1)
      }
      /* Of a write both mean that amo has done nothing. Without a status it was the budget that refused. */
      const isPassing = error.kind === 'unavailable' || (error.kind === 'limited' && error.status !== undefined)
      if (!isPassing || number >= attempts) throw error
      await pause(PAUSES_MS[number - 1] ?? PAUSES_MS[2])
      return run(request, await tokens.get(), number + 1, keyChanges)
    }
  }

  return {
    async send(operation, parts = {}) {
      const request = requestOf(origin, operation, parts)
      if (!request.isRead && writes === 'off') throw new AmoError('writes_off', { operation })
      return run(request, await tokens.get(), 1, 0)
    },
  }
}
