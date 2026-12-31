import { type Amo, isAmoError } from '../../src/index.ts'
import type { Seed } from '../../src/test/index.ts'

/* TWO SIDES OF ONE CONVERSATION, the real amo and the test server, and what their answers have in common. */

export type Json = Record<string, any>
export interface Reply {
  status: number
  type: string | undefined
  body: any
}
export interface Side {
  /** `path` of the account, or a whole address of Drive. A form (`URLSearchParams`) goes as amo's own page sends it. */
  ask: (method: string, path: string, body?: unknown) => Promise<Reply>
  /** From now on this number is called so in what is compared. */
  name: (as: string, id: number | undefined) => number
  names: Map<number, string>
}
/** Notes an answer under a name: it is compared with that of the other side. What is not told only prepares. */
export type Tell = (what: string, reply: Reply) => void

export interface Section {
  /** What the test server starts with; in the real account `prepare` makes the same. */
  seed?: Seed
  prepare?: (real: Side) => Promise<void>
  /** Questions to the bare addresses. */
  talk?: (side: Side, tell: Tell) => Promise<void>
  /** The library at work; what it resolves with is compared key by key. */
  work?: (amo: Amo) => Promise<Json>
  /** Everything that is not a deal, a contact or a company: those are taken away for you. */
  cleanUp?: (real: Side, amo: Amo) => Promise<void>
}

/** `mayAsk` throws when the run has been told to end. */
export function sideOf(at: string, bearer: string, pauseMs: number, mayAsk = () => {}): Side {
  const names = new Map<number, string>()
  return {
    names,
    name(as, id) {
      /* Without an id the answers that follow differ, and that is what we want to see. */
      if (id !== undefined && id > 1000) names.set(id, as)
      return id ?? 0
    },
    async ask(method, path, body) {
      await Bun.sleep(pauseMs)
      mayAsk()
      const isForm = body instanceof URLSearchParams
      const headers: Record<string, string> = { authorization: `Bearer ${bearer}` }
      if (!isForm) headers['content-type'] = 'application/json'
      if (!path.startsWith('/api/')) headers['x-requested-with'] = 'XMLHttpRequest'
      /* Drive of the test server is served without TLS. */
      const response = await fetch(/^https?:/u.test(path) ? path : at + path, {
        method,
        headers,
        ...(body !== undefined && { body: isForm || typeof body === 'string' ? body : JSON.stringify(body) }),
      })
      const text = await response.text()
      let parsed: unknown = text
      try {
        parsed = JSON.parse(text)
      } catch {}
      return {
        status: response.status,
        type: response.headers.get('content-type')?.split(';')[0],
        body: text === '' ? '' : parsed,
      }
    },
  }
}

/* amo does some of what it has answered a moment later: a tie and an untie (202), what a deletion takes off the links, the
   index of the search. A question that depends on such a write is asked again until it shows what the write makes, for so
   long at most: what differs then is a difference. */
const SETTLES_MS = 20_000

export async function until<T>(what: string, read: () => Promise<T>, isThere: (value: T) => boolean): Promise<T> {
  const end = Date.now() + SETTLES_MS
  for (;;) {
    const value = await read()
    if (isThere(value)) return value
    if (Date.now() >= end) {
      console.error(`${what}: waited ${SETTLES_MS / 1000} s in vain`)
      return value
    }
    await Bun.sleep(500)
  }
}

/** The types of the events of a field carry its id: named as other ids are. */
export const fieldTypes = (text: string, names: Map<number, string>) =>
  text.replaceAll(/custom_field_(?<id>\d+)_/gu, (word, id) => `custom_field_${names.get(Number(id)) ?? id}_`)

/** Events without their ids and times, in one order: within a second amo has none. */
export function summaries(events: Json[], names: Map<number, string>): unknown[] {
  const values = (list: Json[]) =>
    list.map((one) => (one.task_deadline ? { task_deadline: { timestamp: '<moment>' } } : one))
  return events
    .map((one) => [
      fieldTypes(one.type, names),
      one.entity_type,
      one.created_by === 0 ? 'robot' : 'person',
      values(one.value_after),
      values(one.value_before),
    ])
    .toSorted((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
}

/** What must be the same on both sides: ids by their names, moments and links left out. */
export function comparable({ names }: Side, value: any, name = ''): any {
  if (Array.isArray(value)) return value.map((item) => comparable({ names } as Side, item, name))
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([inner]) => inner !== '_links')
        .map(([inner, item]) => [names.get(Number(inner)) ?? inner, comparable({ names } as Side, item, inner)]),
    )
  }
  if (typeof value === 'number') {
    if (/_at$|last_modified/u.test(name)) return '<moment>'
    return names.get(value) ?? (/(?:^|_)id$/u.test(name) && value > 0 ? '<id>' : value)
  }
  if (name === 'uid') return '<uid>'
  if (typeof value === 'string' && /^Cannot \w+ http/u.test(value)) return '<cannot>'
  return value
}

export function* differences(real: any, ours: any, path = ''): Generator<string> {
  const isTree = (value: unknown): value is Json => typeof value === 'object' && value !== null
  if (isTree(real) && isTree(ours) && Array.isArray(real) === Array.isArray(ours)) {
    for (const inner of new Set([...Object.keys(real), ...Object.keys(ours)])) {
      yield* differences(real[inner], ours[inner], path === '' ? inner : `${path}.${inner}`)
    }
  } else if (JSON.stringify(real) !== JSON.stringify(ours)) {
    const show = (value: unknown) => (value === undefined ? 'absent' : JSON.stringify(value)?.slice(0, 160))
    yield `    ${path}: amo ${show(real)}, we ${show(ours)}`
  }
}

export const first = (reply: Reply, list: string): Json | undefined => reply.body?._embedded?.[list]?.[0]
/** What became of a call of the library: `taken`, or the kind and the faults of the refusal. */
export const refusal = (asking: Promise<unknown>): Promise<unknown> =>
  asking.then(
    () => 'taken',
    (error: unknown) =>
      isAmoError(error) ? `${error.kind} ${error.faults.map(({ path, code }) => path + code).join()}` : error,
  )
