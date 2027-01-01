// The ways amo misbehaves, each one entry: what it does, when it is met, and how the server does it.

import { driveFault } from './drive.ts'
import { matched } from './list.ts'
import { htmlPage, isObject, numbered, problem, requestId, type Ctx, type Reply } from './reply.ts'

export interface TrapSettings {
  /** `gateway_timeout`: milliseconds before the 504. */
  wait?: number
  /** `unavailable`: the status of the page. `switched_off`: of the refusal, 400 by default. */
  status?: number
  /** `switched_off`: amo's words, «Customers disabled» by default. */
  text?: string
  /** `accepted_202`: whether the write is done after the next request or not at all (the default). */
  done?: 'later' | 'never'
  /** `bad_element`: what is wrong with the id; a string by default. */
  id?: 'string' | 'missing'
  /** `heavy_range`: how many seconds of a filter by time amo still answers for, a day by default. */
  wider?: number
  /** `heavy_range`: told, the range is heavy when it holds more elements than this, however wide it is. */
  rows?: number
  /** `heavy_range`: only a list ordered by `id` does not answer; by another order amo gives its page at once. */
  byId?: boolean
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
      if (method === 'PATCH' && entity === 'leads') {
        /* Of one deal it says the words alone; of several it names each refused one. */
        if (ctx.path !== '/api/v4/leads' || !Array.isArray(ctx.body)) return problem(400, 'Not enough rights')
        const errors = Object.fromEntries(
          ctx.body.map((one) => [isObject(one) ? String(one.id) : '', 'Not enough rights']),
        )
        return {
          status: 400,
          json: { errors, title: 'Bad Request', status: 400, detail: 'Invalid request body' },
        }
      }
      if (method !== 'POST' || ctx.path.endsWith('/notes') || ctx.path.endsWith('/link')) return undefined
      if (entity === 'leads') return problem(400, 'Payment Required')
      return entity === 'contacts' || entity === 'companies' ? problem(400, numbered(205)) : undefined
    },
  },
  file_not_found: {
    does: 'Answers 404 «File not found.» as JSON; nothing is done.',
    met: 'Now and then, of an account that is there.',
    answer: () => problem(404, 'File not found.'),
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
    does: 'Ignores `page` (of the files of a card `before_id`): the first page for ever, each time with a next one.',
    met: 'An address or a server that does not know the parameter.',
    answer: ({ work, ctx }) => {
      if (Number(ctx.query.get('page')) <= 1 && !ctx.query.has('before_id')) return undefined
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
  whole_bin: {
    does: 'Gives the contacts and companies of the bin whole, with `is_deleted: false`: as living ones.',
    met: 'A living account, told by a program: every one of its 42 contacts and 7 companies there.',
    answer: ({ work, ctx }) => {
      const isBin = (ctx.query.get('with') ?? '').split(',').includes('only_deleted')
      if (!isBin || !/\/(?:contacts|companies)$/u.test(ctx.path)) return undefined
      ctx.wholeBin = true
      return work()
    },
  },
  bad_element: {
    does: 'Gives one element of a list in a broken shape: its `id` a string (of an event a number) or missing.',
    met: 'One malformed record among thousands: the rest of the page is good.',
    answer: ({ work, settings }) => {
      const reply = work()
      const found = listOf(reply)
      if (!found || found.items.length === 0) return undefined
      const place = found.items.length >> 1
      const element = found.items[place] as Record<string, unknown>
      const { id, ...rest } = element
      const broken = settings.id === 'missing' ? rest : { ...rest, id: typeof id === 'number' ? String(id) : 0 }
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
  request_stays: {
    does: 'Does the write, and leaves the record of an incoming request in the list although its deal has moved on.',
    met: 'Living accounts, told by two programs: a form still listed whose deal stood in 142. The cause is not known.',
    answer: ({ method, work, ctx }) => {
      if (method === 'GET') return undefined
      const before = [...ctx.world.unsorted]
      const reply = work()
      for (const [uid, record] of before) ctx.world.unsorted.set(uid, record)
      return reply
    },
  },
  key_refused_here: {
    does: 'Answers 401 «Access denied.» to the method it is set on; the key is good, `GET /api/v4/account` opens to it.',
    met: '`POST /api/v4/short_links` of a working integration, a dozen times in half a year; the cause was never found.',
    answer: ({ ctx }) => (ctx.path === '/api/v4/account' ? undefined : problem(401, 'Access denied.')),
  },
  ip_refused: {
    does: 'Answers 401 to everything, the exchange of keys too («Некорректные учетные данные»).',
    met: 'The administrator of the account lets the API in only from listed addresses, and the request comes from another.',
    answer: ({ ctx }) =>
      ctx.path === '/oauth2/access_token'
        ? { status: 401, json: { title: 'Некорректные учетные данные', status: 401 } }
        : problem(401, 'Invalid user name or password'),
  },
  admin_only: {
    does: 'Answers 403 «Admin access only» to the addresses of users.',
    met: 'The person whose key it is has no rights of an administrator.',
    answer: ({ ctx }) => (ctx.path.startsWith('/api/v4/users') ? problem(403, 'Admin access only') : undefined),
  },
  switched_off: {
    does: 'Refuses with the words amo has for a function that is off; `text` and `status` choose them.',
    met: 'Customers are switched off or stand in another mode, the paid filter is not bought, the integration lacks a widget or a channel.',
    answer: ({ settings }) => problem(settings.status ?? 400, settings.text ?? 'Customers disabled'),
  },
  renamed: {
    does: 'Answers 401 with an empty HTML body and `x-error: Account not found`; `/oauth2/account/subdomain` tells the new address, which works; an exchange of keys at the old one is 404.',
    met: 'The account has changed its subdomain, or the zone of the address is wrong.',
    answer: ({ ctx }) => {
      if (ctx.path.startsWith('/oauth2/') || new URL(ctx.origin).hostname.startsWith('renamed.')) return undefined
      return { status: 401, raw: '', type: 'text/html', headers: { 'x-error': 'Account not found' } }
    },
  },
  quota_full: {
    does: 'Answers 402 «Upload limit exceeded» to a new upload session.',
    met: 'The token of a person when the Drive quota is used up; the key of an integration is not stopped.',
    answer: ({ ctx }) =>
      ctx.path === '/v1.0/sessions' ? driveFault(402, 'ErrPaymentRequired', 208, 'Upload limit exceeded') : undefined,
  },
  session_gone: {
    does: 'Forgets the upload session a part is sent to: the part is answered 404.',
    met: 'A session older than 24 hours. Not seen by ourselves: the reference says so.',
    answer: ({ ctx, work }) => {
      if (!ctx.path.startsWith('/upload/')) return undefined
      const session = ctx.world.drive.sessions.get(Number(ctx.params[0]?.split('.')[0]))
      if (session) session.created_at = Number.NEGATIVE_INFINITY
      return work()
    },
  },
  call_not_found: {
    does: 'Answers a call with 400 «Entity not found» (263) although the card is there; nothing is done.',
    met: 'amo’s search does not see a contact made a few seconds before.',
    answer: ({ ctx }) => {
      if (ctx.path !== '/api/v4/calls' || !Array.isArray(ctx.body)) return undefined
      const body: unknown[] = ctx.body
      const errors = body.map((item, index) => ({
        status: 263,
        detail: 'Entity not found',
        request_id: requestId(item, index),
      }))
      return { status: 400, json: { _total_items: 0, errors, _embedded: { calls: [] } } }
    },
  },
  invalid_scope: {
    does: 'Answers 403 «Invalid scope»; nothing is done.',
    met: 'The integration has not the right for this address; a right added later does not reach existing installs.',
    answer: () => problem(403, 'Invalid scope'),
  },
  loose_seconds: {
    does: 'Orders the events of one second anew for every depth of a page: pages repeat some and leave some out.',
    met: 'Small pages of a second of 134 events lost 7 of them, the same ones every time; pages of 50 and more none.',
    answer: ({ ctx, work }) => {
      if (ctx.path !== '/api/v4/events') return undefined
      ctx.ties = Number(ctx.query.get('page') ?? 1) * Number(ctx.query.get('limit') ?? 100)
      return work()
    },
  },
  heavy_range: {
    does: 'Never answers a list filtered by a range of `updated_at` or `created_at` wider than `wider` seconds, or, told `rows`, holding more elements than that; only ordered by `id`, told `byId`; with `status` (504) it answers that instead.',
    met: 'A month of a busy account hangs, or gives 504 after 20 s, while half of it answers at once. Where a bulk change lies, a page by `id` hangs and the same page by `updated_at` takes 0.3 s.',
    answer: ({ ctx, settings, work }) => {
      const span = (name: string) => {
        const from = ctx.query.get(`filter[${name}][from]`)
        return from === null
          ? 0
          : Number(ctx.query.get(`filter[${name}][to]`) ?? Number.POSITIVE_INFINITY) - Number(from)
      }
      const widest = Math.max(span('updated_at'), span('created_at'))
      if (settings.byId && !ctx.query.has('order[id]')) return undefined
      if (settings.rows === undefined ? widest <= (settings.wider ?? 86_400) : widest === 0) return undefined
      /* How much the range holds is known once the answer is made. */
      if (settings.rows !== undefined && (work(), (matched.get(ctx) ?? 0) <= settings.rows)) return undefined
      return settings.status === undefined ? { status: 0, drop: 'hang' } : htmlPage(settings.status)
    },
  },
} satisfies Record<string, Trap>

export type TrapName = keyof typeof TRAPS
