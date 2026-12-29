import { z } from '#zod'

import { readAll, readBody, readList } from './answers.ts'
import { AmoError, isAmoError } from './errors.ts'
import { type EncodedFields, encodeFields, type FieldInputs, findField, type WriteOptions } from './fields.ts'
import { everyOf } from './pages.ts'
import { checkId } from './requests.ts'
import type { Lead } from './shapes/cards.ts'
import type { FieldsOf } from './shapes/common.ts'
import {
  type Account,
  accountShape,
  type Field,
  fieldShape,
  type Person,
  personShape,
  type Pipeline,
  pipelineShape,
  type Stage,
} from './shapes/setup.ts'
import { limited, orGiveUp } from './time.ts'
import type { Parts, Transport } from './transport.ts'

/* FIELDS, STAGES, PEOPLE, THE ACCOUNT ITSELF. amo tells nobody that they have changed, so nothing is copied: it is asked when
   needed and remembered for minutes. What is not in the memory is asked for once more, and when amo is silent the last known
   answer serves, as long as it holds what is looked for. */

export interface Cached {
  /** When amo was asked, milliseconds. */
  at: number
  value: unknown
}

/**
 * Where the answers are remembered: in the process by default, or in a table of the project (`value` is plain JSON).
 * Beside the answers it holds the moments of the last writes, so that those who share it hear of them. The keys start with
 * the address of the account alone: **when another account takes an address, say `forget()`** (or give it a cache of its
 * own). A `get` or `set` that throws means «not remembered» and never fails a call.
 */
export interface Cache {
  get: (key: string) => Promise<Cached | undefined> | Cached | undefined
  set: (key: string, entry: Cached) => Promise<void> | void
}

export interface Checked {
  /** What amo will take, to be written as it is. */
  accepted: FieldInputs
  problems: EncodedFields['problems']
}

/** The parts of the memory. `fields` is every list of custom fields. */
export type Remembered = 'account' | 'fields' | 'pipelines' | 'people'

export interface Directory {
  account: () => Promise<Account>
  /** Of deals, contacts, companies, buyers (`customers`, `segments`) or a list (`{ catalog: id }`). */
  fields: (of: FieldsOf) => Promise<readonly Field[]>
  /** By its id or code; `null`: there is none, amo has just been asked. */
  field: (of: FieldsOf, idOrCode: number | string) => Promise<Field | null>
  pipelines: () => Promise<readonly Pipeline[]>
  /** Both ids are needed: stages 142 and 143 stand in every pipeline. */
  stage: (pipelineId: number, statusId: number) => Promise<Stage | null>
  /** Does the deal lie among the incoming requests? Any `update` of such a deal accepts the request. */
  isIncoming: (lead: Pick<Lead, 'pipeline_id' | 'status_id' | 'responsible_user_id'>) => Promise<boolean>
  /** `null`: amo does not know him any more, or it is 0, which is a robot or nobody. */
  person: (id: number) => Promise<Person | null>
  /** All of them, also the switched-off ones. Slow: some 28 seconds for 340 people. */
  people: () => Promise<readonly Person[]>
  /** Sorts values before a write, for whom a wrong option must cost the field and not the request. */
  check: (of: FieldsOf, inputs: FieldInputs, options?: WriteOptions) => Promise<Checked>
  /**
   * A write of ours has made this old: the next look asks amo, and the old answer serves only while amo is silent or takes
   * longer than two seconds. The library's own writes do it themselves; say it after a write made another way (`call`,
   * `transport`). Nothing named: all of it. `of` narrows `fields` to one kind.
   */
  forget: (what?: Remembered, of?: FieldsOf) => Promise<void>
}

export interface FieldEncoder {
  encode: (of: FieldsOf, inputs: FieldInputs, options?: WriteOptions) => Promise<EncodedFields>
}

