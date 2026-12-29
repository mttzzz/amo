import { z } from '#zod'

import { readAll, readList } from './answers.ts'
import type { Directory } from './directory.ts'
import { AmoError, type Fault, isAmoError } from './errors.ts'
import { everyOf, type ListRequest, type Page, pagesOf } from './pages.ts'
import {
  type Changed,
  changeMany,
  checked,
  checkId,
  getNamed,
  removeOne,
  afterWrite,
  saysNothing,
  writeMany,
  writeOne,
} from './requests.ts'
import { type FieldsOf, listOf, selfLinks } from './shapes/common.ts'
import { enumShape, type Field, fieldShape } from './shapes/setup.ts'
import { extra, softObject } from './shapes/soft.ts'
import { sorted } from './sorted.ts'
import { keepable } from './text.ts'
import type { Parts, Transport } from './transport.ts'

/* HOW CARDS, BUYERS AND LISTS ARE SET UP: their custom fields and the groups the fields stand in. The values of fields are
   another matter (fields.ts). Every write here tells the directory that what it knows of these fields is old. What amo does
   otherwise than its reference says stands in docs/facts.md, «Fields and groups». */

export type FieldType =
  | 'text'
  | 'numeric'
  | 'checkbox'
  | 'select'
  | 'multiselect'
  | 'radiobutton'
  | 'date'
  | 'date_time'
  | 'birthday'
  | 'url'
  | 'textarea'
  | 'streetaddress'
  | 'smart_address'
  | 'legal_entity'
  | 'file'
  | 'monetary'
  | 'tracking_data'
  | 'chained_list'
  | 'price'
  | 'category'
  | 'linked_entity'

const id = z.int().positive()
/* amo cuts a longer name at 255 and, on creation, all that follows an emoji; its answer repeats the whole of it. */
const name = z.string().transform(keepable).pipe(z.string().max(255).regex(/\S/u))
const text = z.string().transform(keepable).pipe(z.string().regex(/\S/u))
const sort = z.int().min(0).max(99_999)
/* Capitals, digits, `_` and `-`; the codes amo itself has (`UTM_SOURCE`, `PHONE`) are taken. */
const code = z.string().regex(/^[\dA-Z_-]{1,64}$/u)
const requiredStatus = z.strictObject({ pipeline_id: id, status_id: id })
const oneForStage = (list: readonly { status_id: number }[]): boolean =>
  new Set(list.map(({ status_id }) => status_id)).size === list.length
/* amo keeps one pipeline for each of the stages 142 and 143: a second one is left out without a word. */
const requiredStatuses = z.array(requiredStatus).refine(oneForStage, { path: ['status_id'] })
/* amo reads every number of such an entry as a stage, `pipeline_id` among them: only the stage is sent. */
const hiddenStatuses = z
  .array(z.strictObject({ pipeline_id: id.optional(), status_id: id }))
  .refine(oneForStage, { path: ['status_id'] })

const newEnum = z.strictObject({
  value: text,
  sort: z.int().min(0).optional(),
  code: z.string().nullish(),
})
const keptEnum = z.strictObject({
  id: id.optional(),
  value: text,
  sort: z.int().min(0).nullish(),
  code: z.string().nullish(),
})
const nestedOption = z.strictObject({
  id: id.optional(),
  value: text,
  sort: z.int().min(0).nullish(),
  parent_id: id.nullish(),
  /** To name the parent of an option that does not exist yet, within one request. */
  request_id: z.string().optional(),
  parent_request_id: z.string().optional(),
})
const chains = z
  .array(z.strictObject({ title: z.string().nullish(), catalog_id: id, parent_catalog_id: id.nullish() }))
  .min(1)
const reminder = z.enum(['never', 'day', 'week', 'month'])
const currency = z.string().regex(/^[A-Z]{3}$/u)
const searchIn = z.union([id, z.enum(['contacts', 'companies', 'contacts_and_companies'])])

/* What every field has. `is_required` of a list's field is not offered: amo takes it and keeps `false`. */
const common = {
  name,
  sort: sort.optional(),
  group_id: z.string().min(1).optional(),
  is_api_only: z.boolean().optional(),
  required_statuses: requiredStatuses.optional(),
  hidden_statuses: hiddenStatuses.optional(),
  is_visible: z.boolean().optional(),
}
const created = { ...common, code: code.optional() }

