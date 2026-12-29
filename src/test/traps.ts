// The ways amo misbehaves, each one entry: what it does, when it is met, and how the server does it.

import { htmlPage, isObject, numbered, problem, type Ctx, type Reply } from './reply.ts'

export interface TrapSettings {
  /** `gateway_timeout`: milliseconds before the 504. */
  wait?: number
  /** `unavailable`: the status of the page. */
  status?: number
  /** `accepted_202`: whether the write is done after the next request or not at all (the default). */
  done?: 'later' | 'never'
  /** `bad_element`: what is wrong with the id; a string by default. */
  id?: 'string' | 'missing'
}

export interface Turn {
  ctx: Ctx
  method: string
  /** The answer amo would give. Asking for it does the work of the request. */
  work: () => Reply
  /** Leaves the work of the request for after the next one. */
  later: () => void
  settings: TrapSettings
}

export interface Trap {
  /** What amo does. */
  does: string
  /** When it is met. */
  met: string
  /** `undefined`: nothing to spoil in this request, the trap stays for another. */
  answer: (turn: Turn) => Reply | undefined
}

/** The list of an answer: what `_embedded` holds under the key of the address. */
function listOf({ list, json }: Reply) {
  if (!list || !isObject(json) || !isObject(json._embedded)) return undefined
  const items = json._embedded[list]
  return Array.isArray(items) ? { list, json, items, embedded: json._embedded } : undefined
}

/** `_links.next` of an answer that says there is more. */
function nextOf(json: Record<string, unknown>): string | undefined {
  const links = json._links
  if (!isObject(links) || !isObject(links.next)) return undefined
  return typeof links.next.href === 'string' ? links.next.href : undefined
}

