import { z } from '#zod'

import { readBody, readList } from '../answers.ts'
import { AmoError } from '../errors.ts'
import type { Page } from '../pages.ts'
import { checked } from '../requests.ts'
import { softObject } from '../shapes/soft.ts'
import type { Parts, Scalar, Transport } from '../transport.ts'
import { OLD_ROWS, type OldList, type OldRows } from './old-rows.ts'

/* THE LISTS OF THE OLD API, v2: 500 rows a page and only what has changed since a moment (`If-Modified-Since`), which the
   API v4 cannot. Rows come in the order of `updated_at`, then of the id, so the walk goes by the moment and not by the
   number of the page: a row changed meanwhile comes once more at the end, none is lost. Deleted cards and deals among the
   incoming requests are not in them. */

const PAGE = 500
/* The rows of the last second read again, so that one that has left it meanwhile does not take another with it. */
const OVERLAP = 50

interface Since {
  /** Only what was changed at this second or later (seconds, `updated_at`). */
  modifiedSince?: number
  id?: readonly number[]
  /** A person or several: a row of any of them. */
  responsible_user_id?: number | readonly number[]
}

export interface OldFilters {
  leads: Since & { query?: string; status_id?: readonly number[] }
  contacts: Since & { query?: string }
  companies: Since & { query?: string }
  tasks: Since & { type?: 'leads' | 'contacts' | 'companies'; element_id?: readonly number[]; is_completed?: boolean }
  /** Notes are always of one kind of cards. */
  notes: Since & { type: 'leads' | 'contacts' | 'companies' | 'tasks'; element_id?: readonly number[] }
}

export interface OldLists {
  /** `for await (const { items, rejected } of own.old.pages('notes', { type: 'leads' }))`. */
  pages: <W extends OldList>(
    what: W,
    ...options: object extends OldFilters[W] ? [OldFilters[W]?] : [OldFilters[W]]
  ) => AsyncGenerator<Page<OldRows[W]>>
}

const id = z.int().positive()
const ids = z.array(id).readonly().optional()
const since = {
  modifiedSince: z.int().positive().max(99_999_999_999).optional(),
  id: ids,
  responsible_user_id: z
    .union([
      z
        .int()
        .nonnegative()
        .transform((one) => [one]),
      z.array(z.int().nonnegative()).readonly(),
    ])
    .optional(),
}
const card = z.enum(['leads', 'contacts', 'companies'])
const OPTIONS = {
  leads: z.strictObject({ ...since, query: z.string().min(1).optional(), status_id: ids }),
  contacts: z.strictObject({ ...since, query: z.string().min(1).optional() }),
  companies: z.strictObject({ ...since, query: z.string().min(1).optional() }),
  tasks: z.strictObject({ ...since, type: card.optional(), element_id: ids, is_completed: z.boolean().optional() }),
  notes: z.strictObject({ ...since, type: z.enum(['leads', 'contacts', 'companies', 'tasks']), element_id: ids }),
}
const SHAPES: { [K in OldList]: z.ZodType<OldRows[K]> } = OLD_ROWS
const OF = { leads: 'lead', contacts: 'contact', companies: 'company', tasks: 'task' } as const
const NUMBERS = { leads: 2, contacts: 1, companies: 3, tasks: 4 } as const

/* `If-Modified-Since` is «this second or later» for cards and «later than this second» for tasks and notes: for those the
   second before is named. Contacts and companies asked by their ids pass it over altogether, so their rows are chosen
   here, and no more of them are asked than one page holds. */
const LATER_THAN: ReadonlySet<OldList> = new Set(['tasks', 'notes'])
const passesOver = (what: OldList, only: readonly number[] | undefined): boolean =>
  only !== undefined && (what === 'contacts' || what === 'companies')

/* The order the walk stands on. */
const placed = softObject({ id, updated_at: z.int() })

interface Asked {
  query: NonNullable<Parts['query']>
  modifiedSince: number | undefined
  /** amo passes `If-Modified-Since` over for these. */
  isDeaf: boolean
  /** amo ignores a filter it does not know and returns everything. */
  fits: (row: Record<string, unknown>) => boolean
}

const among = (list: readonly number[] | undefined, value: unknown): boolean =>
  list === undefined || (typeof value === 'number' && list.includes(value))

