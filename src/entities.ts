import { z } from 'zod'

import { readBody, readList } from './answers.ts'
import type { Directory, FieldEncoder } from './directory.ts'
import { AmoError, type Fault } from './errors.ts'
import { type EncodedField, type FieldInput, type FieldInputs, phonesOf, type WriteOptions } from './fields.ts'
import {
  cardPages,
  type LeadListOptions,
  type leadListOptions,
  type ListOptions,
  listOptions,
  timeShape,
} from './filters.ts'
import { Draft, NAME_LIMIT } from './inputs.ts'
import { createLinks, type Links } from './links.ts'
import { createNotes, type Notes } from './notes.ts'
import { inRange, type ListRequest, type Page, pagesOf, rangeQuery, type TimeRange } from './pages.ts'
import { type Changed, changeMany, checked, checkId, saysNothing, writeMany } from './requests.ts'
import type { EntityType, Field, FilledField } from './shapes.ts'
import type { Transport } from './transport.ts'

/* DEALS, CONTACTS AND COMPANIES. The three have the same methods and differ in what is linked to them. */

interface Card {
  id: number
  name: string | null
  responsible_user_id: number
  created_at: number
  updated_at: number
  custom_fields_values: readonly FilledField[] | null
  _embedded: object
}

/* These words of `with` add a key to the card itself, the others a list in `_embedded`. */
type OnCard = 'source_id' | 'is_price_modified_by_robot'
/* A deal without a source has none of its own even when asked. */
type MayBeAbsent = 'source'
const ON_CARD: ReadonlySet<string> = new Set<OnCard>(['source_id', 'is_price_modified_by_robot'])
const ABSENT: ReadonlySet<string> = new Set<MayBeAbsent>(['source'])

/** A card with what was asked for by `with`: it is there, even when empty. */
export type Embedding<T extends Card, K extends string> = T & {
  _embedded: { [P in Exclude<K, OnCard | MayBeAbsent>]-?: NonNullable<T['_embedded'][P & keyof T['_embedded']]> }
} & { [P in Extract<K, OnCard>]-?: Exclude<T[P & keyof T], undefined> }

export interface With<K> {
  /** What is linked to the card. amo leaves it out unless asked. */
  with?: readonly K[]
}

export type PageOptions<K> = ListOptions & With<K>
export type LeadPageOptions<K> = LeadListOptions & With<K>

export interface Written {
  id: number
  updated_at: number
}

/** A card in the bin: amo keeps no more of it than this. */
export interface Deleted {
  id: number
  /** The moment of deletion; `null` of contacts and companies. */
  updated_at: number | null
  /** 0: a robot, or whoever wrote with a key. */
  updated_by: number | null
}

export interface DeletedOptions {
  id?: readonly number[]
  /** By the moment of deletion. amo takes a second to spare and tells no moment of contacts and companies: of them a card
   *  of the second before `from` comes too. */
  updated?: TimeRange
  limit?: number
}
const deletedShape = z.strictObject({
  id: z.array(z.int().positive()).readonly().optional(),
  updated: timeShape.optional(),
  limit: z.int().positive().optional(),
})