const fieldInput = z.discriminatedUnion('type', [
  z.strictObject({
    ...created,
    type: z.enum([
      'text',
      'numeric',
      'checkbox',
      'date',
      'date_time',
      'url',
      'textarea',
      'streetaddress',
      'smart_address',
      'legal_entity',
      'file',
      'price',
    ]),
  }),
  z.strictObject({
    ...created,
    type: z.enum(['select', 'multiselect', 'radiobutton']),
    enums: z.array(newEnum).min(1),
  }),
  z.strictObject({ ...created, type: z.literal('birthday'), remind: reminder.optional() }),
  z.strictObject({ ...created, type: z.literal('monetary'), currency }),
  z.strictObject({ ...created, code, type: z.literal('tracking_data'), tracking_callback: z.string().optional() }),
  z.strictObject({ ...created, type: z.literal('chained_list'), chained_lists: chains }),
  z.strictObject({ ...created, type: z.literal('category'), nested: z.array(nestedOption).min(1).optional() }),
  z.strictObject({ ...created, type: z.literal('linked_entity'), search_in: searchIn }),
])

const hasNoTwins = (values: readonly unknown[]): boolean => new Set(values).size === values.length

/* A code and a type cannot be changed, and `group_id` cannot be taken off: amo refuses or passes over them. */
const changed = {
  ...common,
  name: name.optional(),
  /** **The whole list as it shall be**: an option left out is gone, with its value in every card. One without `id` keeps
   *  the id of the option that has its text. */
  enums: z
    .array(keptEnum)
    .min(1)
    .refine((list) => hasNoTwins(list.flatMap((option) => option.id ?? [])), { path: ['id'] })
    .optional(),
  nested: z.array(nestedOption).min(1).optional(),
  remind: reminder.optional(),
  currency: currency.optional(),
  tracking_callback: z.string().optional(),
  chained_lists: chains.optional(),
  search_in: searchIn.optional(),
}
const fieldChange = z.strictObject(changed)
const fieldChanges = z
  .array(z.strictObject({ ...changed, id }))
  .refine((list) => hasNoTwins(list.map((change) => change.id)), { path: ['id'] })

export type CustomFieldInput = z.input<typeof fieldInput>
export type CustomFieldChange = z.input<typeof fieldChange>

const stageRef = softObject({ pipeline_id: z.int(), status_id: z.int() })

/** A field as amo keeps it. A change may answer its lists as objects with gaps in their keys; they are lists here. */
const definitionShape = softObject({
  ...fieldShape.shape,
  enums: listOf(softObject(enumShape.shape)).nullish(),
  is_predefined: extra(z.boolean().nullable()),
  is_deletable: extra(z.boolean().nullable()),
  required_statuses: listOf(stageRef).nullish(),
  /* `pipeline_id` is the main pipeline whatever pipeline the stage is in. */
  hidden_statuses: listOf(stageRef).nullish(),
  remind: z.string().nullish(),
  currency: z.string().nullish(),
  tracking_callback: z.string().nullish(),
  chained_lists: listOf(
    softObject({ title: z.string().nullish(), catalog_id: z.int(), parent_catalog_id: z.int().nullish() }),
  ).nullish(),
  search_in: z.union([z.int(), z.string()]).nullish(),
  entity_type: extra(z.string().nullable()),
  catalog_id: extra(z.int().nullable()),
  account_id: extra(z.int()),
  /** Of kinds of fields that have settings of their own; `null` of the others. */
  settings: extra(z.unknown()),
  triggers: extra(z.unknown()),
  _links: selfLinks,
})
export type FieldDefinition = z.infer<typeof definitionShape>

/* GROUPS. */

const groupShape = softObject({
  /** `default`, `statistic`, a number of products, or `leads_…`. */
  id: z.string().min(1),
  name: z.string(),
  sort: z.int().nullish(),
  /** In their order. The `default` group names none, though the fields without another are in it. */
  fields: listOf(id).nullish(),
  is_predefined: extra(z.boolean().nullable()),
  type: extra(z.string().nullable()),
  entity_type: extra(z.string().nullable()),
  _links: selfLinks,
})
export type FieldGroup = z.infer<typeof groupShape>