const FRESH_MS = 10 * 60_000
/* So long an answer is believed even about what it does not hold: a form with a dead id must not ask amo every time. */
const BELIEVED_MS = 10_000
/* Whoever has an answer that serves does not stand through amo's repeats and time limits: the new one is for the next. */
const PATIENCE_MS = 2000
/* Longer than any silence of amo; an answer still older hides something else. */
const SERVES_MS = 24 * 3_600_000
/* The value of an entry that only says when a write has gone by. */
const WRITTEN = 'written'

export function createMemoryCache(): Cache {
  const entries = new Map<string, Cached>()
  return {
    get: (key) => entries.get(key),
    set(key, entry) {
      entries.set(key, entry)
    },
  }
}

interface Look<T> {
  /** Does the remembered answer know what is being looked for? */
  holds?: (value: T) => boolean
  signal?: AbortSignal
}

type Dictionary<T> = (look?: Look<T>) => Promise<T>

/** What the dictionaries of one account share: the order of questions and writes, and the writes that have gone by. */
interface Memory {
  cache: Cache
  /** A moment of its own for every question and every write: two within one millisecond keep their order. */
  moment: () => number
  /** When the last write of a scope (`people`, `fields leads`) has gone by here. */
  writtenHere: (scopes: readonly string[]) => number
  /** The same or a later one said by those who share the cache; infinite when the cache cannot be asked. */
  written: (scopes: readonly string[]) => Promise<number>
  forget: (scopes: readonly string[]) => Promise<void>
}

/** `false`: not remembered. The answer is at hand all the same, and a write of ours is known here. */
async function keep(cache: Cache, key: string, entry: Cached): Promise<boolean> {
  try {
    await cache.set(key, entry)
    return true
  } catch {
    return false
  }
}

function createMemory(cache: Cache, origin: string): Memory {
  let last = 0
  const moment = (): number => {
    last = Math.max(Date.now(), last + 1)
    return last
  }
  const here = new Map<string, number>()
  const writtenHere = (scopes: readonly string[]): number => Math.max(0, ...scopes.map((scope) => here.get(scope) ?? 0))
  const keyOf = (scope: string): string => `${origin} forgotten ${scope}`

  return {
    cache,
    moment,
    writtenHere,
    async written(scopes) {
      try {
        const shared = await Promise.all(scopes.map(async (scope) => cache.get(keyOf(scope))))
        return Math.max(writtenHere(scopes), ...shared.map((entry) => (entry?.value === WRITTEN ? entry.at : 0)))
      } catch {
        /* Nobody can say whether an answer is older than a write: it is not to be taken for a new one. */
        return Number.POSITIVE_INFINITY
      }
    },
    async forget(scopes) {
      const written = moment()
      for (const scope of scopes) here.set(scope, written)
      await Promise.all(scopes.map(async (scope) => keep(cache, keyOf(scope), { at: written, value: WRITTEN })))
    },
  }
}

