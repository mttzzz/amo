import { z } from 'zod'

import { readAll, readBody, readList } from './answers.ts'
import { AmoError, isAmoError } from './errors.ts'
import { type EncodedFields, encodeFields, type FieldInputs, findField, type WriteOptions } from './fields.ts'
import { everyOf } from './pages.ts'
import {
  type Account,
  accountShape,
  type EntityType,
  type Field,
  fieldShape,
  type Lead,
  type Person,
  personShape,
  type Pipeline,
  pipelineShape,
  type Stage,
} from './shapes.ts'
import { type Transport, withDeadline } from './transport.ts'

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

export interface Directory {
  account: () => Promise<Account>
  fields: (entity: EntityType) => Promise<readonly Field[]>
  /** By its id or code; `null`: there is none, amo has just been asked. */
  field: (entity: EntityType, idOrCode: number | string) => Promise<Field | null>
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
  check: (entity: EntityType, inputs: FieldInputs, options?: WriteOptions) => Promise<Checked>
}

export interface FieldEncoder {
  encode: (entity: EntityType, inputs: FieldInputs, options?: WriteOptions) => Promise<EncodedFields>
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

/** The answer, or the caller's own reason when his deadline comes first. The question itself goes on for the others. */
async function orGiveUp<T>(asking: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return asking
  const { promise, reject } = Promise.withResolvers<never>()
  const giveUp = (): void => reject(signal.reason)
  signal.addEventListener('abort', giveUp, { once: true })
  try {
    return await Promise.race([asking, promise])
  } finally {
    signal.removeEventListener('abort', giveUp)
  }
}

interface Look<T> {
  /** Does the remembered answer know what is being looked for? */
  holds?: (value: T) => boolean
  signal?: AbortSignal
}

type Dictionary<T> = (look?: Look<T>) => Promise<T>

function remembered<T>(
  cache: Cache,
  key: string,
  shape: z.ZodType<T>,
  ask: () => Promise<T>,
  patienceMs = PATIENCE_MS,
): Dictionary<T> {
  let asking: Promise<T> | undefined
  let last: { at: number; value: T } | undefined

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
    const value = await ask()
    try {
      await cache.set(key, { at, value })
    } catch {
      /* The answer is at hand; that it could not be written down is no fault of it. */
    }
    return value
  }

  return async ({ holds = () => true, signal } = {}) => {
    const known = await recall()
    const age = known ? Math.abs(Date.now() - known.at) : Number.POSITIVE_INFINITY
    const serves = known !== undefined && age < SERVES_MS && holds(known.value)
    if (known && age < FRESH_MS && (age < BELIEVED_MS || serves)) return known.value
    try {
      signal?.throwIfAborted()
      asking ??= askAnew().finally(() => {
        asking = undefined
      })
      return await orGiveUp(asking, serves ? withDeadline(patienceMs, signal) : signal)
    } catch (error) {
      /* Silence, or the caller's deadline. A refusal does not hide behind an old answer. */
      const isSilence = !isAmoError(error) || isAmoError(error, 'unavailable', 'limited')
      if (serves && isSilence) return known.value
      throw error
    }
  }
}

export interface Dictionaries {
  account: Dictionary<Account>
  fields: Record<EntityType, Dictionary<Field[]>>
  pipelines: Dictionary<Pipeline[]>
  people: Dictionary<Person[]>
  person: (id: number) => Dictionary<Person | null>
}

const PIPELINES = 'GET /api/v4/leads/pipelines'

/** What is known of one account, common to all clients made of one by `with`. */
export function createDictionaries(transport: Transport, cache: Cache, origin: string): Dictionaries {
  const fieldsOf = (entity: EntityType) =>
    remembered(cache, `${origin} ${entity} fields`, z.array(fieldShape), () =>
      everyOf(transport, {
        operation: 'GET /api/v4/{entity_type}/custom_fields',
        key: 'custom_fields',
        shape: fieldShape,
        parts: { path: { entity_type: entity } },
      }),
    )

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

  return {
    account: remembered(cache, `${origin} account`, accountShape, async () => {
      const operation = 'GET /api/v4/account'
      const query = { with: 'datetime_settings,amojo_id,drive_url' }
      return readBody(accountShape, operation, await transport.send(operation, { query }))
    }),
    fields: { leads: fieldsOf('leads'), contacts: fieldsOf('contacts'), companies: fieldsOf('companies') },
    pipelines: remembered(cache, `${origin} pipelines`, z.array(pipelineShape), async () => {
      const answer = await transport.send(PIPELINES)
      const { elements } = readList('pipelines', PIPELINES, answer)
      /* An account without a pipeline does not exist. */
      if (elements.length === 0) throw new AmoError('unavailable', { operation: PIPELINES, status: answer.status })
      return readAll(pipelineShape, PIPELINES, answer, elements)
    }),
    people: remembered(
      cache,
      `${origin} people`,
      z.array(personShape),
      () => everyOf(transport, { operation: 'GET /api/v4/users', key: 'users', shape: personShape, parts: {} }),
      /* Half a minute is its usual time and no silence. */
      60_000,
    ),
    person,
  }
}

const stageIn = (all: readonly Pipeline[], pipelineId: number, statusId: number): Stage | undefined =>
  all.find(({ id }) => id === pipelineId)?._embedded.statuses.find(({ id }) => id === statusId)

export function createDirectory(dictionaries: Dictionaries, signal?: AbortSignal): Directory & FieldEncoder {
  const { account, fields, pipelines, people, person } = dictionaries

  async function stage(pipelineId: number, statusId: number): Promise<Stage | null> {
    const holds = (known: Pipeline[]): boolean => stageIn(known, pipelineId, statusId) !== undefined
    return stageIn(await pipelines({ holds, signal }), pipelineId, statusId) ?? null
  }

  async function encode(entity: EntityType, inputs: FieldInputs, options?: WriteOptions): Promise<EncodedFields> {
    if (Object.keys(inputs).length === 0) return { encoded: [], accepted: {}, problems: [] }
    const holds = (known: Field[]): boolean =>
      encodeFields(known, inputs, options).problems.every(
        ({ code }) => code !== 'unknown_field' && code !== 'no_such_option',
      )
    return encodeFields(await fields[entity]({ holds, signal }), inputs, options)
  }

  return {
    account: () => account({ signal }),
    fields: (entity) => fields[entity]({ signal }),
    async field(entity, idOrCode) {
      const holds = (known: Field[]): boolean => findField(known, idOrCode) !== undefined
      return findField(await fields[entity]({ holds, signal }), idOrCode) ?? null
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
    async check(entity, inputs, options) {
      const { accepted, problems } = await encode(entity, inputs, options)
      return { accepted, problems }
    },
    encode,
  }
}
