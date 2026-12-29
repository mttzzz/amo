import { z } from 'zod'

import type { Directory } from './directory.ts'
import { AmoError } from './errors.ts'
import { everyOf, type ListRequest, type Page, pagesOf } from './pages.ts'
import { checked, checkId, getOne, removeOne, saysNothing, writeMany, writeOne } from './requests.ts'
import { personShape } from './shapes.ts'
import { keepable } from './text.ts'
import type { Transport } from './transport.ts'

/* PEOPLE OF AN ACCOUNT AND THEIR ROLES. amo gives them to the key of an administrator only. Every write here tells the
   directory that its people are old. **Creating, switching on and off writes to people**: the reference is all that is
   known of them, none was ever sent to a real account. */

const id = z.int().positive()
const scope = z.enum(['A', 'G', 'M', 'D'])
/* Of a card: all of the five at once, and none greater than `view` (amo refuses that itself). */
const cardRights = z.strictObject({ view: scope, edit: scope, add: scope, delete: scope, export: scope })
const taskRights = z.strictObject({ edit: scope, delete: scope })
const stageRights = z.strictObject({
  entity_type: z.literal('leads'),
  pipeline_id: id,
  status_id: id,
  rights: z.strictObject({ view: scope, edit: scope, delete: scope, export: scope }),
})
const rightsParts = {
  leads: cardRights,
  contacts: cardRights,
  companies: cardRights,
  tasks: taskRights,
  mail_access: z.boolean(),
  catalog_access: z.boolean(),
  files_access: z.boolean().optional(),
  /** The stages named replace those there were; the incoming stage keeps its own. */
  status_rights: z.array(stageRights).optional(),
}
const newRights = z.strictObject(rightsParts)
const changedRights = z.strictObject(rightsParts).partial()

/* amo cuts a longer name of a role at 255. */
const roleName = z.string().transform(keepable).pipe(z.string().max(255).regex(/\S/u))
const roleInput = z.strictObject({ name: roleName, rights: newRights })
const roleChange = z.strictObject({
  name: roleName.optional(),
  /** By entity: what is named is replaced whole, the rest stays. */
  rights: changedRights.optional(),
})
export type RoleInput = z.input<typeof roleInput>
export type RoleChange = z.input<typeof roleChange>

/* A person's name may not hold marks but `. @ - _`, links, or more than 50 characters. */
const password = z.string().min(6).regex(/\d/u).regex(/[a-z]/u).regex(/[A-Z]/u)
const userInput = z.strictObject({
  email: z.string().regex(/^\S+@\S+$/u),
  /** `name` and `password` are needed for a person amo does not know yet. */
  name: z.string().max(50).regex(/\S/u).optional(),
  password: password.optional(),
  lang: z.enum(['ru', 'en', 'es']).optional(),
  rights: newRights
    .omit({ files_access: true })
    .partial()
    .extend({ is_free: z.boolean().optional(), role_id: id.nullish(), group_id: id.nullish() })
    .optional(),
})
export type UserInput = z.input<typeof userInput>

export type UserWith = 'role' | 'group' | 'uuid' | 'amojo_id' | 'user_rank' | 'phone_number'
export type RoleWith = 'users'

const rights = z.looseObject({
  ...personShape.shape.rights.shape,
  mail_access: z.boolean().nullish(),
  catalog_access: z.boolean().nullish(),
  files_access: z.boolean().nullish(),
  status_rights: z.array(z.looseObject({ pipeline_id: z.int(), status_id: z.int() })).nullish(),
})
const userShape = z.looseObject({
  ...personShape.shape,
  rights,
  uuid: z.string().nullish(),
  amojo_id: z.string().nullish(),
  /** `newbie`, `candidate`, `master`: whom a description of a stage is shown to. */
  user_rank: z.string().nullish(),
  phone_number: z.string().nullish(),
  _embedded: z
    .looseObject({
      roles: z.array(z.looseObject({ id, name: z.string() })).optional(),
      groups: z.array(z.looseObject({ id: z.int(), name: z.string() })).optional(),
    })
    .optional(),
})
export type User = z.infer<typeof userShape>

const roleShape = z.looseObject({
  id,
  name: z.string(),
  rights: z.looseObject({}),
  /* Ids of those who have the role. */
  _embedded: z.looseObject({ users: z.array(z.int()).optional() }).optional(),
})
export type Role = z.infer<typeof roleShape>

export interface UserListOptions {
  with?: readonly UserWith[]
  /** 250 by default, 50 when roles or groups are asked for: with them a page is megabytes. */
  limit?: number
}

export interface Users {
  /** Also the switched-off and free ones. amo knows no filters and no order here. */
  pages: (options?: UserListOptions) => AsyncGenerator<Page<User>, void, void>
  all: (options?: UserListOptions) => Promise<User[]>
  get: (id: number, options?: Pick<UserListOptions, 'with'>) => Promise<User | null>
  /** Ten at most; amo writes to each of them. Not seen by ourselves. */
  create: (inputs: readonly UserInput[]) => Promise<User[]>
  /** Ten at most, no administrators, on the Enterprise tariff only. Not seen by ourselves. */
  activate: (ids: readonly number[]) => Promise<void>
  deactivate: (ids: readonly number[]) => Promise<void>
}