const groupId = z.string().regex(/^[\w-]+$/u)
const groupInput = z.strictObject({ name: text, sort: z.int().min(0).optional() })
const groupChange = z.strictObject({
  name: text.optional(),
  sort: z.int().min(0).optional(),
  /** **All the fields of the group, in their order**: what is left out leaves it. */
  fields: z.array(id).refine(hasNoTwins).optional(),
})
export type FieldGroupInput = z.input<typeof groupInput>
export type FieldGroupChange = z.input<typeof groupChange>

export interface FieldListOptions {
  type?: readonly FieldType[]
  /** By default amo's own order, by `sort`. */
  order?: { sort?: 'asc' | 'desc'; id?: 'asc' | 'desc' }
  /** 250 by default, amo gives no more. */
  limit?: number
}

export interface FieldGroups {
  all: () => Promise<FieldGroup[]>
  get: (id: string) => Promise<FieldGroup | null>
  create: (input: FieldGroupInput) => Promise<FieldGroup>
  createMany: (inputs: readonly FieldGroupInput[]) => Promise<FieldGroup[]>
  /** `null`: nothing was named and nothing sent. A field moves only by the writes this does itself, see docs/facts.md. */
  update: (id: string, change: FieldGroupChange) => Promise<FieldGroup | null>
  /** `false`: there was none. Its fields go back to the `default` group. */
  remove: (id: string) => Promise<boolean>
}

export interface CustomFields {
  pages: (options?: FieldListOptions) => AsyncGenerator<Page<FieldDefinition>, void, void>
  all: (options?: FieldListOptions) => Promise<FieldDefinition[]>
  get: (id: number) => Promise<FieldDefinition | null>
  create: (input: CustomFieldInput) => Promise<FieldDefinition>
  /** All or none, 250 at most. A card entity takes 200 fields (`private.limits`). */
  createMany: (inputs: readonly CustomFieldInput[]) => Promise<FieldDefinition[]>
  /** `null`: nothing was named and nothing sent. Fails with `unknown_outcome` (`not_kept`) when amo has taken the write and
   *  not the whole of it. */
  update: (id: number, change: CustomFieldChange) => Promise<FieldDefinition | null>
  /** Told one by one in the order given. For a field that does not exist amo refuses the whole request: the others are
   *  sent once more without it. A wrong value writes nothing (`invalid`). */
  updateMany: (changes: readonly (CustomFieldChange & { id: number })[]) => Promise<Changed[]>
  /** `false`: there was none. **Its values are gone from every card.** */
  remove: (id: number) => Promise<boolean>
  /** Of deals, contacts, companies and buyers only. */
  groups: FieldGroups
}

interface Call {
  operation: string
  path: Parts['path']
}
interface Place {
  list: Call
  add: Call
  editMany: Call
  get: (fieldId: number) => Call
  edit: (fieldId: number) => Call
  remove: (fieldId: number) => Call
}

/** The addresses of the fields of one kind: amo has three shapes of them. */
function placeOf(of: FieldsOf): Place {
  if (typeof of === 'object') {
    const list_id = of.catalog
    checkId('GET /api/v4/catalogs/{list_id}/custom_fields', list_id, 'catalog')
    return {
      list: { operation: 'GET /api/v4/catalogs/{list_id}/custom_fields', path: { list_id } },
      add: { operation: 'POST /api/v4/catalogs/{list_id}/custom_fields', path: { list_id } },
      editMany: { operation: 'PATCH /api/v4/catalogs/{id}/custom_fields', path: { id: list_id } },
      get: (fieldId) => ({
        operation: 'GET /api/v4/catalogs/{list_id}/custom_fields/{custom_field_id}',
        path: { list_id, custom_field_id: fieldId },
      }),
      edit: (cf_id) => ({
        operation: 'PATCH /api/v4/catalogs/{list_id}/custom_fields/{cf_id}',
        path: { list_id, cf_id },
      }),
      remove: (fieldId) => ({
        operation: 'DELETE /api/v4/catalogs/{catalog_id}/custom_fields/{id}',
        path: { catalog_id: list_id, id: fieldId },
      }),
    }
  }
  if (of === 'segments') {
    return {
      list: { operation: 'GET /api/v4/customers/segments/custom_fields', path: {} },
      add: { operation: 'POST /api/v4/customers/segments/custom_fields', path: {} },
      editMany: { operation: 'PATCH /api/v4/customers/segments/custom_fields', path: {} },
      get: (fieldId) => ({ operation: 'GET /api/v4/customers/segments/custom_fields/{id}', path: { id: fieldId } }),
      edit: (fieldId) => ({ operation: 'PATCH /api/v4/customers/segments/custom_fields/{id}', path: { id: fieldId } }),
      remove: (fieldId) => ({
        operation: 'DELETE /api/v4/customers/segments/custom_fields/{id}',
        path: { id: fieldId },
      }),
    }
  }
  const path = { entity_type: of }
  return {
    list: { operation: 'GET /api/v4/{entity_type}/custom_fields', path },
    add: { operation: 'POST /api/v4/{entity_type}/custom_fields', path },
    editMany: { operation: 'PATCH /api/v4/{entity_type}/custom_fields', path },
    get: (fieldId) => ({
      operation: 'GET /api/v4/{entity_type}/custom_fields/{id}',
      path: { ...path, id: fieldId },
    }),
    edit: (fieldId) => ({
      operation: 'PATCH /api/v4/{entity_type}/custom_fields/{id}',
      path: { ...path, id: fieldId },
    }),
    remove: (fieldId) => ({
      operation: 'DELETE /api/v4/{entity}/custom_fields/{id}',
      path: { entity: of, id: fieldId },
    }),
  }
}