export interface Entities<T extends Card, Embeds extends string, New, Change, Filters = ListOptions> extends Links {
  /** `null`: there is none, or it is deleted. */
  get: <K extends Embeds = never>(id: number, options?: With<K>) => Promise<Embedding<T, K> | null>
  /** By their ids; whoever is not in the map does not exist. */
  byIds: <K extends Embeds = never>(ids: readonly number[], options?: With<K>) => Promise<Map<number, Embedding<T, K>>>
  /**
   * A list, page by page, asked for as it is read. What amo is asked and what is checked here: see `ListOptions`. A list of
   * deals leaves out those among the incoming requests, unless `statuses` names their stage or `id` names them.
   * `fields` without the paid filter of the account goes by amo's own page and may read all of what it names before the
   * first page, when the order is not by `id`.
   */
  pages: <K extends Embeds = never>(options?: Filters & With<K>) => AsyncGenerator<Page<Embedding<T, K>>, void, void>
  /** What has been deleted and may still be restored (`private.restore`). */
  deleted: (options?: DeletedOptions) => AsyncGenerator<Page<Deleted>, void, void>
  create: (input: New, options?: WriteOptions) => Promise<{ id: number }>
  /** 250 at most; all or none of them. They come back in the order given. For many cards 50 a request are wiser: amo's
   *  gateway gives up after 20 seconds, and what it was creating then stays. */
  createMany: (inputs: readonly New[], options?: WriteOptions) => Promise<{ id: number }[]>
  /** Changes only what is named; `null`: that was nothing, and nothing was sent. **On a deal among the incoming requests
   *  any change accepts the request** (`directory.isIncoming`); a note does not. **Of a person, `name` alone empties
   *  `first_name` and `last_name`** where the contact has them: give both of those instead. */
  update: (id: number, change: Change, options?: WriteOptions) => Promise<Written | null>
  /**
   * Several changes in one request, 250 at most, told one by one in the order given: `written`, `missing` (amo writes the
   * others all the same), `refused` (no right to it, or the account is over its plan), `unknown` (another one was refused,
   * and amo does not tell what became of this one: read it) or `nothing` (no change was named, so nothing was sent). A
   * wrong value writes none of them (`invalid`); one id twice is refused before the request, amo would write one of the two.
   */
  updateMany: (changes: readonly (Change & { id: number })[], options?: WriteOptions) => Promise<Changed[]>
  /**
   * Adds phones, mails and options to what the card holds: a plain change replaces them all. `null`: all of them were
   * there, nothing was sent. The card is read and written: calls of one client for one card wait for each other, but
   * **what another program writes between the two is lost**. As any change it accepts an incoming request.
   */
  addValues: (id: number, fields: FieldInputs, options?: WriteOptions) => Promise<Written | null>
  notes: (id: number) => Notes
}

interface NewCard {
  name?: string
  fields?: FieldInputs
  tags?: readonly string[]
  contacts?: readonly number[]
  company?: number
}
interface CardChange {
  /** Of a person it empties `first_name` and `last_name`. */
  name?: string
  /** A person's: both or neither, `null` empties one. */
  first_name?: string | null
  last_name?: string | null
  fields?: FieldInputs
  tags?: { add?: readonly string[]; remove?: readonly string[] }
}

export interface EntityKind<T extends Card, New, Change, Filters = ListOptions> {
  type: EntityType
  operations: { list: string; get: string; add: string; edit: string; editMany: string }
  shape: z.ZodType<T>
  newShape: z.ZodType<New>
  changeShape: z.ZodType<Change>
  /** What `pages` takes; the lists of contacts and companies take no more than `listOptions`. */
  options?: z.ZodType<Filters>
}

const IDS_AT_ONCE = 250

const created = z.object({ id: z.int().positive() })
const written = z.object({ id: z.int().positive(), updated_at: z.int() })
const binned = z
  .looseObject({
    id: z.int().positive(),
    /* amo has said `false` of deleted contacts and companies; what is in the bin has lost its creation in any case. */
    is_deleted: z.boolean(),
    created_at: z.int().nullish(),
    updated_at: z.int().nullish(),
    updated_by: z.int().nullish(),
  })
  /* A living card among them: amo has not heard of `only_deleted`. */
  .refine((card) => card.is_deleted || card.created_at === null, { path: ['is_deleted'] })
  .transform(({ id, updated_at, updated_by }): Deleted => ({
    id,
    updated_at: updated_at ?? null,
    updated_by: updated_by ?? null,
  }))

/** Contacts and companies: who has a phone can be found by it. */
export interface ByPhone<T> {
  /**
   * The cards one of whose phones is this number: the digits of the shorter spelling end the longer one, and no more than
   * a country code or a trunk prefix (`8`, `0`, `00`, `80`) stands differently in front; an extension is apart, and a comma
   * or a word divides two numbers in one value. `query` alone is a search and may put strangers first. **Better nobody than
   * a stranger**: a number kept or asked without its area code is not found, nor two numbers divided by a space alone.
   * Seven digits at least.
   */
  byPhone: (phone: string) => Promise<T[]>
}

const LEAST_DIGITS = 7
/* What may be dialled before a number in place of its country code. */
const TRUNKS = ['00', '80', '8', '0']

/* The numbers of one value or question, each as its digits alone; an extension is too short to be one. */
const numbersIn = (value: string): string[] =>
  value.split(/[\p{L},;/|#*\n]+/u).flatMap((part) => {
    const digits = part.replaceAll(/\D/g, '')
    return digits.length < LEAST_DIGITS ? [] : [digits]
  })

