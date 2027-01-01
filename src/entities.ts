import { z } from '#zod'

import { readBody, readList } from './answers.ts'
import { mapByIds } from './by-ids.ts'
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
import { inRange, type Page, pagesOf, rangeQuery, type TimeRange } from './pages.ts'
import { isSameNumber, numbersIn } from './phones.ts'
import { type Changed, changeMany, checked, checkId, getOne, saysNothing, writeFresh, writeMany } from './requests.ts'
import type { EntityType, FilledField } from './shapes/common.ts'
import type { Field } from './shapes/setup.ts'
import { softObject } from './shapes/soft.ts'
import { orGiveUp } from './time.ts'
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
  /** The moment of deletion; `null` of contacts and companies, but in accounts that give them whole. */
  updated_at: number | null
  /** 0: a robot, or whoever wrote with a key. */
  updated_by: number | null
}

export interface DeletedOptions {
  id?: readonly number[]
  /** By the moment of deletion. amo takes a second to spare, and where it tells no moment of contacts and companies a card of
   *  the second before `from` comes too. */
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
   * **It does not wait for `addValues` or `update` of the same card**: those of one card take turns, this one does not.
   */
  updateMany: (changes: readonly (Change & { id: number })[], options?: WriteOptions) => Promise<Changed[]>
  /**
   * Adds phones, mails and options to what the card holds: a plain change replaces them all. `null`: all of them were
   * there, nothing was sent. The card is read and written: `update` and `addValues` of one client for one card take
   * turns, but **what another program writes between the two is lost**. As any change it accepts an incoming request. A
   * field whose values amo hides from this key is `forbidden` (`masked`): the mask would be written over them.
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
const binned = softObject({
  id: z.int().positive(),
  is_deleted: z.boolean(),
  created_at: z.int().nullish(),
  updated_at: z.int().nullish(),
  updated_by: z.int().nullish(),
}).transform(({ id, is_deleted, created_at, updated_at, updated_by }) => {
  /* In some accounts contacts and companies come out of the bin whole and with `is_deleted: false`, as living ones do;
     `updated_at` is the moment of deletion there too. */
  const looksAlive = !is_deleted && created_at != null
  const gone: Deleted = { id, updated_at: updated_at ?? null, updated_by: updated_by ?? null }
  return { id, looksAlive, gone }
})

/** Contacts and companies: who has a phone can be found by it. */
export interface ByPhone<T extends Card, Embeds extends string> {
  /**
   * The cards one of whose phones is this number: the digits of the shorter spelling end the longer one, and no more than
   * a country code or a trunk prefix (`8`, `0`, `80`) stands differently in front; `00` is read as `+`, an extension is
   * left out, and a comma or a word divides two numbers in one value (asked with two, who has either). `query` alone is a
   * search and may put strangers first. **Better nobody than a stranger**: a number kept or asked without its area code is
   * not found, nor two numbers divided by a space alone. Seven digits at least. What `with` names is there, as in `byIds`.
   * Where nobody else has it and amo hides the phones of a card found from this key: `forbidden` (`masked`).
   */
  byPhone: <K extends Embeds = never>(phone: string, options?: With<K>) => Promise<Embedding<T, K>[]>
}

/* amo finds a number by its end; so many digits are surely in every spelling of it. */
const SEARCHED_DIGITS = 7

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

/** Reads and writes of one card one after another, within one client. A deadline ends the wait for the turn; a work
 *  under way hears it itself and says what became of its write. */
export type Turns = <T>(key: string, work: () => Promise<T>, signal?: AbortSignal) => Promise<T>

export function createTurns(): Turns {
  /* Settles when all who stand in the queue of the key are through; it never fails. */
  const tails = new Map<string, Promise<void>>()
  return async (key, work, signal) => {
    const before = tails.get(key)
    let leave: (() => void) | undefined
    const mine = new Promise<void>((resolve) => {
      leave = resolve
    })
    const tail = before ? before.then(() => mine) : mine
    tails.set(key, tail)
    try {
      if (before) await orGiveUp(before, signal)
      signal?.throwIfAborted()
      return await work()
    } finally {
      leave?.()
      void tail.finally(() => {
        if (tails.get(key) === tail) tails.delete(key)
      })
    }
  }
}