type Change = z.output<typeof fieldChange>
type Hidden = z.output<typeof hiddenStatuses>

/* The list amo wants is of stages alone; an empty one it ignores, `[{}]` clears. */
const hiddenWire = (list: Hidden) => (list.length === 0 ? [{}] : list.map(({ status_id }) => ({ status_id })))

/** What a write sends. Hidden stages are written apart: a creation drops them, a batch answers as if it had not. An
 *  option as it was read may carry `null`, which amo takes for no value. */
function wire<T extends Change>({ hidden_statuses: _, enums, ...rest }: T) {
  return {
    ...rest,
    ...(enums && {
      enums: enums.map(({ code: symbol, sort: at, ...option }) => ({
        ...option,
        code: symbol ?? undefined,
        sort: at ?? undefined,
      })),
    }),
  }
}

const pairs = (list: readonly { pipeline_id?: number; status_id: number }[] | null | undefined) =>
  sorted((list ?? []).map(({ pipeline_id, status_id }) => `${pipeline_id}:${status_id}`)).join()
const stages = (list: readonly { status_id: number }[] | null | undefined) =>
  sorted(
    (list ?? []).map(({ status_id }) => status_id),
    (a, b) => a - b,
  ).join()

/* An option without an id keeps the id of one with the same text (of a category: under the same parent), so that what
   points at it by id still does. */
const needsIds = (change: Change): boolean =>
  [...(change.enums ?? []), ...(change.nested ?? [])].some((option) => option.id === undefined)

interface Option {
  id?: number
  value: string
  parent_id?: number | null
  request_id?: string
  parent_request_id?: string
}

function withIds<T extends Option>(
  asked: readonly T[],
  existing: readonly { id: number; value: string; parent_id?: number | null }[],
  isNested: boolean,
): T[] {
  const free = existing.filter((option) => !asked.some((one) => one.id === option.id))
  /* The ids found so far for the options a child names by their `request_id`. */
  const named = new Map<string, number>()
  return asked.map((option) => {
    const parent =
      option.parent_request_id === undefined
        ? (option.parent_id ?? null)
        : (named.get(option.parent_request_id) ?? Number.NaN)
    const at =
      option.id === undefined
        ? free.findIndex((one) => one.value === option.value && (!isNested || (one.parent_id ?? null) === parent))
        : -1
    const [same] = at < 0 ? [] : free.splice(at, 1)
    const kept = same ? { ...option, id: same.id } : option
    if (kept.request_id !== undefined && kept.id !== undefined) named.set(kept.request_id, kept.id)
    return kept
  })
}

function keepIds(change: Change, field: Pick<Field, 'enums' | 'nested'> | null | undefined): Change {
  const { enums, nested } = change
  return {
    ...change,
    ...(enums && { enums: withIds(enums, field?.enums ?? [], false) }),
    ...(nested && { nested: withIds(nested, field?.nested ?? [], true) }),
  }
}

/* amo writes new options one by one, about 13 ms each, and its gateway gives up after 20 s with a part of them written.
   Options that keep their ids cost next to nothing. */
