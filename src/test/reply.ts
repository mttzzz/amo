// What a handler gets and what it answers.

import type { World } from './types.ts'

export interface Reply {
  /** 0: nothing is answered, see `drop`. */
  status: number
  json?: unknown
  html?: string
  /** The body as it goes to the wire, with `type` as its content type. */
  raw?: string
  /** A body that is no text: a download. */
  bytes?: Uint8Array
  type?: string
  headers?: Record<string, string>
  /** The `_embedded` key when `json` is a list. */
  list?: string
  /** `close`: the connection is closed without an answer; `hang`: nothing ever happens. */
  drop?: 'close' | 'hang'
  /** The connection breaks in the middle of the body. */
  cut?: boolean
  /** Milliseconds before the answer. */
  delay?: number
}

export interface Ctx {
  world: World
  /** Values of the placeholders of the route, in order. */
  params: string[]
  path: string
  query: URLSearchParams
  body: unknown
  /** Whole seconds. */
  now: number
  /** The origin the request was addressed to: the host of `_links`. */
  origin: string
  /** Notes what amo would swallow in silence. */
  ignore: (what: string) => void
  /** Set by traps: every filter is ignored, or `page` is. */
  noFilters: boolean
  firstPage: boolean
  /** Set by a trap: contacts and companies come out of the bin whole, as living ones. */
  wholeBin?: boolean
  /** Set by a trap: the order inside one second is another for every depth of a page. */
  ties?: number
  /** The account has changed its address. */
  renamed: boolean
  /** `If-Modified-Since` in seconds, which only the lists of the old API obey. */
  modifiedSince?: number
  /** The header `range` as it came, and whether a compressed answer is taken: of a download. */
  range?: string
  takesGzip?: boolean
}

export type Handler = (ctx: Ctx) => Reply

export interface FieldError {
  code: string
  path: string
  detail: string
}

export interface ItemErrors {
  request_id: string
  errors: FieldError[]
}

export const NO_CONTENT: Reply = { status: 204 }
/** Taken in, to be done later: 202 with nothing, which says it is a page. */
export const ACCEPTED: Reply = { status: 202, html: '' }

/** An HTML page where an answer was expected. */
export const htmlPage = (status: number): Reply => ({
  status,
  html: '<!DOCTYPE html><html><head><title>amo</title></head><body>Something went wrong</body></html>',
})

export const ok = (json: unknown): Reply => ({ status: 200, json })

const TITLES: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  402: 'Payment Required',
  403: 'Forbidden',
  404: 'Not Found',
  422: 'Unprocessable Entity',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
}

export function problem(status: number, detail: string, more?: Record<string, unknown>): Reply {
  return {
    status,
    json: { ...more, title: TITLES[status], type: `https://httpstatus.es/${status}`, status, detail },
  }
}

/** amo's numbered faults: a number and a sentence about the support, nothing else. */
export const numbered = (code: number) =>
  `Код ошибки ${code}. В случае повторного возникновения ошибки, обращайтесь в нашу техническую поддержку - support@amocrm.ru`

export function refused(items: ItemErrors[]): Reply {
  // One fault amo does not list beside the others: it answers with its number alone.
  const bare = items.flatMap((item) => item.errors).find((error) => error.code === 'Numbered')
  if (bare) return problem(400, bare.detail)
  return problem(400, 'Request validation failed', { 'validation-errors': items })
}

const DETAILS = {
  NotSupportedChoice: 'The value you selected is not a valid choice.',
  FieldMissing: 'This field is missing.',
  NotNullable: 'This value should not be null.',
  InvalidDateFormat: 'This value does not match the format Y-m-d\\TH:i:sP.',
  TooFew: 'This collection should contain exactly 1 element.',
  TooMany: 'This collection should contain exactly 1 element.',
  TooLow: 'This value should be greater than or equal to 0.',
}

export function fail(errors: FieldError[], code: keyof typeof DETAILS, path: string): void {
  errors.push({ code, path, detail: DETAILS[code] })
}

/** The types amo names in its faults. */
export type Kind = 'string' | 'int' | 'bool' | 'numeric' | 'array'

export function mistyped(errors: FieldError[], path: string, kind: Kind): void {
  errors.push({ code: 'InvalidType', path, detail: `This value should be of type ${kind}.` })
}

export function overlong(errors: FieldError[], path: string, max: number): void {
  errors.push({ code: 'TooLong', path, detail: `This value is too long. It should have ${max} characters or less.` })
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export const isInt = (value: unknown): value is number => Number.isInteger(value)

/** `request_id` of a batch element: its own, or its place as a string. */
export function requestId(item: unknown, index: number): string {
  return isObject(item) && typeof item.request_id === 'string' ? item.request_id : String(index)
}

export const link = (ctx: Ctx, path: string) => ({ self: { href: `${ctx.origin}/api/v4/${path}` } })

/** PHP takes "0" for nothing: a search by it is none, and every element comes. */
export const isNothing = (text: string): boolean => text === '' || text === '0'

/** The words of a search, `''` when there is none. */
export function searchOf(ctx: Ctx): string {
  const query = ctx.query.get('query') ?? ''
  if (!isNothing(query) && query.trim() !== '') return query
  if (ctx.query.has('query')) ctx.ignore(`query=${query}`)
  return ''
}

/** The values of `with` that the address knows; the rest are ignored in silence. */
export function withs(ctx: Ctx, known: string[]): Set<string> {
  const asked = new Set(ctx.query.get('with')?.split(',').filter(Boolean))
  for (const value of asked) if (!known.includes(value)) ctx.ignore(`with=${value}`)
  return asked
}
