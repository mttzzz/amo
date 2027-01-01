import { AmoError, type AmoErrorKind } from './errors.ts'
import { keyScopes, keyZone } from './key.ts'
import { isNeverSent, reasonOf } from './never-sent.ts'
import { readRefusal } from './refusal.ts'
import { storable } from './text.ts'
import { limited } from './time.ts'
import type { Answer, Parts, Scalar, TransportOptions } from './transport.ts'

/* ONE REQUEST: how it is written, sent once, and what its answer means. Repeating it is the business of `transport.ts`. */

/* amo's own gateway gives up after 20 seconds. */
export const TIMEOUT_MS = 30_000
const AMO_HOST = /^[\w-]+\.(?:amocrm\.ru|amocrm\.com|kommo\.com)$/u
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

function addressOf(template: string, { path = {}, query = {} }: Parts): string {
  const filled = template.replaceAll(/\{(?<name>\w+)\}/gu, (_, name: string) => {
    const value = path[name]
    if (value === undefined) throw new TypeError(`${template}: no value for {${name}}`)
    return encodeURIComponent(value)
  })
  const search = pairsOf(query)
  return search.size === 0 ? filled : `${filled}?${search.toString()}`
}

/** The key an attempt goes with, and where the account lives at this moment. */
export interface Held {
  key: string
  origin: string
}

export interface Request {
  operation: string
  /** The path and the query, or the whole address amo has given. */
  address: string
  init: { method: string; redirect: 'manual' | 'follow'; keepalive?: boolean; body?: RequestInit['body'] }
  headers: Record<string, string>
  isRead: boolean
  /** Goes without the Bearer key: to a whole address, or signed. */
  isKeyless: boolean
  isStream: boolean
  mayBeEmpty: boolean
  /** How often it has been sent. */
  sent: number
}

/** Where the request goes, for an account that lives at `origin`. */
export const urlOf = ({ address }: Request, origin: string): string =>
  address.startsWith('/') ? `${origin}${address}` : address

function bodyOf({ form, raw, body }: Parts, isPage?: boolean): { body?: RequestInit['body']; type?: string } {
  if (form) return { body: pairsOf(form) }
  /* To another host a browser asks leave before each part of a file, unless the part calls itself text; amo keeps the type
     of the session, whatever a part says. */
  if (raw) return { body: raw, type: isPage ? 'text/plain' : 'application/octet-stream' }
  return body === undefined ? {} : { body: JSON.stringify(body), type: 'application/json' }
}

export function requestOf(
  { sign, asUser, isPage, keyHeader }: Omit<TransportOptions, 'origin'>,
  operation: string,
  parts: Parts,
): Request {
  const [method = '', template = ''] = operation.split(' ')
  const isRead = parts.isRead ?? method === 'GET'
  const isKeyless = sign !== undefined || parts.url !== undefined
  const { isStream = false, mayBeEmpty = false } = parts
  const headers: Record<string, string> = { ...parts.headers, accept: 'application/json' }
  if (!isKeyless && asUser !== undefined) headers['x-context-user-id'] = String(asUser)
  /* Outside its API amo answers only what looks like its own page. A host with a token of its own is no page address: Drive
     lets a browser send it no such header. */
  if (!isKeyless && keyHeader === undefined && (isPage || !template.startsWith('/api/')))
    headers['x-requested-with'] = 'XMLHttpRequest'
  /* A redirect of a keyed request would carry the key to another host. A download link moves to a storage: follow it. */
  const init: Request['init'] = { method, redirect: isKeyless && isStream ? 'follow' : 'manual' }
  /* On a connection that amo closes at this very moment Bun repeats a DELETE by itself. A connection of its own prevents it. */
  if (!isRead) init.keepalive = false
  const { body, type } = bodyOf(parts, isPage)
  if (body !== undefined) init.body = body
  if (type !== undefined) headers['content-type'] = type
  const address = parts.url ?? addressOf(template, parts)
  return { operation, address, init, headers, isRead, isKeyless, isStream, mayBeEmpty, sent: 0 }
}

function headersOf(
  { sign, isPage, keyHeader }: TransportOptions,
  { init, headers, isKeyless }: Request,
  url: string,
  key: string,
) {
  if (sign) {
    const body = typeof init.body === 'string' ? init.body : ''
    return { ...headers, ...sign({ method: init.method, url, body }) }
  }
  if (isKeyless) return headers
  if (keyHeader !== undefined) return { ...headers, [keyHeader]: key }
  return isPage ? headers : { ...headers, authorization: `Bearer ${key}` }
}

const isSuccess = (status: number): boolean => status >= 200 && status < 300