const MOST_NEW_OPTIONS = 1000

interface Listed {
  name?: string
  enums?: readonly { value: string; id?: number }[]
  nested?: readonly { value: string; id?: number }[]
}

function refuseTooManyOptions(operation: string, fields: readonly Listed[]): void {
  let added = 0
  for (const { enums = [], nested = [] } of fields) {
    for (const option of enums) if (option.id === undefined) added += 1
    for (const option of nested) if (option.id === undefined) added += 1
  }
  if (added > MOST_NEW_OPTIONS)
    throw new AmoError('invalid', { operation, faults: [{ path: 'enums', code: 'too_many', max: MOST_NEW_OPTIONS }] })
}

const texts = (options: readonly { value: string }[] | null | undefined) =>
  JSON.stringify(sorted((options ?? []).map(({ value }) => value)))
const links = (
  chained:
    | readonly { title?: string | null; catalog_id: number; parent_catalog_id?: number | null }[]
    | null
    | undefined,
) => JSON.stringify((chained ?? []).map((one) => [one.title ?? null, one.catalog_id, one.parent_catalog_id ?? null]))

/* amo answers 200 and keeps something else, or nothing, of what a field of this kind does not have: the currency of a text,
   a reminder of what is no birthday, stages of a tariff it does not have. */
function unkept(field: FieldDefinition, asked: Change & { code?: string }): string[] {
  const same = (key: 'name' | 'sort' | 'code' | 'group_id' | 'is_api_only' | 'is_visible') =>
    asked[key] === undefined || field[key] === asked[key]
  const isKept = {
    name: same('name'),
    sort: same('sort'),
    code: same('code'),
    group_id: same('group_id'),
    is_api_only: same('is_api_only'),
    is_visible: same('is_visible'),
    remind: asked.remind === undefined || field.remind === asked.remind,
    currency: asked.currency === undefined || field.currency === asked.currency,
    tracking_callback: asked.tracking_callback === undefined || field.tracking_callback === asked.tracking_callback,
    search_in: asked.search_in === undefined || String(field.search_in) === String(asked.search_in),
    enums: !asked.enums || texts(field.enums) === texts(asked.enums),
    nested: !asked.nested || texts(field.nested) === texts(asked.nested),
    chained_lists: !asked.chained_lists || links(field.chained_lists) === links(asked.chained_lists),
    required_statuses: !asked.required_statuses || pairs(field.required_statuses) === pairs(asked.required_statuses),
    hidden_statuses: !asked.hidden_statuses || stages(field.hidden_statuses) === stages(asked.hidden_statuses),
  }
  return Object.entries(isKept).flatMap(([key, holds]) => (holds ? [] : [key]))
}

function refuseUnkept(operation: string, faults: Fault[]): void {
  if (faults.length > 0) throw new AmoError('unknown_outcome', { operation, faults })
}

