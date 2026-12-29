import { z } from '#zod'

import { readBody } from '../answers.ts'
import type { Directory } from '../directory.ts'
import { AmoError, isAmoError } from '../errors.ts'
import { afterWrite, checked, checkId } from '../requests.ts'
import { keepable } from '../text.ts'
import type { Transport } from '../transport.ts'
import { mapOf } from './shapes.ts'

/* HOW AN ACCOUNT IS SET UP, where the API has nothing: departments, kinds of tasks, the archive of pipelines, the look of
   the board's card. What these addresses answer and how they mislead: docs/private.md. */

const ADD_DEPARTMENT = 'POST /ajax/groups/add/'
const RENAME_DEPARTMENT = 'POST /ajax/groups/set/{id}/'
const REMOVE_DEPARTMENT = 'POST /ajax/groups/del/{id}/'
const DEPARTMENTS = 'GET /api/v4/account'
const TASK_TYPES = 'POST /ajax/tasks/types/'
const ARCHIVE = 'PATCH /ajax/leads/pipelines/{id}'
const LOOK = 'GET /ajax/v2/pipeline/{id}/settings/tile'
const SET_LOOK = 'POST /ajax/v2/pipeline/{id}/settings/tile'

/* A longer name amo cuts in silence: a department's to 32 characters, a kind of task's to 16. */
const named = (limit: number) => z.string().transform(keepable).pipe(z.string().max(limit).regex(/\S/u))
const departmentName = named(32)
const taskTypeInput = z.strictObject({
  name: named(16),
  /** `ff8f92`, a `#` in front is taken too. What is no colour amo replaces with its own in silence. */
  color: z
    .string()
    .regex(/^#?[\da-f]{6}$/iu)
    .optional(),
  /** One of amo's icons, from 0; an unknown one refuses the whole kind. */
  icon_id: z.int().min(0).optional(),
})
export type TaskTypeInput = z.input<typeof taskTypeInput>

/** The entity a place of the card shows: 1 the contact, 2 the deal, 3 the company. */
const entity = z.union([z.literal(1), z.literal(2), z.literal(3)])
const place = z.strictObject({
  entity_type: entity,
  /** `name`, `budget`, `date_create`, or the id of a custom field. **amo keeps whatever is written**, an unknown id too. */
  field_name: z.union([z.string().min(1), z.int().positive()]),
})
export type CardPlace = z.input<typeof place>

const lookInput = z.strictObject({
  show_avatar: z.boolean(),
  show_last_message: z.boolean(),
  /** Seven places in the order of the card (contact, company, date of creation, a field, name of the deal, a field,
      budget); `null` is an empty one, what is not given is empty too. */
  positions: z.array(place.nullable()).max(7),
})
export type CardLookInput = z.input<typeof lookInput>

/** A place as amo tells it: the id of a field as text, an empty place as two nulls. */
const toldPlace = z
  .object({
    /* A kind of card nobody knows is a changed shape: taken for an empty place, the next `set` would erase it. */
    entity_type: z.preprocess((value) => (value === null ? null : Number(value)), entity.nullable()),
    field_name: z.coerce.string().nullable(),
  })
  .transform(({ entity_type, field_name }) =>
    entity_type === null || field_name === null || field_name === '' ? null : { entity_type, field_name },
  )
const lookShape = z.object({
  _embedded: z.object({
    items: z.object({
      settings: z.object({
        tile: z.object({ show_avatar: z.boolean(), show_last_message: z.boolean(), positions: z.array(toldPlace) }),
      }),
    }),
  }),
})
export type CardLook = z.output<typeof lookShape>['_embedded']['items']['settings']['tile']
const savedShape = z.object({ _embedded: z.object({ items: z.object({ errors: z.array(z.unknown()).length(0) }) }) })

/* A refusal is a 200 without `status`, its reason in words of the account's language. */
const departmentShape = z.union([
  z.object({ status: z.literal('ok'), data: z.unknown() }),
  z.object({ status: z.undefined().optional(), data: z.string() }),
])
const departmentAdded = z.object({ ID: z.int().positive(), NAME: z.string() })
const taskTypeShape = z.union([
  z.object({ status: z.literal('OK'), data: z.unknown() }),
  z.object({ status: z.literal('FAIL') }),
])

export interface Setup {
  departments: {
    /** A name is cut by amo at 32 characters, so a longer one is refused here; two may bear one name. */
    add: (name: string) => Promise<{ id: number; name: string }>
    rename: (id: number, name: string) => Promise<void>
    /** `false`: there is no such department. */
    remove: (id: number) => Promise<boolean>
  }
  taskTypes: {
    /** The id of the new kind. A name is cut by amo at 16 characters, so a longer one is refused here. */
    add: (input: TaskTypeInput) => Promise<number>
    /** Kinds of one's own; amo's (1, 2, 3) are refused here. An id that is not there is passed over. */
    remove: (ids: readonly number[]) => Promise<void>
  }
  pipelines: {
    /** Into the archive: the deals stay in it, the official PATCH ignores `is_archive`. **The main pipeline cannot go**
     *  (amo answers 500, `unknown_outcome`). */
    archive: (pipelineId: number) => Promise<void>
    restore: (pipelineId: number) => Promise<void>
  }
  /** Which fields stand on the card of a pipeline's board. */
  cardLook: {
    /** `null`: there is no such pipeline (amo itself would answer with its usual look). */
    get: (pipelineId: number) => Promise<CardLook | null>
    /** The whole look at once. **`applyForAll` gives it to every pipeline of the account**; never tried on a live one. */
    set: (pipelineId: number, look: CardLookInput, options?: { applyForAll?: boolean }) => Promise<void>
  }
}

const missing = (operation: string) =>
  new AmoError('not_found', { operation, faults: [{ path: 'id', code: 'not_found' }] })

export function createSetup(transport: Transport, directory: Directory): Setup {
  /* Stage 142 stands in every pipeline there is. */
  const exists = async (pipelineId: number) => (await directory.stage(pipelineId, 142)) !== null

  async function departments(): Promise<number[]> {
    const shape = z.object({ _embedded: z.object({ users_groups: z.array(z.object({ id: z.int() })) }) })
    const answer = await transport.send(DEPARTMENTS, { query: { with: 'users_groups' } })
    return readBody(shape, DEPARTMENTS, answer)._embedded.users_groups.map(({ id }) => id)
  }

  /* The words of a refusal depend on the account's language: whether the department is there is asked of the account. */
  async function department(operation: string, id: number, form: Record<string, string>): Promise<boolean> {
    checkId(operation, id)
    const answer = await transport.send(operation, { path: { id }, form })
    const told = readBody(departmentShape, operation, answer)
    if (told.status === 'ok') return true
    if (!(await departments()).includes(id)) return false
    throw new AmoError('invalid', { operation, status: answer.status, faults: [{ path: 'name', code: 'refused' }] })
  }

  /* Whether it was there is asked before: afterwards «gone» and «never there» look alike, whatever the answer says. */
  async function removeDepartment(id: number): Promise<boolean> {
    checkId(REMOVE_DEPARTMENT, id)
    if (!(await departments()).includes(id)) return false
    const answer = await transport.send(REMOVE_DEPARTMENT, { path: { id }, form: {} })
    const isRefused = await afterWrite(
      REMOVE_DEPARTMENT,
      async () =>
        readBody(departmentShape, REMOVE_DEPARTMENT, answer).status !== 'ok' && (await departments()).includes(id),
    )
    if (isRefused) {
      const faults = [{ path: 'id', code: 'refused' }]
      throw new AmoError('invalid', { operation: REMOVE_DEPARTMENT, status: answer.status, faults })
    }
    return true
  }

  async function shelve(pipelineId: number, is_archive: boolean): Promise<void> {
    checkId(ARCHIVE, pipelineId)
    try {
      const answer = await transport.send(ARCHIVE, { path: { id: pipelineId }, body: { is_archive } })
      readBody(z.object({ id: z.literal(pipelineId), is_archive: z.literal(is_archive) }), ARCHIVE, answer)
    } catch (error) {
      /* A pipeline that is not there is answered by a 500, like any other failure of this address. Where that cannot be
         asked either, the write stays not known: the failure of the question must not pass for «nothing was done». */
      if (isAmoError(error, 'unknown_outcome') && !(await exists(pipelineId).catch(() => true))) throw missing(ARCHIVE)
      throw error
    } finally {
      await directory.forget('pipelines')
    }
  }

  const departmentsGroup: Setup['departments'] = {
    async add(name) {
      const form = { name: checked(ADD_DEPARTMENT, departmentName, name) }
      const answer = await transport.send(ADD_DEPARTMENT, { form })
      const told = readBody(departmentShape, ADD_DEPARTMENT, answer)
      if (told.status !== 'ok') {
        const faults = [{ path: 'name', code: 'refused' }]
        throw new AmoError('invalid', { operation: ADD_DEPARTMENT, status: answer.status, faults })
      }
      const { ID, NAME } = readBody(departmentAdded, ADD_DEPARTMENT, { ...answer, body: told.data })
      return { id: ID, name: NAME }
    },
    async rename(id, name) {
      const form = { name: checked(RENAME_DEPARTMENT, departmentName, name) }
      if (!(await department(RENAME_DEPARTMENT, id, form))) throw missing(RENAME_DEPARTMENT)
    },
    remove: removeDepartment,
  }

  const taskTypes: Setup['taskTypes'] = {
    async add(input) {
      const { name, color, icon_id } = checked(TASK_TYPES, taskTypeInput, input)
      const form = {
        ACTION: 'ADD',
        NAME: name,
        ...(color !== undefined && { COLOR: color.replace('#', '') }),
        ...(icon_id !== undefined && { ICON_ID: icon_id }),
      }
      const answer = await transport.send(TASK_TYPES, { form })
      const told = readBody(taskTypeShape, TASK_TYPES, answer)
      if (told.status === 'FAIL')
        throw new AmoError('invalid', {
          operation: TASK_TYPES,
          status: answer.status,
          faults: [{ path: 'name', code: 'refused' }],
        })
      return readBody(z.object({ ID: z.int().positive() }), TASK_TYPES, { ...answer, body: told.data }).ID
    },
    async remove(ids) {
      for (const id of ids) checkId(TASK_TYPES, id, 'ids')
      if (ids.length === 0) return
      /* The answer to a removal of amo's own kinds reads like success. */
      if (ids.some((id) => id <= 3)) {
        throw new AmoError('invalid', { operation: TASK_TYPES, faults: [{ path: 'ids', code: 'system_kind' }] })
      }
      const answer = await transport.send(TASK_TYPES, { form: { ACTION: 'ALL_EDIT', 'delete[]': ids } })
      /* The answer lists the kinds of one's own that are left. */
      const left = z.object({ status: z.literal('OK'), data: mapOf(z.object({ id: z.int() })) })
      const kept = Object.values(readBody(left, TASK_TYPES, answer).data).filter(({ id }) => ids.includes(id))
      if (kept.length > 0) {
        const faults = kept.map(({ id }) => ({ path: String(id), code: 'not_removed' }))
        throw new AmoError('unknown_outcome', { operation: TASK_TYPES, status: answer.status, faults })
      }
    },
  }

  return {
    departments: departmentsGroup,
    taskTypes,
    pipelines: {
      archive: (pipelineId) => shelve(pipelineId, true),
      restore: (pipelineId) => shelve(pipelineId, false),
    },
    cardLook: {
      async get(pipelineId) {
        checkId(LOOK, pipelineId)
        if (!(await exists(pipelineId))) return null
        const answer = await transport.send(LOOK, { path: { id: pipelineId } })
        return readBody(lookShape, LOOK, answer)._embedded.items.settings.tile
      },
      async set(pipelineId, look, options) {
        checkId(SET_LOOK, pipelineId)
        const { show_avatar, show_last_message, positions } = checked(SET_LOOK, lookInput, look)
        if (!(await exists(pipelineId))) throw missing(SET_LOOK)
        const places = Object.fromEntries(
          Array.from({ length: 7 }, (_, index) => {
            const put = positions[index]
            return [
              `position_${index + 1}`,
              put ? { entity_type: String(put.entity_type), field_name: String(put.field_name) } : {},
            ]
          }),
        )
        const tile = {
          show_avatar,
          show_last_message,
          positions: places,
          apply_for_all: options?.applyForAll ?? false,
        }
        const answer = await transport.send(SET_LOOK, { path: { id: pipelineId }, body: { settings: { tile } } })
        readBody(savedShape, SET_LOOK, answer)
      },
    },
  }
}