/* What `storable` takes away, as JSON writes it: a body without it is parsed the quick way. */
const UNKEEPABLE = /\\u(?:0000|d[89a-f][\da-f]{2})/iu

export function parse(text: string): unknown {
  if (!UNKEEPABLE.test(text)) return JSON.parse(text)
  return JSON.parse(text, (_, value: unknown) => (typeof value === 'string' ? storable(value) : value))
}

/** The same answer, which lets go of the caller's signal when it has been read or given up: a job of a hundred downloads
 *  under one deadline would leave a hundred listeners on it. */
function releasing(response: Response, release: () => void): Response {
  if (!response.body) {
    release()
    return response
  }
  const reader = response.body.getReader()
  const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (!done) return controller.enqueue(value)
        release()
        controller.close()
      } catch (error) {
        release()
        controller.error(error)
      }
    },
    cancel(reason) {
      release()
      return reader.cancel(reason)
    },
  })
  return new Response(body, { status: response.status, headers: response.headers })
}

/** One request and what its answer means. */
export async function exchange(
  options: TransportOptions,
  request: Request,
  { key, origin }: Held,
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
  let date: string | null = null
  let text = ''
  const { init, isStream } = request
  const url = urlOf(request, origin)
  /* What goes wrong until the request leaves is no `unknown_outcome`: a signature that fails, a deadline that is over. */
  const headers = headersOf(options, request, url, key)
  signal?.throwIfAborted()
  /* A key with a line end or a letter beyond Latin cannot be a header, and the error of `fetch` would hold it. */
  if (/[^\t\u0020-\u007E\u0080-\u00FF]/u.test(key)) throw failed('unauthorized', { reason: 'not a header' })
  const limit = limited(limitMs, signal)
  try {
    const response = await options.fetch(url, { ...init, headers, signal: limit.signal })
    status = response.status
    date = response.headers.get('date')
    if (isStream && isSuccess(status)) {
      /* A download outlives its limit, which holds until the headers. The caller may still end it. */
      limit.stopClock()
      return { status, body: signal ? releasing(response, limit.release) : response, isRead }
    }
    hasNoAccount = response.headers.get('x-error') === 'Account not found'
    text = await response.text()
    limit.release()
  } catch (error) {
    limit.release()
    if (status === undefined && isNeverSent(error)) throw failed('unavailable', { reason: reasonOf(error) })
    /* Whoever has given up hears his own reason, unless it was a write that may have arrived. */
    if (isRead) signal?.throwIfAborted()
    /* A refusal is a refusal even when its text is lost on the way. */
    if (status === undefined || status < 400 || status >= 500) throw failed(lost, { reason: reasonOf(error) })
  }

  if (isSuccess(status)) {
    const isDone = text === '' && (request.mayBeEmpty || (status === 202 && !isRead))
    if (status === 204 || isDone) return { status, body: null, isRead, date }
    let body: unknown = null
    try {
      body = parse(text)
    } catch (error) {
      throw failed(lost, { reason: text === '' ? 'empty' : reasonOf(error) })
    }
    /* Nought instead of an answer is no «nothing found»: that is 204. */
    if (body === null) throw failed(lost, { reason: 'empty' })
    return { status, body, isRead, date }
  }
  if (status === 429) throw failed('limited', { retryAfterMs: RETRY_AFTER_MS })
  if (status === 401 && hasNoAccount && !isKeyless)
    throw failed('moved', { movedTo: await presentOrigin(options, { key, origin }) })
  if (status === 401 && scope !== undefined) {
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
async function presentOrigin(options: TransportOptions, { key, origin }: Held): Promise<string | undefined> {
  const { hostname } = new URL(origin)
  const isOfAmo = AMO_HOST.test(hostname)
  /* An account of one zone is not known in the other, and the address may name the wrong one. */
  const zone = keyZone(key) ?? (hostname.endsWith('.kommo.com') ? 'kommo.com' : 'amocrm.ru')
  /* What stands at an address of the project's own (a test server) has a key that is nothing to amo. */
  const at = isOfAmo ? `https://www.${zone}` : origin
  const { signal, release } = limited(TIMEOUT_MS / 3, options.signal)
  try {
    const response = await options.fetch(`${at}/oauth2/account/subdomain`, {
      method: 'GET',
      headers: { accept: 'application/json', authorization: `Bearer ${key}` },
      redirect: 'manual',
      signal,
    })
    const told: unknown = await response.json()
    const domain = typeof told === 'object' && told !== null && 'domain' in told ? told.domain : undefined
    /* The key goes where this points next. */
    const isAmo = typeof domain === 'string' && AMO_HOST.test(domain)
    return isAmo && domain !== hostname ? `https://${domain}` : undefined
  } catch {
    return undefined
  } finally {
    release()
  }
}