export interface Roles {
  pages: (options?: { with?: readonly RoleWith[]; limit?: number }) => AsyncGenerator<Page<Role>, void, void>
  all: (options?: { with?: readonly RoleWith[] }) => Promise<Role[]>
  get: (id: number, options?: { with?: readonly RoleWith[] }) => Promise<Role | null>
  create: (input: RoleInput) => Promise<Role>
  createMany: (inputs: readonly RoleInput[]) => Promise<Role[]>
  /** `null`: nothing was named and nothing sent. */
  update: (id: number, change: RoleChange) => Promise<Role | null>
  /** `false`: there was none. */
  remove: (id: number) => Promise<boolean>
}

const AT_ONCE = 10

const withQuery = (keys: readonly string[] | undefined) => ({ with: keys?.length ? keys.join(',') : undefined })

function atOnce(operation: string, list: readonly unknown[]): void {
  if (list.length <= AT_ONCE) return
  throw new AmoError('invalid', { operation, faults: [{ path: '', code: 'too_many', max: AT_ONCE }] })
}

export function createUsers(transport: Transport, directory: Directory): Users {
  const LIST = 'GET /api/v4/users'
  const GET = 'GET /api/v4/users/{id}'
  const ADD = 'POST /api/v4/users'

  const listRequest = ({ with: keys, limit }: UserListOptions = {}): ListRequest<User> => ({
    operation: LIST,
    key: 'users',
    shape: userShape,
    limit: limit ?? (keys?.some((key) => key === 'role' || key === 'group') ? 50 : undefined),
    parts: { query: withQuery(keys) },
  })

  async function switchTo(operation: string, ids: readonly number[]): Promise<void> {
    for (const personId of ids) checkId(operation, personId)
    atOnce(operation, ids)
    if (ids.length === 0) return
    try {
      await transport.send(operation, { body: ids.map((personId) => ({ id: personId })) })
    } finally {
      await directory.forget('people')
    }
  }

  return {
    pages: (options) => pagesOf(transport, listRequest(options)),
    all: (options) => everyOf(transport, listRequest(options)),
    async get(personId, options) {
      checkId(GET, personId)
      return getOne(transport, GET, userShape, { path: { id: personId }, query: withQuery(options?.with) })
    },
    async create(inputs) {
      const body = checked(ADD, z.array(userInput), inputs)
      atOnce(ADD, body)
      try {
        return await writeMany(transport, ADD, { key: 'users', shape: userShape, body })
      } finally {
        await directory.forget('people')
      }
    },
    activate: (ids) => switchTo('POST /api/v4/users/activate', ids),
    deactivate: (ids) => switchTo('POST /api/v4/users/deactivate', ids),
  }
}

export function createRoles(transport: Transport, directory: Directory): Roles {
  const LIST = 'GET /api/v4/roles'
  const GET = 'GET /api/v4/roles/{id}'
  const ADD = 'POST /api/v4/roles'
  const EDIT = 'PATCH /api/v4/roles/{id}'
  const REMOVE = 'DELETE /api/v4/roles/{id}'

  const listRequest = ({
    with: keys,
    limit,
  }: { with?: readonly RoleWith[]; limit?: number } = {}): ListRequest<Role> => ({
    operation: LIST,
    key: 'roles',
    shape: roleShape,
    limit,
    parts: { query: withQuery(keys) },
  })

  /* A change of a role changes the rights of those who have it. */
  const forget = () => directory.forget('people')

  async function createMany(inputs: readonly RoleInput[]): Promise<Role[]> {
    const body = checked(ADD, z.array(roleInput), inputs)
    try {
      return await writeMany(transport, ADD, { key: 'roles', shape: roleShape, body })
    } finally {
      await forget()
    }
  }

  return {
    pages: (options) => pagesOf(transport, listRequest(options)),
    all: (options) => everyOf(transport, listRequest(options)),
    async get(roleId, options) {
      checkId(GET, roleId)
      return getOne(transport, GET, roleShape, { path: { id: roleId }, query: withQuery(options?.with) })
    },
    async create(input) {
      const [made] = await createMany([input])
      return made!
    },
    createMany,
    async update(roleId, change) {
      checkId(EDIT, roleId)
      const body = checked(EDIT, roleChange, change)
      if (saysNothing(body)) return null
      try {
        return await writeOne(transport, EDIT, roleShape, { path: { id: roleId }, body })
      } finally {
        await forget()
      }
    },
    async remove(roleId) {
      checkId(REMOVE, roleId)
      try {
        return await removeOne(transport, REMOVE, { path: { id: roleId } })
      } finally {
        await forget()
      }
    },
  }
}