/* `number` ends `other`, and what `other` has before it is a country code, a trunk or both of an international call. */
function ends(other: string, number: string): boolean {
  if (number.length < LEAST_DIGITS || !other.endsWith(number)) return false
  const front = other.slice(0, -number.length)
  return front.length <= 3 || (front.startsWith('00') && front.length <= 5)
}

/** One number in two spellings. */
function isSameNumber(one: string, other: string): boolean {
  if (one.length <= other.length ? ends(other, one) : ends(one, other)) return true
  return [
    [one, other],
    [other, one],
  ].some(([dialled = '', full = '']) =>
    TRUNKS.some(
      (trunk) =>
        dialled.startsWith(trunk) &&
        /* `8` stands before ten digits, as in Russia and Kazakhstan: `812 000-00-01` without it is an area code. */
        (trunk !== '8' || dialled.length === 11) &&
        ends(full, dialled.slice(trunk.length)),
    ),
  )
}

const withQuery = (keys: readonly string[]) => ({ with: keys.length === 0 ? undefined : keys.join(',') })

/* One phone in two spellings is one phone; a value without a digit is its text. */
const sameAs = (field: Field, value: string): string =>
  (field.code === 'PHONE' && value.replaceAll(/\D/g, '')) || value.toLowerCase()

/** What the field would hold with `given` added to it, in the words of a write; `null`: it holds it all. */
function added(field: Field, filled: FilledField | undefined, given: NonNullable<EncodedField['values']>) {
  const held = filled?.values ?? []
  if (field.type === 'multiselect') {
    const chosen = new Set(held.flatMap(({ enum_id }) => (enum_id == null ? [] : [enum_id])))
    const before = chosen.size
    for (const { enum_id } of given) if (enum_id !== undefined) chosen.add(enum_id)
    return chosen.size === before ? null : [...chosen].map((enum_id) => ({ enum_id }))
  }
  const values = held.map(({ value, enum_code }) => ({ value: String(value), enum_code: enum_code ?? 'WORK' }))
  const known = new Set(values.map(({ value }) => sameAs(field, value)))
  for (const { value, enum_code = 'WORK' } of given) {
    const text = String(value)
    if (known.has(sameAs(field, text))) continue
    known.add(sameAs(field, text))
    values.push({ value: text, enum_code })
  }
  return values.length === held.length ? null : values
}

/** Reads and writes of one card one after another, within one client. */
export type Turns = <T>(key: string, work: () => Promise<T>) => Promise<T>

export function createTurns(): Turns {
  const last = new Map<string, Promise<unknown>>()
  return (key, work) => {
    const mine = (last.get(key) ?? Promise.resolve()).then(work, work)
    const leave = () => {
      if (last.get(key) === mine) last.delete(key)
    }
    last.set(key, mine)
    void mine.then(leave, leave)
    return mine
  }
}

export function withPhones<T extends Card, Embeds extends string, New, Change>(
  operation: string,
  entities: Entities<T, Embeds, New, Change>,
): Entities<T, Embeds, New, Change> & ByPhone<T> {
  return {
    ...entities,
    async byPhone(phone) {
      const [asked] = numbersIn(phone)
      if (asked === undefined) {
        throw new AmoError('invalid', { operation, faults: [{ path: 'phone', code: 'too_short' }] })
      }
      const found: T[] = []
      /* amo's search finds a number by its end: the shortest end that is surely of every spelling. */
      for await (const { items, rejected } of entities.pages({ query: asked.slice(-LEAST_DIGITS) })) {
        if (rejected.length > 0) {
          throw new AmoError('unavailable', { operation, faults: [{ path: '_embedded', code: 'unreadable' }] })
        }
        const isIt = (value: string) => numbersIn(value).some((number) => isSameNumber(asked, number))
        found.push(...items.filter((card) => phonesOf(card).some(isIt)))
      }
      return found
    },
  }
}

export function createEntities<
  T extends Card,
  Embeds extends string,
  New extends NewCard,
  Change extends CardChange,
  Filters extends ListOptions | LeadListOptions = ListOptions,