export function createCustomFields(transport: Transport, directory: Directory, of: FieldsOf): CustomFields {
  const place = placeOf(of)
  const forget = () => directory.forget('fields', of)

  /* What amo takes with a 200 and does otherwise than asked is refused before it is sent. */
  async function refuseIgnored(operation: string, writes: readonly Change[], isBatch: boolean): Promise<void> {
    const at = (index: number) => (isBatch ? `${index}.` : '')
    /* A field of a list keeps neither. */
    const faults: Fault[] =
      typeof of === 'object'
        ? writes.flatMap((write, index) =>
            (['required_statuses', 'group_id'] as const)
              .filter((key) => write[key] !== undefined)
              .map((key) => ({ path: `${at(index)}${key}`, code: 'not_for_lists' })),
          )
        : []
    /* For the closed stages amo keeps the main pipeline, whichever is named. */
    const closed = writes.flatMap((write, index) =>
      (write.hidden_statuses ?? []).flatMap(({ pipeline_id, status_id }, spot) =>
        (status_id === 142 || status_id === 143) && pipeline_id !== undefined
          ? [{ pipeline_id, path: `${at(index)}hidden_statuses.${spot}.pipeline_id` }]
          : [],
      ),
    )
    if (closed.length > 0) {
      const main = (await directory.pipelines()).find((pipeline) => pipeline.is_main)?.id
      for (const { pipeline_id, path } of closed) if (pipeline_id !== main) faults.push({ path, code: 'not_main' })
    }
    if (faults.length > 0) throw new AmoError('invalid', { operation, faults })
  }

  const listRequest = ({ type, order, limit }: FieldListOptions = {}): ListRequest<FieldDefinition> => ({
    operation: place.list.operation,
    key: 'custom_fields',
    shape: definitionShape,
    limit,
    parts: {
      path: place.list.path,
      query: { 'filter[type][]': type, 'order[sort]': order?.sort, 'order[id]': order?.id },
    },
    fits: type && ((field) => (type as readonly string[]).includes(field.type)),
  })

  const get = async (fieldId: number): Promise<FieldDefinition | null> => {
    const { operation, path } = place.get(fieldId)
    checkId(operation, fieldId)
    return getNamed(transport, operation, definitionShape, { path })
  }

  const patch = (fieldId: number, body: object): Promise<FieldDefinition> => {
    const { operation, path } = place.edit(fieldId)
    return writeOne(transport, operation, definitionShape, { path, body })
  }
  const patchMany = (body: readonly object[]) => {
    const { operation, path } = place.editMany
    return writeMany(transport, operation, { key: 'custom_fields', path, shape: definitionShape, body })
  }
  /* Only a change of one field answers truly of its hidden stages. */
  const hide = (fieldId: number, list: Hidden) => patch(fieldId, { hidden_statuses: hiddenWire(list) })

  async function createMany(inputs: readonly CustomFieldInput[]): Promise<FieldDefinition[]> {
    const { operation, path } = place.add
    const asked = checked(operation, z.array(fieldInput), inputs)
    refuseTooManyOptions(operation, asked)
    await refuseIgnored(operation, asked, asked.length > 1)
    try {
      const made = await writeMany(transport, operation, {
        key: 'custom_fields',
        path,
        shape: definitionShape,
        body: asked.map((input) => wire(input)),
      })
      const finish = async () => {
        for (const [index, field] of made.entries()) {
          const hidden = asked[index]?.hidden_statuses
          // oxlint-disable-next-line no-await-in-loop -- one after another, as the budget would have them anyway
          if (hidden?.length) made[index] = await hide(field.id, hidden)
        }
        refuseUnkept(
          operation,
          made.flatMap((field, index) => {
            const { hidden_statuses, ...wanted } = asked[index]!
            /* A creation names no hidden stages: none asked, none to look for. */
            const all = hidden_statuses?.length ? { ...wanted, hidden_statuses } : wanted
            return unkept(field, all).map((what) => ({ path: `${index}.${what}`, code: 'not_kept' }))
          }),
        )
        return made
      }
      return await afterWrite(
        operation,
        finish,
        made.map((field) => field.id),
      )
    } finally {
      await forget()
    }
  }

  async function update(fieldId: number, change: CustomFieldChange): Promise<FieldDefinition | null> {
    const { operation } = place.edit(fieldId)
    checkId(operation, fieldId)
    let asked: Change = checked(operation, fieldChange, change)
    if (saysNothing(asked)) return null
    if (needsIds(asked)) asked = keepIds(asked, await get(fieldId))
    refuseTooManyOptions(operation, [asked])
    await refuseIgnored(operation, [asked], false)
    const rest = wire(asked)
    try {
      const first = Object.keys(rest).length > 0 ? await patch(fieldId, rest) : undefined
      const finish = async () => {
        let field = first
        /* A closed stage that leaves the list takes the others with it; the same write once more keeps them. */
        if (asked.required_statuses && field && unkept(field, rest).includes('required_statuses'))
          field = await patch(fieldId, { required_statuses: asked.required_statuses })
        if (asked.hidden_statuses) field = await hide(fieldId, asked.hidden_statuses)
        refuseUnkept(
          operation,
          unkept(field!, asked).map((path) => ({ path, code: 'not_kept' })),
        )
        return field!
      }
      return await (first ? afterWrite(operation, finish, [fieldId]) : finish())
    } finally {
      await forget()
    }
  }

  const byId = async (): Promise<Map<number, FieldDefinition>> =>
    new Map((await everyOf(transport, listRequest())).map((field) => [field.id, field]))

  /* For a field that is not there amo refuses the whole request and names nobody: the list tells who is missing, in the
     words `changeMany` reads. What is written is kept, the answers are the only proof of what became of it. */
  const naming = (sent: readonly { id: number }[], answers: Map<number, FieldDefinition>): Transport => ({
    ...transport,
    async send(operation, parts) {
      try {
        const answer = await transport.send(operation, parts)
        const written = readList('custom_fields', operation, answer).elements
        for (const field of readAll(definitionShape, operation, answer, written)) answers.set(field.id, field)
        return answer
      } catch (error) {
        const isMissing =
          isAmoError(error, 'invalid') &&
          error.faults.length > 0 &&
          error.faults.every((fault) => fault.path === 'id' && fault.code === 'NotSupportedChoice')
        if (!isMissing) throw error
        const known = await byId()
        const missing = sent.filter(({ id: fieldId }) => !known.has(fieldId))
        if (missing.length === 0) throw error
        const faults = missing.map(({ id: fieldId }) => ({ path: String(fieldId), code: 'not_found' }))
        throw new AmoError('not_found', { operation, status: error.status, faults })
      }
    },
  })

  async function updateMany(changes: readonly (CustomFieldChange & { id: number })[]): Promise<Changed[]> {
    const { operation, path } = place.editMany
    const list = checked(operation, fieldChanges, changes)
    if (list.length === 0) return []
    /* A batch for a list wants the name (or the type) of each field, a card's does not. */
    const needsName = typeof of === 'object' && list.some((change) => change.name === undefined)
    const known = needsName || list.some(needsIds) ? await byId() : new Map<number, FieldDefinition>()
    const asked = list.map(({ id: fieldId, ...change }) => {
      const field = known.get(fieldId)
      const kept = keepIds(change, field)
      return { ...kept, id: fieldId, ...(needsName && { name: kept.name ?? field?.name }) }
    })
    refuseTooManyOptions(operation, asked)
    await refuseIgnored(operation, asked, asked.length > 1)
    const answers = new Map<number, FieldDefinition>()
    const body = asked.map((change) => wire(change))
    try {
      const told = await changeMany(naming(body, answers), operation, {
        key: 'custom_fields',
        path,
        body,
        isWhole: true,
      })
      const finish = async () => {
        const again = asked.filter((change) => {
          const field = answers.get(change.id)
          return field && change.required_statuses && unkept(field, change).includes('required_statuses')
        })
        if (again.length > 0) {
          const second = await patchMany(
            again.map(({ id: fieldId, required_statuses }) => ({ id: fieldId, required_statuses })),
          )
          for (const field of second) answers.set(field.id, field)
        }
        for (const [index, change] of asked.entries()) {
          if (!change.hidden_statuses || told[index]?.outcome === 'missing') continue
          try {
            // oxlint-disable-next-line no-await-in-loop -- one after another, as the budget would have them anyway
            answers.set(change.id, await hide(change.id, change.hidden_statuses))
            told[index] = { id: change.id, outcome: 'written', updated_at: null }
          } catch (error) {
            if (!isAmoError(error, 'not_found')) throw error
            told[index] = { id: change.id, outcome: 'missing', updated_at: null }
          }
        }
        /* The answer of a batch tells the group of before. */
        const now = asked.some((change) => change.group_id !== undefined) ? await byId() : undefined
        refuseUnkept(
          operation,
          asked.flatMap((change, index) => {
            const field = answers.get(change.id)
            if (!field) return []
            const read = now ? { ...field, group_id: now.get(change.id)?.group_id } : field
            return unkept(read, change).map((what) => ({ path: `${index}.${what}`, code: 'not_kept' }))
          }),
        )
        return told
      }
      const written = told.flatMap((one) => (one.outcome === 'written' ? [one.id] : []))
      return await (written.length > 0 ? afterWrite(operation, finish, written) : finish())
    } finally {
      await forget()
    }
  }

  return {
    pages: (options) => pagesOf(transport, listRequest(options)),
    all: (options) => everyOf(transport, listRequest(options)),
    get,
    async create(input) {
      const [made] = await createMany([input])
      return made!
    },
    createMany,
    update,
    updateMany,
    async remove(fieldId) {
      const { operation, path } = place.remove(fieldId)
      checkId(operation, fieldId)
      try {
        return await removeOne(transport, operation, { path })
      } finally {
        await forget()
      }
    },
    get groups() {
      return createGroups(transport, directory, of)
    },
  }
}