function asked(what: OldList, options: unknown): Asked | null {
  const operation = `GET /api/v2/${what}`
  const { modifiedSince, ...filters } = checked(operation, OPTIONS[what], options)
  if (Object.values(filters).some((value) => Array.isArray(value) && value.length === 0)) return null
  if (passesOver(what, filters.id) && filters.id!.length > PAGE) {
    throw new AmoError('invalid', { operation, faults: [{ path: 'id', code: 'too_many', max: PAGE }] })
  }
  const {
    id: only,
    responsible_user_id,
    query,
    status_id,
    element_id,
    type,
    is_completed,
  } = {
    query: undefined,
    status_id: undefined,
    element_id: undefined,
    type: undefined,
    is_completed: undefined,
    ...filters,
  }
  const wanted: Record<string, Scalar | readonly Scalar[] | undefined> = {
    'id[]': only,
    'responsible_user_id[]': responsible_user_id,
    query,
    'status[]': status_id,
    'element_id[]': element_id,
    type: type && OF[type],
    'filter[status][]': is_completed === undefined ? undefined : Number(is_completed),
  }
  return {
    query: wanted,
    modifiedSince,
    isDeaf: passesOver(what, only),
    fits: (row) =>
      among(only, row.id) &&
      among(status_id, row.status_id) &&
      among(element_id, row.element_id) &&
      among(responsible_user_id, row.responsible_user_id) &&
      (is_completed === undefined || row.is_completed === is_completed) &&
      (type === undefined || (what !== 'notes' && what !== 'tasks') || row.element_type === NUMBERS[type]),
  }
}

export function createOldLists(transport: Transport): OldLists {
  async function* walk<W extends OldList>(what: W, options: unknown): AsyncGenerator<Page<OldRows[W]>> {
    const operation = `GET /api/v2/${what}`
    const request = asked(what, options)
    if (!request) return
    const shape = SHAPES[what]
    const failed = (code: string): AmoError =>
      new AmoError('unavailable', { operation, faults: [{ path: '_embedded.items', code }] })
    const { isDeaf, modifiedSince } = request
    let from = isDeaf ? undefined : modifiedSince
    /* The rows taken whose `updated_at` is `from`, the offset within that second, the first row of the page before. */
    const seen = new Set<number>()
    let offset = 0
    let first: number | undefined
    let firstAt = 0
    for (;;) {
      const named = from === undefined ? undefined : from - (LATER_THAN.has(what) ? 1 : 0)
      const headers = named === undefined ? undefined : { 'if-modified-since': new Date(named * 1000).toUTCString() }
      const query = { ...request.query, limit_rows: PAGE, limit_offset: offset }
      // oxlint-disable-next-line no-await-in-loop -- the next page is asked for when the caller has taken this one
      const answer = await transport.send(operation, { query, headers })
      /* The old API names its list `items` for every kind. */
      const { elements } = readList('items', operation, answer)
      if (elements.length === 0) return
      const rows = elements.map((element) => ({
        element,
        at: readBody(placed, operation, { ...answer, body: element }),
      }))
      const isOrdered = rows.every(({ at }, index) => {
        const before = rows[index - 1]?.at
        return (
          !before || at.updated_at > before.updated_at || (at.updated_at === before.updated_at && at.id > before.id)
        )
      })
      if (!isOrdered) throw failed('unordered')
      const earliest = from ?? 0
      if (rows.some(({ at }) => at.updated_at < earliest)) throw failed('filter_ignored')
      const isSeen = (at: { id: number; updated_at: number }): boolean => at.updated_at === from && seen.has(at.id)
      /* A page that starts past what was taken: rows have left this second and others moved up past the offset. */
      if (offset > 0 && !isSeen(rows[0]!.at)) {
        offset = 0
        continue
      }
      const fresh = rows.filter(({ at }) => !isSeen(at))
      /* The same first row further on: a server that passes over `offset`. */
      const isSame = offset > firstAt && rows[0]!.at.id === first
      first = rows[0]!.at.id
      firstAt = offset
      if (fresh.length === 0) {
        if (elements.length < PAGE) return
        if (isSame) throw failed('same_page')
        offset += elements.length - OVERLAP
        continue
      }
      const read = fresh.map(({ element }) => ({ element, item: shape.safeParse(element).data }))
      const rejected = read.filter(({ item }) => item === undefined).map(({ element }) => element)
      const items = read.flatMap(({ item }) => (item === undefined ? [] : [item]))
      if (items.length === 0) throw failed('unreadable')
      if (!items.some((item) => request.fits(item))) throw failed('filter_ignored')
      const kept = items.filter((item) => request.fits(item))
      const wanted = isDeaf ? kept.filter((item) => item.updated_at >= (modifiedSince ?? 0)) : kept
      /* A page may come a little short although there is more; one at most half full is the last. */
      const hasNext = !isDeaf && elements.length > PAGE / 2
      if (wanted.length > 0 || rejected.length > 0) yield { items: wanted, rejected, count: elements.length, hasNext }
      if (!hasNext) return
      const second = fresh.at(-1)!.at.updated_at
      if (second !== from) seen.clear()
      for (const { at } of fresh) if (at.updated_at === second) seen.add(at.id)
      from = second
      offset = Math.max(0, seen.size - OVERLAP)
    }
  }

  return { pages: (what, ...[options]) => walk(what, options ?? {}) }
}
