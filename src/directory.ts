import { z } from 'zod'

import { readAll, readBody, readList } from './answers.ts'
import { AmoError, isAmoError } from './errors.ts'
import { type EncodedFields, encodeFields, type FieldInputs, findField, type WriteOptions } from './fields.ts'
import { everyOf } from './pages.ts'
import { checkId } from './requests.ts'
import {
  type Account,
  accountShape,
  type Field,
  fieldShape,
  type FieldsOf,
  type Lead,
  type Person,
  personShape,
  type Pipeline,
  pipelineShape,
  type Stage,
} from './shapes.ts'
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

/** Where the answers are remembered: in the process by default, or in a table of the project (`value` is plain JSON). */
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
   * A write of ours has made this old: the next look asks amo, and the old answer serves only while amo is silent. The
   * library's own writes do it themselves; say it after a write made another way (`call`, `transport`). Nothing named:
   * all of it. `of` narrows `fields` to one kind.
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

type Dictionary<T> = ((look?: Look<T>) => Promise<T>) & { forget: () => Promise<void> }

function remembered<T>(
  cache: Cache,
  key: string,
  shape: z.ZodType<T>,
  ask: () => Promise<T>,
  patienceMs = PATIENCE_MS,
): Dictionary<T> {
  let asking: Promise<T> | undefined
  let last: { at: number; value: T } | undefined
  /* How many writes have gone by, and whether the answer at hand was asked before the last of them. */
  let writes = 0
  let isOutdated = false

  async function recall(): Promise<typeof last> {
    const entry = await cache.get(key)
    if (entry === undefined) return undefined
    if (last?.at !== entry.at) {
      const { success, data } = shape.safeParse(entry.value)
      last = success ? { at: entry.at, value: data } : undefined
    }
    return last
  }

  async function askAnew(): Promise<T> {
    /* The moment of the question: an answer that was long on its way must not pass for a newer one. */
    const at = Date.now()
    const asked = writes
    const value = await ask()
    /* Asked before a write: it goes to who has asked, and is not kept. */
    if (asked !== writes) return value
    isOutdated = false
    try {
      await cache.set(key, { at, value })
    } catch {
      /* The answer is at hand; that it could not be written down is no fault of it. */
    }
    return value
  }

  async function look({ holds = () => true, signal }: Look<T> = {}): Promise<T> {
    const known = await recall()
    const passed = known ? Math.abs(Date.now() - known.at) : Number.POSITIVE_INFINITY
    const age = isOutdated ? Math.max(passed, FRESH_MS) : passed
    const serves = known !== undefined && age < SERVES_MS && holds(known.value)
    if (known && age < FRESH_MS && (age < BELIEVED_MS || serves)) return known.value
    const patience = serves ? limited(patienceMs, signal) : undefined
    try {
      signal?.throwIfAborted()
      if (!asking) {
        const mine: Promise<T> = askAnew().finally(() => {
          if (asking === mine) asking = undefined
        })
        asking = mine
      }
      return await orGiveUp(asking, patience?.signal ?? signal)
    } catch (error) {
      /* Silence, or the caller's deadline. A refusal does not hide behind an old answer. */
      const isSilence = !isAmoError(error) || isAmoError(error, 'unavailable', 'limited')
      if (serves && isSilence) return known.value
      throw error
    } finally {
      patience?.release()
    }
  }

  async function forget(): Promise<void> {
    writes += 1
    isOutdated = true
    /* Who asks from now on does not join an older question. */
    asking = undefined
    try {
      const entry = await cache.get(key)
      /* Those who share the cache ask too; the answer itself stays for when amo is silent. */
      if (entry) await cache.set(key, { at: Math.min(entry.at, Date.now() - FRESH_MS), value: entry.value })
    } catch {
      /* Here it is old already. */
    }
  }

  return Object.assign(look, { forget })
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
/* A list is by its id: its fields are another dictionary than those of any other. */
const FIXED_FIELDS = ['leads', 'contacts', 'companies', 'customers', 'segments'] as const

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
  const lists = new Map<string, Dictionary<Field[]>>()
  function fields(of: FieldsOf): Dictionary<Field[]> {
    const name = typeof of === 'object' ? `catalog ${of.catalog}` : of
    const known = lists.get(name)
    if (known) return known
    const { operation, parts } = fieldList(of)
    const asked = remembered(cache, `${origin} ${name} fields`, z.array(fieldShape), () =>
      everyOf(transport, { operation, key: 'custom_fields', shape: fieldShape, parts }),
    )
    lists.set(name, asked)
    return asked
  }

  const persons = new Map<number, Dictionary<Person | null>>()
  function person(id: number): Dictionary<Person | null> {
    const known = persons.get(id)
    if (known) return known
    const asked = remembered(cache, `${origin} person ${id}`, personShape.nullable(), async () => {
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

  const account = remembered(cache, `${origin} account`, accountShape, async () => {
    const operation = 'GET /api/v4/account'
    const query = { with: 'datetime_settings,amojo_id,drive_url,is_api_filter_enabled' }
    return readBody(accountShape, operation, await transport.send(operation, { query }))
  })
  const pipelines = remembered(cache, `${origin} pipelines`, z.array(pipelineShape), async () => {
    const answer = await transport.send(PIPELINES)
    const { elements } = readList('pipelines', PIPELINES, answer)
    /* An account without a pipeline does not exist. */
    if (elements.length === 0) throw new AmoError('unavailable', { operation: PIPELINES, status: answer.status })
    return readAll(pipelineShape, PIPELINES, answer, elements)
  })
  const people = remembered(
    cache,
    `${origin} people`,
    z.array(personShape),
    () => everyOf(transport, { operation: 'GET /api/v4/users', key: 'users', shape: personShape, parts: {} }),
    /* Half a minute is its usual time and no silence. */
    60_000,
  )

  async function forget(what?: Remembered, of?: FieldsOf): Promise<void> {
    const old: { forget: () => Promise<void> }[] = []
    if (what === undefined || what === 'account') old.push(account)
    if (what === undefined || what === 'pipelines') old.push(pipelines)
    if (what === undefined || what === 'people') old.push(people, ...persons.values())
    if (what === undefined || what === 'fields') {
      if (of) old.push(fields(of))
      else {
        /* Also those this client has not asked for: a cache may be shared. */
        for (const kind of FIXED_FIELDS) fields(kind)
        old.push(...lists.values())
      }
    }
    await Promise.all(old.map((dictionary) => dictionary.forget()))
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