function createGroups(transport: Transport, directory: Directory, of: FieldsOf): FieldGroups {
  const LIST = 'GET /api/v4/{entity_type}/custom_fields/groups'
  const ADD = 'POST /api/v4/{entity_type}/custom_fields/groups'
  const GET = 'GET /api/v4/{entity_type}/custom_fields/groups/{id}'
  const EDIT = 'PATCH /api/v4/{entity_type}/custom_fields/groups/{id}'
  const REMOVE = 'DELETE /api/v4/{entity_type}/custom_fields/groups/{id}'
  const REFRESH = 'PATCH /api/v4/{entity_type}/custom_fields'
  const forget = () => directory.forget('fields', of)

  /* Segments and lists have no groups. */
  function pathOf(operation: string, group?: string): Record<string, string> {
    if (typeof of === 'object' || of === 'segments')
      throw new AmoError('invalid', { operation, faults: [{ path: 'of', code: 'no_groups' }] })
    if (group === undefined) return { entity_type: of }
    return { entity_type: of, id: checked(operation, z.object({ id: groupId }), { id: group }).id }
  }
  const get = async (group: string): Promise<FieldGroup | null> =>
    getNamed(transport, GET, groupShape, { path: pathOf(GET, group) })

  /* A change of a group reaches the `group_id` of its fields only when a field is written: an empty write of each does that. */
  async function refresh(ids: readonly number[]): Promise<void> {
    await writeMany(transport, REFRESH, {
      key: 'custom_fields',
      path: pathOf(REFRESH),
      shape: softObject({ id }),
      body: ids.map((fieldId) => ({ id: fieldId })),
    })
  }

  /* Fields that still carry a group. */
  async function carrying(group: string): Promise<number[]> {
    const fields = await everyOf(transport, {
      operation: 'GET /api/v4/{entity_type}/custom_fields',
      key: 'custom_fields',
      shape: softObject({ id, group_id: z.string().nullish() }),
      parts: { path: pathOf(LIST) },
    })
    return fields.filter((field) => field.group_id === group).map((field) => field.id)
  }

  async function createMany(inputs: readonly FieldGroupInput[]): Promise<FieldGroup[]> {
    const path = pathOf(ADD)
    const body = checked(ADD, z.array(groupInput), inputs)
    return writeMany(transport, ADD, { key: 'custom_field_groups', path, shape: groupShape, body })
  }

  return {
    all: async () =>
      everyOf(transport, {
        operation: LIST,
        key: 'custom_field_groups',
        shape: groupShape,
        parts: { path: pathOf(LIST) },
      }),
    get,
    async create(input) {
      const [made] = await createMany([input])
      return made!
    },
    createMany,
    async update(group, change) {
      const path = pathOf(EDIT, group)
      const body = checked(EDIT, groupChange, change)
      if (saysNothing(body)) return null
      /* amo takes what it does not know for no field, and empties the group. */
      for (const [index, fieldId] of (body.fields ?? []).entries()) {
        // oxlint-disable-next-line no-await-in-loop -- asked of amo once at most, the rest is remembered
        const field = await directory.field(of, fieldId)
        /* Marks of advertising stay in `statistic`. */
        if (!field || field.type === 'tracking_data')
          throw new AmoError('invalid', {
            operation: EDIT,
            faults: [{ path: `fields.${index}`, code: field ? 'statistic_only' : 'unknown_field' }],
          })
      }
      const before = body.fields ? ((await get(group))?.fields ?? []) : []
      try {
        const answer = await writeOne(transport, EDIT, groupShape, { path, body })
        if (!body.fields) return answer
        const touched = [...new Set([...body.fields, ...before])]
        await afterWrite(EDIT, () => refresh(touched), [group])
        return { ...answer, fields: body.fields }
      } finally {
        await forget()
      }
    },
    async remove(group) {
      const path = pathOf(REMOVE, group)
      const known = await get(group)
      try {
        const removed = await removeOne(transport, REMOVE, { path })
        /* amo leaves the `group_id` of a removed group on its fields. Who sends a removal again after a failure finds the
           group gone, and those who still carry it. */
        const left = removed && known ? (known.fields ?? []) : await carrying(group)
        if (left.length > 0) await (removed ? afterWrite(REMOVE, () => refresh(left), [group]) : refresh(left))
        return removed
      } finally {
        await forget()
      }
    },
  }
}