function remembered<T>(
  memory: Memory,
  key: string,
  scopes: readonly string[],
  shape: z.ZodType<T>,
  ask: () => Promise<T>,
  patienceMs = PATIENCE_MS,
): Dictionary<T> {
  const { cache } = memory
  let asking: { at: number; answer: Promise<T> } | undefined
  /* The answer last seen here, with the moment its question was asked, and whether the cache refused to take it. */
  let last: { at: number; value: T } | undefined
  let isUnsaved = false

  async function recall(): Promise<typeof last> {
    let entry: Cached | undefined
    try {
      entry = await cache.get(key)
    } catch {
      return last
    }
    if (entry === undefined) return undefined
    /* What could not be written down is newer than what the cache still holds. */
    if (isUnsaved && last && last.at > entry.at) return last
    if (last?.at !== entry.at) {
      const { success, data } = shape.safeParse(entry.value)
      last = success ? { at: entry.at, value: data } : undefined
      isUnsaved = false
    }
    return last
  }

  async function askAnew(at: number): Promise<T> {
    const value = await ask()
    /* Asked before a write, or before an answer that is here already: it goes to who has asked, and is not kept. */
    /* Two programs may meet in one millisecond: then the answer counts as the older one. */
    if ((await memory.written(scopes)) >= at) return value
    const stored = await recall()
    if (stored && stored.at >= at) return value
    last = { at, value }
    isUnsaved = !(await keep(cache, key, last))
    return value
  }

  return async function look({ holds = () => true, signal }: Look<T> = {}): Promise<T> {
    const [known, written] = await Promise.all([recall(), memory.written(scopes)])
    const passed = known ? Math.abs(Date.now() - known.at) : Number.POSITIVE_INFINITY
    /* The answer of before a write stays for when amo is silent, and for that alone. */
    const age = known && known.at <= written ? Math.max(passed, FRESH_MS) : passed
    const serves = known !== undefined && age < SERVES_MS && holds(known.value)
    if (known && age < FRESH_MS && (age < BELIEVED_MS || serves)) return known.value
    const patience = serves ? limited(patienceMs, signal) : undefined
    try {
      signal?.throwIfAborted()
      /* Who asks after a write does not join an older question. */
      const since = Number.isFinite(written) ? written : memory.writtenHere(scopes)
      if (!asking || asking.at < since) {
        const at = memory.moment()
        const answer = askAnew(at).finally(() => {
          if (asking?.at === at) asking = undefined
        })
        asking = { at, answer }
      }
      return await orGiveUp(asking.answer, patience?.signal ?? signal)
    } catch (error) {
      /* Silence, or the caller's deadline. A refusal does not hide behind an old answer. */
      const isSilence = !isAmoError(error) || isAmoError(error, 'unavailable', 'limited')
      if (serves && isSilence) return known.value
      throw error
    } finally {
      patience?.release()
    }
  }
}

export interface Dictionaries {
  account: Dictionary<Account>
  fields: (of: FieldsOf) => Dictionary<Field[]>
  pipelines: Dictionary<Pipeline[]>
  people: Dictionary<Person[]>
  person: (id: number) => Dictionary<Person | null>
  forget: (what?: Remembered, of?: FieldsOf) => Promise<void>
}

const PIPELINES = 'GET /api/v4/leads/pipelines'
const KINDS: readonly Remembered[] = ['account', 'fields', 'pipelines', 'people']

/* A list is by its id: its fields are another dictionary than those of any other. */
const nameOf = (of: FieldsOf): string => (typeof of === 'object' ? `catalog ${of.catalog}` : of)

/** Where the fields of one kind are listed: amo has three shapes of address for it. */
function fieldList(of: FieldsOf): { operation: string; parts: Parts } {
  if (typeof of === 'object') {
    checkId('GET /api/v4/catalogs/{list_id}/custom_fields', of.catalog, 'catalog')
    return { operation: 'GET /api/v4/catalogs/{list_id}/custom_fields', parts: { path: { list_id: of.catalog } } }
  }
  if (of === 'segments') return { operation: 'GET /api/v4/customers/segments/custom_fields', parts: {} }
  return { operation: 'GET /api/v4/{entity_type}/custom_fields', parts: { path: { entity_type: of } } }
}