export const TRAPS = {
  empty_200: {
    does: 'Answers 200 with an empty body; the work is done.',
    met: 'Seen on reads of a loaded account: a silence that looks like success.',
    answer: ({ work }) => {
      work()
      return { status: 200 }
    },
  },
  null_200: {
    does: 'Answers 200 `application/json` with the body `null`; the work is done.',
    met: 'Not met yet, guarded against.',
    answer: ({ work }) => {
      work()
      return { status: 200, type: 'application/json', raw: 'null' }
    },
  },
  html: {
    does: 'Answers 200 with an HTML page; nothing is done.',
    met: 'A page of maintenance, of sign-in or of a protection stands in front of the API.',
    answer: () => htmlPage(200),
  },
  broken_json: {
    does: 'Sends the first half of the JSON, with the length of that half.',
    met: 'An answer cut on the way by amo itself or by a proxy.',
    answer: ({ work }) => {
      const reply = work()
      if (reply.json === undefined) return undefined
      const text = JSON.stringify(reply.json)
      return { status: reply.status, raw: text.slice(0, text.length >> 1), type: 'application/hal+json' }
    },
  },
  cut_off: {
    does: 'Breaks the connection in the middle of the answer; the work is done.',
    met: 'A restart or a network failure while a large page is on its way.',
    answer: ({ work }) => {
      const reply = work()
      return reply.json === undefined ? undefined : { ...reply, cut: true }
    },
  },
  hang: {
    does: 'Accepts the connection and never answers; nothing is done.',
    met: 'A heavy range of time, the common list of notes of customers, a stuck server.',
    answer: () => ({ status: 0, drop: 'hang' }),
  },
  no_answer: {
    does: 'Closes the connection without an answer; nothing is done.',
    met: 'A server that goes away between the request and the work.',
    answer: () => ({ status: 0, drop: 'close' }),
  },
  lost_answer: {
    does: 'Does the work, then closes the connection without an answer.',
    met: 'A write whose answer is lost: repeating it blindly makes a double.',
    answer: ({ work }) => {
      work()
      return { status: 0, drop: 'close' }
    },
  },
  gateway_timeout: {
    does: 'Does the work and answers 504 with an HTML page.',
    met: 'After 20 s of a creation of 250 deals, all of which exist.',
    answer: ({ work, settings }) => {
      work()
      return { ...htmlPage(504), delay: settings.wait }
    },
  },
  unavailable: {
    does: 'Answers 5xx with an HTML page, 502 unless told otherwise; nothing is done.',
    met: 'An outage or a deployment on the side of amo.',
    answer: ({ settings }) => htmlPage(settings.status ?? 502),
  },
  limited: {
    does: 'Answers 429 without `Retry-After`; nothing is done.',
    met: 'More than 7 requests a second of one integration or 50 of one account.',
    answer: () => problem(429, 'Too Many Requests'),
  },
  blocked: {
    does: 'Answers 403 to everything.',
    met: 'The account is closed to the API after too many requests over the limit.',
    answer: () => problem(403, 'Forbidden'),
  },
  false_402: {
    does: 'Answers 402 on an account that has paid; nothing is done.',
    met: 'For minutes, mostly at night.',
    answer: () => problem(402, 'Payment required'),
  },
  not_paid: {
    does: 'Answers 402; nothing is done.',
    met: 'The subscription has ended: writes are refused at once, reads after 30 days.',
    answer: () => problem(402, 'Payment required'),
  },
  over_plan: {
    does: 'Refuses a PATCH of a deal with «Not enough rights», a new deal with «Payment Required», a new contact or company with «Код ошибки 205».',
    met: 'The account holds more than its plan allows; it comes and leaves minutes after the limit is crossed.',
    answer: ({ method, ctx }) => {
      const [, , , entity] = ctx.path.split('/')
      if (method === 'PATCH' && entity === 'leads') return problem(400, 'Not enough rights')
      if (method !== 'POST' || ctx.path.endsWith('/notes') || ctx.path.endsWith('/link')) return undefined
      if (entity === 'leads') return problem(400, 'Payment Required')
      return entity === 'contacts' || entity === 'companies' ? problem(400, numbered(205)) : undefined
    },
  },
  no_words: {
    does: 'Answers 400 with an empty body; nothing is done.',
    met: 'Not met yet, guarded against.',
    answer: () => ({ status: 400 }),
  },
  try_again: {
    does: 'Answers 400 «Возникла системная ошибка. Пожалуйста, повторите попытку.»; nothing is done.',
    met: 'A passing fault under the code of a wrong request.',
    answer: () => problem(400, 'Возникла системная ошибка. Пожалуйста, повторите попытку.'),
  },
  no_list: {
    does: 'Answers 200 without the list expected in `_embedded`.',
    met: 'An answer of a changed or half-working server: it must not read as «nothing found».',
    answer: ({ work }) => {
      const found = listOf(work())
      return found && { status: 200, json: { ...found.json, _embedded: {} } }
    },
  },
  short_page: {
    does: 'Gives a page in the middle one element short and without `_links.next`.',
    met: 'Deep in a large list: stopping at it loses the rest without a word.',
    answer: ({ work }) => {
      const reply = work()
      const found = listOf(reply)
      if (!found || !nextOf(found.json)) return undefined
      const { _links, ...json } = found.json
      const { next: _, ...links } = _links as Record<string, unknown>
      const _embedded = { ...found.embedded, [found.list]: found.items.slice(0, -1) }
      return { ...reply, json: { ...json, _links: links, _embedded } }
    },
  },
  foreign_next: {
    does: 'Gives `_links.next` with a foreign host.',
    met: 'Some servers of amo write another host into the links: only path and query can be trusted.',
    answer: ({ work, ctx }) => {
      const reply = work()
      const found = listOf(reply)
      const next = found && nextOf(found.json)
      if (!found || !next) return undefined
      const links = found.json._links as Record<string, unknown>
      const href = next.replace(ctx.origin, 'https://foreign.invalid')
      return { ...reply, json: { ...found.json, _links: { ...links, next: { href } } } }
    },
  },
  same_page: {
    does: 'Ignores `page`: the first page for ever, each time with a next one.',
    met: 'An address or a server that does not know the parameter.',
    answer: ({ work, ctx }) => {
      if (Number(ctx.query.get('page')) <= 1) return undefined
      ctx.firstPage = true
      return work()
    },
  },
  filters_ignored: {
    does: 'Ignores every filter and returns everything.',
    met: 'A filter the server does not know, or a server that does not know a documented one.',
    answer: ({ work, ctx }) => {
      if (![...ctx.query.keys()].some((key) => key.startsWith('filter['))) return undefined
      ctx.noFilters = true
      return work()
    },
  },
  bad_element: {
    does: 'Gives one element of a list in a broken shape: its `id` a string or missing.',
    met: 'One malformed record among thousands: the rest of the page is good.',
    answer: ({ work, settings }) => {
      const reply = work()
      const found = listOf(reply)
      if (!found || found.items.length === 0) return undefined
      const place = found.items.length >> 1
      const element = found.items[place] as Record<string, unknown>
      const { id, ...rest } = element
      const broken = settings.id === 'missing' ? rest : { ...rest, id: String(id) }
      const items = found.items.with(place, broken)
      return { ...reply, json: { ...found.json, _embedded: { ...found.embedded, [found.list]: items } } }
    },
  },
  accepted_202: {
    does: 'Answers a write with 202 and no body; it is done later or never.',
    met: 'Settings, links and files: accepted is not done, only reading again tells.',
    answer: ({ method, later, settings }) => {
      if (method === 'GET') return undefined
      if (settings.done === 'later') later()
      return { status: 202 }
    },
  },
  renamed: {
    does: 'Answers 401 with an empty HTML body and `x-error: Account not found`; `/oauth2/account/subdomain` tells the new address, which works.',
    met: 'The account has changed its subdomain, or the zone of the address is wrong.',
    answer: ({ ctx }) => {
      if (ctx.path === '/oauth2/account/subdomain' || new URL(ctx.origin).hostname.startsWith('renamed.'))
        return undefined
      return { status: 401, raw: '', type: 'text/html', headers: { 'x-error': 'Account not found' } }
    },
  },
  invalid_scope: {
    does: 'Answers 403 «Invalid scope»; nothing is done.',
    met: 'The integration has not the right for this address; a right added later does not reach existing installs.',
    answer: () => problem(403, 'Invalid scope'),
  },
} satisfies Record<string, Trap>

export type TrapName = keyof typeof TRAPS