export function withPhones<T extends Card, Embeds extends string, New, Change>(
  operation: string,
  entities: Entities<T, Embeds, New, Change>,
): Entities<T, Embeds, New, Change> & ByPhone<T, Embeds> {
  return {
    ...entities,
    async byPhone<K extends Embeds = never>(phone: string, options?: With<K>) {
      const asked = numbersIn(phone)
      if (asked.length === 0) {
        throw new AmoError('invalid', { operation, faults: [{ path: 'phone', code: 'too_short' }] })
      }
      const found = new Map<number, Embedding<T, K>>()
      let isHidden = false
      for (const number of asked) {
        /* amo's search finds a number by its end: the shortest end that is surely of every spelling. */
        const query = number.digits.slice(-SEARCHED_DIGITS)
        // oxlint-disable-next-line no-await-in-loop -- one search for each number, one after another
        for await (const { items, rejected } of entities.pages<K>({ query, with: options?.with })) {
          if (rejected.length > 0) {
            throw new AmoError('unavailable', { operation, faults: [{ path: '_embedded', code: 'unreadable' }] })
          }
          const isIt = (value: string) => numbersIn(value).some((other) => isSameNumber(number, other))
          for (const card of items) {
            if (card.custom_fields_values?.some((one) => one.field_code === 'PHONE' && one.is_masked)) isHidden = true
            else if (phonesOf(card).some(isIt)) found.set(card.id, card)
          }
        }
      }
      /* A card whose phones are hidden may be the owner: «nobody» would make a second card of him. */
      if (found.size === 0 && isHidden) {
        const faults = [{ path: 'custom_fields_values', code: 'masked' }]
        throw new AmoError('forbidden', { operation, faults })
      }
      return [...found.values()]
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

  async function getCard<K extends Embeds>(id: number, keys: readonly K[]): Promise<Embedding<T, K> | null> {
    checkId(operations.get, id)
    return getOne(transport, operations.get, shapeWith(keys), { path: { id }, query: withQuery(keys) })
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
    draft.renamed(plain.name, at)
    const add = draft.tags(tags?.add ?? [], `${at}tags.add`)
    const remove = draft.tags(tags?.remove ?? [], `${at}tags.remove`)
    return {
      ...(await draft.entity(directory, type, plain, at)),
      ...Object.fromEntries(parts.map(([key, value]) => [key, value ? draft.text(value, NAME_LIMIT, at + key) : ''])),
      ...(add.length > 0 && { tags_to_add: add }),
      ...(remove.length > 0 && { tags_to_delete: remove }),
    }
  }

  async function editedBody(change: unknown, options?: WriteOptions) {
    const draft = new Draft(operations.edit, options)
    const body = await changeBody(draft, change, '')
    draft.finish()
    return body
  }

  /** `null`: the body says nothing, and nothing is sent. */
  async function edit(id: number, body: object): Promise<Written | null> {
    if (saysNothing(body)) return null
    return readBody(written, operations.edit, await transport.send(operations.edit, { path: { id }, body }))
  }

  /** What `addValues` writes: the card as it is now with `fields` added. An empty body: all of them are there. */
  async function addedBody(id: number, fields: FieldInputs, options?: WriteOptions): Promise<object> {
    const card = await getCard(id, [])
    if (!card) throw new AmoError('not_found', { operation: operations.get })
    const faults: Fault[] = []
    const hidden: Fault[] = []
    const more: Record<string, FieldInput> = {}
    for (const [key, input] of Object.entries(fields)) {
      // oxlint-disable-next-line no-await-in-loop -- the dictionary is asked once and then answers from memory
      const field = await directory.field(type, key)
      if (field?.type !== 'multitext' && field?.type !== 'multiselect') {
        faults.push({
          path: `fields.${key}`,
          ...(field ? { code: 'not_several', name: field.name } : { code: 'unknown_field' }),
        })
        continue
      }
      if (Array.isArray(input) && input.length === 0) continue
      /* `null` would empty the field. The options are looked up as for a write: one younger than the memory is asked for. */
      const { encoded, problems } =
        input === null
          ? { encoded: [], problems: [{ code: 'wrong_kind' }] }
          : // oxlint-disable-next-line no-await-in-loop -- the dictionary is asked once and then answers from memory
            await directory.encode(type, { [field.id]: input }, options)
      faults.push(...problems.map(({ code }) => ({ path: `fields.${key}`, code, name: field.name })))
      const filled = card.custom_fields_values?.find(({ field_id }) => field_id === field.id)
      if (filled?.is_masked) hidden.push({ path: `fields.${key}`, code: 'masked', name: field.name })
      const values = added(field, filled, encoded[0]?.values ?? [])
      if (values) more[field.id] = values
    }
    if (faults.length > 0) throw new AmoError('invalid', { operation: operations.edit, faults })
    if (hidden.length > 0) throw new AmoError('forbidden', { operation: operations.edit, faults: hidden })
    if (saysNothing(more)) return {}
    const draft = new Draft(operations.edit, options)
    const body = await draft.entity(directory, type, { fields: more })
    draft.finish()
    return body
  }

  const inTurn = <R>(id: number, work: () => Promise<R>) => turns(`${type}:${id}`, work, transport.signal)

  /** Whom the ordinary list knows: a card in the bin is not in it. */
  async function livingAmong(ids: readonly number[]): Promise<ReadonlySet<number>> {
    const found = await mapByIds(operations.list, type, ids, (chunk) =>
      pagesOf(transport, {
        operation: operations.list,
        key: type,
        shape: created,
        parts: { query: { 'filter[id][]': chunk } },
        fits: ({ id }) => chunk.includes(id),
      }),
    )
    return new Set(found.keys())
  }

  return {
    ...createLinks(transport, type),

    get: (id, { with: keys = [] } = {}) => getCard(id, keys),

    async byIds(ids, { with: keys = [] } = {}) {
      return mapByIds(operations.list, type, ids, (chunk) =>
        pagesOf(transport, {
          operation: operations.list,
          key: type,
          shape: shapeWith(keys),
          parts: { query: { ...withQuery(keys), 'filter[id][]': chunk } },
          limit: IDS_AT_ONCE,
          fits: ({ id }) => chunk.includes(id),
        }),
      )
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
      const binnedPages = pagesOf(transport, {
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
        fits: ({ gone }, slack) =>
          (asked?.has(gone.id) ?? true) && (gone.updated_at === null || inRange(gone.updated_at, updated, slack)),
      })
      for await (const { items, ...page } of binnedPages) {
        const doubtful = items.filter(({ looksAlive }) => looksAlive).map((card) => card.id)
        const living = await livingAmong(doubtful)
        const gone = items.filter((card) => !living.has(card.id)).map((card) => card.gone)
        if (items.length > 0 && gone.length === 0) {
          /* Nobody of them is in the bin: amo has not heard of `only_deleted`. */
          const faults = [{ path: `_embedded.${type}`, code: 'filter_ignored' }]
          throw new AmoError('unavailable', { operation: operations.list, faults })
        }
        yield { ...page, items: gone }
      }
    },

    async create(input, options) {
      const build = async () => {
        const draft = new Draft(operations.add, options)
        const body = await newBody(draft, input, '')
        draft.finish()
        return body
      }
      return writeFresh(directory, build, async (body) => {
        const answer = await transport.send(operations.add, { body: [body] })
        const [card] = readList(type, operations.add, answer).elements
        return readBody(created, operations.add, { ...answer, body: card })
      })
    },

    async createMany(inputs, options) {
      const build = async () => {
        const draft = new Draft(operations.add, options)
        const body: object[] = []
        for (const [index, input] of inputs.entries()) {
          // oxlint-disable-next-line no-await-in-loop -- the faults are noted in the order of the input
          body.push(await newBody(draft, input, `${index}.`))
        }
        draft.finish()
        return body
      }
      return writeFresh(directory, build, (body) =>
        writeMany(transport, operations.add, { key: type, shape: created, body, isBatch: true }),
      )
    },

    async update(id, change, options) {
      checkId(operations.edit, id)
      return inTurn(id, () =>
        writeFresh(
          directory,
          () => editedBody(change, options),
          (body) => edit(id, body),
        ),
      )
    },

    async updateMany(changes, options) {
      const build = async () => {
        const draft = new Draft(operations.editMany, options)
        const body: { id: number }[] = []
        for (const [index, { id, ...change }] of changes.entries()) {
          // oxlint-disable-next-line no-await-in-loop -- the faults are noted in the order of the input
          body.push({ id, ...(await changeBody(draft, change, `${index}.`)) })
        }
        draft.finish()
        return body
      }
      return writeFresh(directory, build, (body) =>
        changeMany(transport, operations.editMany, { key: type, body, isBatch: true }),
      )
    },

    addValues: (id, fields, options) =>
      inTurn(id, () =>
        writeFresh(
          directory,
          () => addedBody(id, fields, options),
          (body) => edit(id, body),
        ),
      ),

    notes: (id) => createNotes(transport, type, id),
  }
}