/** What is known of one account, common to all clients made of one by `with`. */
export function createDictionaries(transport: Transport, cache: Cache, origin: string): Dictionaries {
  const memory = createMemory(cache, origin)
  /* The list of people takes half a minute in a large account: the short first tries would never let it through. */
  const slow = transport.with({ timeoutsMs: [30_000] })

  const lists = new Map<string, Dictionary<Field[]>>()
  function fields(of: FieldsOf): Dictionary<Field[]> {
    const name = nameOf(of)
    const known = lists.get(name)
    if (known) return known
    const { operation, parts } = fieldList(of)
    const scopes = ['fields', `fields ${name}`]
    const asked = remembered(memory, `${origin} ${name} fields`, scopes, z.array(fieldShape), () =>
      everyOf(transport, { operation, key: 'custom_fields', shape: fieldShape, parts }),
    )
    lists.set(name, asked)
    return asked
  }

  const persons = new Map<number, Dictionary<Person | null>>()
  function person(id: number): Dictionary<Person | null> {
    const known = persons.get(id)
    if (known) return known
    const asked = remembered(memory, `${origin} person ${id}`, ['people'], personShape.nullable(), async () => {
      const operation = 'GET /api/v4/users/{id}'
      try {
        return readBody(personShape, operation, await transport.send(operation, { path: { id } }))
      } catch (error) {
        if (isAmoError(error, 'not_found')) return null
        throw error
      }
    })
    persons.set(id, asked)
    return asked
  }

  const account = remembered(memory, `${origin} account`, ['account'], accountShape, async () => {
    const operation = 'GET /api/v4/account'
    const query = { with: 'datetime_settings,amojo_id,drive_url,is_api_filter_enabled' }
    return readBody(accountShape, operation, await transport.send(operation, { query }))
  })
  const pipelines = remembered(memory, `${origin} pipelines`, ['pipelines'], z.array(pipelineShape), async () => {
    const answer = await transport.send(PIPELINES)
    const { elements } = readList('pipelines', PIPELINES, answer)
    /* An account without a pipeline does not exist. */
    if (elements.length === 0) throw new AmoError('unavailable', { operation: PIPELINES, status: answer.status })
    return readAll(pipelineShape, PIPELINES, answer, elements)
  })
  const people = remembered(
    memory,
    `${origin} people`,
    ['people'],
    z.array(personShape),
    () => everyOf(slow, { operation: 'GET /api/v4/users', key: 'users', shape: personShape, parts: {} }),
    /* Half a minute is its usual time and no silence. */
    60_000,
  )

  async function forget(what?: Remembered, of?: FieldsOf): Promise<void> {
    if (what === 'fields' && of) return memory.forget([`fields ${nameOf(of)}`])
    return memory.forget(what ? [what] : KINDS)
  }

  return { account, fields, pipelines, people, person, forget }
}

const stageIn = (all: readonly Pipeline[], pipelineId: number, statusId: number): Stage | undefined =>
  all.find(({ id }) => id === pipelineId)?._embedded.statuses.find(({ id }) => id === statusId)

export function createDirectory(dictionaries: Dictionaries, signal?: AbortSignal): Directory & FieldEncoder {
  const { account, fields, pipelines, people, person, forget } = dictionaries

  async function stage(pipelineId: number, statusId: number): Promise<Stage | null> {
    const holds = (known: Pipeline[]): boolean => stageIn(known, pipelineId, statusId) !== undefined
    return stageIn(await pipelines({ holds, signal }), pipelineId, statusId) ?? null
  }

  async function encode(of: FieldsOf, inputs: FieldInputs, options?: WriteOptions): Promise<EncodedFields> {
    if (Object.keys(inputs).length === 0) return { encoded: [], accepted: {}, problems: [] }
    const holds = (known: Field[]): boolean =>
      encodeFields(known, inputs, options).problems.every(
        ({ code }) => code !== 'unknown_field' && code !== 'no_such_option',
      )
    return encodeFields(await fields(of)({ holds, signal }), inputs, options)
  }

  return {
    account: () => account({ signal }),
    fields: async (of) => fields(of)({ signal }),
    async field(of, idOrCode) {
      const holds = (known: Field[]): boolean => findField(known, idOrCode) !== undefined
      return findField(await fields(of)({ holds, signal }), idOrCode) ?? null
    },
    pipelines: () => pipelines({ signal }),
    stage,
    async isIncoming({ pipeline_id, status_id, responsible_user_id }) {
      if (responsible_user_id === 0) return true
      const found = await stage(pipeline_id, status_id)
      /* «No» would have the request accepted by the next write. */
      if (!found)
        throw new AmoError('not_found', {
          operation: PIPELINES,
          faults: [{ path: 'status_id', code: 'unknown_stage' }],
        })
      return found.type === 1
    },
    person: async (id) => (id === 0 ? null : person(id)({ holds: (known) => known !== null, signal })),
    people: () => people({ signal }),
    async check(of, inputs, options) {
      const { accepted, problems } = await encode(of, inputs, options)
      return { accepted, problems }
    },
    forget,
    encode,
  }
}
