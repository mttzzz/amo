import { AmoError, type AmoErrorKind } from './errors.ts'
import { keyScopes, keyZone } from './key.ts'
import { isNeverSent, reasonOf } from './never-sent.ts'
import { readRefusal } from './refusal.ts'
import { limited } from './time.ts'
import type { Answer, Parts, Scalar, TransportOptions } from './transport.ts'

/* ONE REQUEST: how it is written, sent once, and what its answer means. Repeating it is the business of `transport.ts`. */

/* amo's own gateway gives up after 20 seconds. */
export const TIMEOUT_MS = 30_000
/* amo does not say for how long it refuses. */
const RETRY_AFTER_MS = 60_000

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

export interface Request {
  operation: string
  url: string
  init: { method: string; redirect: 'manual' | 'follow'; keepalive?: boolean; body?: RequestInit['body'] }
  headers: Record<string, string>
  isRead: boolean
  /** Goes without the Bearer key: to a whole address, or signed. */
  isKeyless: boolean
  isStream: boolean
  mayBeEmpty: boolean
}

function bodyOf({ form, raw, body }: Parts): { body?: RequestInit['body']; type?: string } {
  if (form) return { body: pairsOf(form) }
  if (raw) return { body: raw, type: 'application/octet-stream' }
  return body === undefined ? {} : { body: JSON.stringify(body), type: 'application/json' }
}

export function requestOf({ origin, sign, asUser }: TransportOptions, operation: string, parts: Parts): Request {
  const [method = '', template = ''] = operation.split(' ')
  const isRead = parts.isRead ?? method === 'GET'
  const isKeyless = sign !== undefined || parts.url !== undefined
  const { isStream = false, mayBeEmpty = false } = parts
  const headers: Record<string, string> = { ...parts.headers, accept: 'application/json' }
  if (!isKeyless && asUser !== undefined) headers['x-context-user-id'] = String(asUser)
  /* Outside its API amo answers only what looks like its own page. */
  if (!isKeyless && !template.startsWith('/api/')) headers['x-requested-with'] = 'XMLHttpRequest'
  /* A redirect of a keyed request would carry the key to another host. A download link moves to a storage: follow it. */
  const init: Request['init'] = { method, redirect: isKeyless && isStream ? 'follow' : 'manual' }
  /* On a connection that amo closes at this very moment Bun repeats a DELETE by itself. A connection of its own prevents it. */
  if (!isRead) init.keepalive = false
  const { body, type } = bodyOf(parts)
  if (body !== undefined) init.body = body
  if (type !== undefined) headers['content-type'] = type
  const url = parts.url ?? urlOf(origin, template, parts)
  return { operation, url, init, headers, isRead, isKeyless, isStream, mayBeEmpty }
}

function headersOf({ sign }: TransportOptions, { url, init, headers, isKeyless }: Request, key: string) {
  if (sign) {
    const body = typeof init.body === 'string' ? init.body : ''
    return { ...headers, ...sign({ method: init.method, url, body }) }
  }
  return isKeyless ? headers : { ...headers, authorization: `Bearer ${key}` }
}

const isSuccess = (status: number): boolean => status >= 200 && status < 300

/** What stands in some fields of old accounts, and what no database takes as a text: U+0000 and halves of characters. */
const UNKEEPABLE = /\\u(?:0000|d[89a-f][\da-f]{2})/iu

export function parse(text: string): unknown {
  if (!UNKEEPABLE.test(text)) return JSON.parse(text)
  return JSON.parse(text, (_, value: unknown) =>
    typeof value === 'string' ? value.replaceAll('\0', '').toWellFormed() : value,
  )
}

/** One request and what its answer means. */
export async function exchange(
  options: TransportOptions,
  request: Request,
  key: string,
  limitMs: number,
): Promise<Answer> {
  const { operation, isRead, isKeyless } = request
  const { signal, scope } = options
  /* A read that brought nothing sensible; a write whose answer is lost. */
  const lost: AmoErrorKind = isRead ? 'unavailable' : 'unknown_outcome'
  let status: number | undefined
  const failed = (kind: AmoErrorKind, details: ConstructorParameters<typeof AmoError>[1] = {}) =>
    new AmoError(kind, { operation, status, ...details })

  let hasNoAccount = false
  let text = ''
  const { signal: ends, release } = limited(limitMs, signal)
  try {
    const { url, init, isStream } = request
    const response = await options.fetch(url, {
      ...init,
      headers: headersOf(options, request, key),
      /* A download outlives its limit, which holds until the headers, and the caller may still end it. */
      signal: isStream && signal ? AbortSignal.any([signal, ends]) : ends,
    })
    status = response.status
    if (isStream && isSuccess(status)) return { status, body: response, isRead }
    hasNoAccount = response.headers.get('x-error') === 'Account not found'
    text = await response.text()
  } catch (error) {
    if (isNeverSent(error)) throw failed('unavailable', { reason: reasonOf(error) })
    /* Whoever has given up hears his own reason, unless it was a write that may have arrived. */
    if (isRead) signal?.throwIfAborted()
    /* A refusal is a refusal even when its text is lost on the way. */
    if (status === undefined || status < 400 || status >= 500) throw failed(lost, { reason: reasonOf(error) })
  } finally {
    release()
  }

  if (isSuccess(status)) {
    const isDone = text === '' && (request.mayBeEmpty || (status === 202 && !isRead))
    if (status === 204 || isDone) return { status, body: null, isRead }
    let body: unknown = null
    try {
      body = parse(text)
    } catch (error) {
      throw failed(lost, { reason: text === '' ? 'empty' : reasonOf(error) })
    }
    /* Nought instead of an answer is no «nothing found»: that is 204. */
    if (body === null) throw failed(lost, { reason: 'empty' })
    return { status, body, isRead }
  }
  if (status === 429) throw failed('limited', { retryAfterMs: RETRY_AFTER_MS })
  if (status === 401 && hasNoAccount && !isKeyless)
    throw failed('moved', { movedTo: await presentOrigin(options, key) })
  if (status === 401 && scope !== undefined && !isKeyless) {
    const scopes = keyScopes(key)
    if (scopes && !scopes.includes(scope)) throw failed('forbidden', { scopes })
  }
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
  /* An account of one zone is not known in the other, and the address may name the wrong one. */
  const zone = keyZone(key) ?? (hostname.endsWith('.kommo.com') ? 'kommo.com' : 'amocrm.ru')
  const { signal, release } = limited(TIMEOUT_MS / 3, options.signal)
  try {
    const response = await options.fetch(`https://www.${zone}/oauth2/account/subdomain`, {
      method: 'GET',
      headers: { accept: 'application/json', authorization: `Bearer ${key}` },
      redirect: 'manual',
      signal,
    })
    const told: unknown = await response.json()
    const domain = typeof told === 'object' && told !== null && 'domain' in told ? told.domain : undefined
    /* The key goes where this points next. */
    const isAmo = typeof domain === 'string' && /^[\w-]+\.(?:amocrm\.ru|amocrm\.com|kommo\.com)$/u.test(domain)
    return isAmo && domain !== hostname ? `https://${domain}` : undefined
  } catch {
    return undefined
  } finally {
    release()
  }
}