>(
  transport: Transport,
  directory: Directory & FieldEncoder,
  kind: EntityKind<T, New, Change, Filters>,
  turns: Turns,
): Entities<T, Embeds, New, Change, Filters> {
  const { type, operations } = kind
  const optionsShape: z.ZodType<z.infer<typeof leadListOptions>> = kind.options ?? listOptions

  function embeds<K extends Embeds>(card: T, keys: readonly K[]): card is Embedding<T, K> {
    const linked = new Map(Object.entries(card._embedded))
    const own = new Map(Object.entries(card))
    return keys.every((key) => ABSENT.has(key) || (ON_CARD.has(key) ? own : linked).get(key) !== undefined)
  }
  /* amo ignores a word of `with` it does not know: what was asked for has to be there. */
  const shapeWith = <K extends Embeds>(keys: readonly K[]): z.ZodType<Embedding<T, K>> =>
    kind.shape.transform((card, context) => {
      if (embeds(card, keys)) return card
      context.addIssue({ code: 'custom', path: ['_embedded'], message: 'not all that was asked for' })
      return z.NEVER
    })
  async function chunkByIds<K extends Embeds>(ids: readonly number[], keys: readonly K[]) {
    const asked = new Set(ids)
    const found = new Map<number, Embedding<T, K>>()
    const request: ListRequest<Embedding<T, K>> = {
      operation: operations.list,
      key: type,
      shape: shapeWith(keys),
      parts: { query: { ...withQuery(keys), 'filter[id][]': ids } },
      limit: IDS_AT_ONCE,
      fits: ({ id }) => asked.has(id),
    }
    for await (const { items, rejected } of pagesOf(transport, request)) {
      /* Left out, it would pass for one that does not exist. */
      if (rejected.length > 0) {
        const faults = [{ path: `_embedded.${type}`, code: 'unreadable' }]
        throw new AmoError('unavailable', { operation: operations.list, faults })
      }
      for (const item of items) found.set(item.id, item)
      if (found.size === asked.size) break
    }
    return found
  }

  async function getCard<K extends Embeds>(id: number, keys: readonly K[]): Promise<Embedding<T, K> | null> {
    checkId(operations.get, id)
    const answer = await transport.send(operations.get, { path: { id }, query: withQuery(keys) })
    return answer.body === null ? null : readBody(shapeWith(keys), operations.get, answer)
  }

  /** One new card in amo's words; its faults are noted in the draft. */
  async function newBody(draft: Draft, input: unknown, at: string) {
    const { contacts, company, ...plain }: NewCard = draft.read(kind.newShape, input, at) ?? {}
    return draft.entity(directory, type, plain, at, {
      /* Named twice, the second word would take the main one's place from the first. */
      ...(contacts && { contacts: [...new Set(contacts)].map((id, index) => ({ id, is_main: index === 0 })) }),
      ...(company !== undefined && { companies: [{ id: company }] }),
    })
  }

  async function changeBody(draft: Draft, change: unknown, at: string) {
    const { tags, first_name, last_name, ...plain }: CardChange = draft.read(kind.changeShape, change, at) ?? {}
    /* amo takes one part of a name for the whole and empties the other; beside parts it forgets `name`. */
    const parts = Object.entries({ first_name, last_name }).filter(([, value]) => value !== undefined)
    if (parts.length === 1) draft.fault(`${at}${first_name === undefined ? 'first_name' : 'last_name'}`, 'both_names')
    if (parts.length > 0 && plain.name !== undefined) draft.fault(`${at}name`, 'name_or_parts')
    const add = draft.tags(tags?.add ?? [], `${at}tags.add`)
    const remove = draft.tags(tags?.remove ?? [], `${at}tags.remove`)
    return {
      ...(await draft.entity(directory, type, plain, at)),
      ...Object.fromEntries(parts.map(([key, value]) => [key, value ? draft.text(value, NAME_LIMIT, at + key) : ''])),
      ...(add.length > 0 && { tags_to_add: add }),
      ...(remove.length > 0 && { tags_to_delete: remove }),
    }
  }

  async function update(id: number, change: Change, options?: WriteOptions): Promise<Written | null> {
    checkId(operations.edit, id)
    const draft = new Draft(operations.edit, options)
    const body = await changeBody(draft, change, '')
    draft.finish()
    if (saysNothing(body)) return null
    return readBody(written, operations.edit, await transport.send(operations.edit, { path: { id }, body }))
  }

  async function addTo(id: number, fields: FieldInputs, options?: WriteOptions): Promise<Written | null> {
    const card = await getCard(id, [])
    if (!card) throw new AmoError('not_found', { operation: operations.get })
    const faults: Fault[] = []
    const more: Record<string, FieldInput> = {}
    for (const [key, input] of Object.entries(fields)) {
      // oxlint-disable-next-line no-await-in-loop -- the dictionary is asked once and then answers from memory
      const field = await directory.field(type, key)
      if (field?.type !== 'multitext' && field?.type !== 'multiselect') {
        faults.push({ path: `fields.${key}`, code: field ? 'not_several' : 'unknown_field' })
        continue
      }
      if (Array.isArray(input) && input.length === 0) continue
      /* `null` would empty the field. The options are looked up as for a write: one younger than the memory is asked for. */
      const { encoded, problems } =
        input === null
          ? { encoded: [], problems: [{ code: 'wrong_kind' }] }
          : // oxlint-disable-next-line no-await-in-loop -- the dictionary is asked once and then answers from memory
            await directory.encode(type, { [field.id]: input }, options)
      faults.push(...problems.map(({ code }) => ({ path: `fields.${key}`, code })))
      const filled = card.custom_fields_values?.find(({ field_id }) => field_id === field.id)
      const values = added(field, filled, encoded[0]?.values ?? [])
      if (values) more[field.id] = values
    }
    if (faults.length > 0) throw new AmoError('invalid', { operation: operations.edit, faults })
    if (saysNothing(more)) return null
    const draft = new Draft(operations.edit, options)
    const body = await draft.entity(directory, type, { fields: more })
    draft.finish()
    return readBody(written, operations.edit, await transport.send(operations.edit, { path: { id }, body }))
  }

  return {
    ...createLinks(transport, type),

    get: (id, { with: keys = [] } = {}) => getCard(id, keys),

    async byIds(ids, { with: keys = [] } = {}) {
      const all = [...new Set(ids)]
      for (const id of all) checkId(operations.list, id)
      const chunks = Array.from({ length: Math.ceil(all.length / IDS_AT_ONCE) }, (_, index) =>
        chunkByIds(all.slice(index * IDS_AT_ONCE, (index + 1) * IDS_AT_ONCE), keys),
      )
      return new Map((await Promise.all(chunks)).flatMap((found) => [...found]))
    },

    async *pages<K extends Embeds>(options?: Filters & With<K>) {
      const { with: keys = [], ...filters }: With<K> = options ?? {}
      const wanted = checked(operations.list, optionsShape, filters)
      const list = { operation: operations.list, type, shape: shapeWith<K>(keys), query: withQuery(keys) }
      yield* cardPages(transport, directory, list, wanted)
    },

    async *deleted(options = {}) {
      const { id, updated, limit } = checked(operations.list, deletedShape, options)
      const asked = id && new Set(id)
      yield* pagesOf(transport, {
        operation: operations.list,
        key: type,
        shape: binned,
        parts: {
          query: {
            with: 'only_deleted',
            'filter[id][]': id,
            ...rangeQuery(operations.list, 'updated_at', updated),
            'order[id]': 'asc',
          },
        },
        limit,
        fits: (card, slack) =>
          (asked?.has(card.id) ?? true) && (card.updated_at === null || inRange(card.updated_at, updated, slack)),
      })
    },

    async create(input, options) {
      const draft = new Draft(operations.add, options)
      const body = await newBody(draft, input, '')
      draft.finish()
      const answer = await transport.send(operations.add, { body: [body] })
      const [card] = readList(type, operations.add, answer).elements
      return readBody(created, operations.add, { ...answer, body: card })
    },

    async createMany(inputs, options) {
      const draft = new Draft(operations.add, options)
      const body: object[] = []
      for (const [index, input] of inputs.entries()) {
        // oxlint-disable-next-line no-await-in-loop -- the faults are noted in the order of the input
        body.push(await newBody(draft, input, `${index}.`))
      }
      draft.finish()
      return writeMany(transport, operations.add, { key: type, shape: created, body, isBatch: true })
    },

    update,

    async updateMany(changes, options) {
      const draft = new Draft(operations.editMany, options)
      const body: { id: number }[] = []
      for (const [index, { id, ...change }] of changes.entries()) {
        // oxlint-disable-next-line no-await-in-loop -- the faults are noted in the order of the input
        body.push({ id, ...(await changeBody(draft, change, `${index}.`)) })
      }
      draft.finish()
      return changeMany(transport, operations.editMany, { key: type, body, isBatch: true })
    },

    addValues: (id, fields, options) => turns(`${type}:${id}`, () => addTo(id, fields, options)),

    notes: (id) => createNotes(transport, type, id),
  }
}
