// Roles and the writes about people, as amo answers: docs/facts.md, «People and roles». Creating and switching people is
// written from the reference alone.

import { list } from './list.ts'
import {
  type Ctx,
  fail,
  type FieldError,
  isObject,
  type ItemErrors,
  link,
  NO_CONTENT,
  ok,
  problem,
  refused,
  type Reply,
  requestId,
} from './reply.ts'
import type { Role, User } from './types.ts'
import { nextId } from './world.ts'

const SCOPES = ['A', 'G', 'M', 'D']
const CARD_ACTIONS = ['view', 'edit', 'add', 'delete', 'export']
const ENTITIES: Record<string, string[]> = {
  leads: CARD_ACTIONS,
  contacts: CARD_ACTIONS,
  companies: CARD_ACTIONS,
  tasks: ['edit', 'delete'],
}
const RIGHTS = [...Object.keys(ENTITIES), 'mail_access', 'catalog_access']

/** `A` is the widest. */
const widerThan = (one: unknown, other: unknown): boolean =>
  SCOPES.indexOf(one as string) < SCOPES.indexOf(other as string)

function checkRights(errors: FieldError[], rights: Record<string, unknown>): void {
  for (const [entity, actions] of Object.entries(ENTITIES)) {
    const own = rights[entity]
    if (own === undefined) continue
    if (!isObject(own)) {
      fail(errors, 'NotSupportedChoice', `rights.${entity}`)
      continue
    }
    for (const action of actions) {
      if (own[action] === undefined) fail(errors, 'FieldMissing', `rights.${entity}.${action}`)
      else if (!SCOPES.includes(own[action] as string)) fail(errors, 'NotSupportedChoice', `rights.${entity}.${action}`)
      else if (actions.includes('view') && action !== 'view' && action !== 'add' && widerThan(own[action], own.view))
        errors.push({
          code: 'FieldConflict',
          path: `rights.${entity}.${action}`,
          detail: `Right dependency error: field ${action} can not be greater than view`,
        })
    }
  }
  if (Array.isArray(rights.status_rights)) {
    for (const [index, one] of rights.status_rights.entries()) {
      const own = isObject(one) && isObject(one.rights) ? one.rights : {}
      for (const action of ['view', 'edit', 'delete', 'export']) {
        if (own[action] === undefined) fail(errors, 'FieldMissing', `rights.status_rights.${index}.rights.${action}`)
      }
    }
  }
}

const roleView = (ctx: Ctx, role: Role, users: boolean) => ({
  ...role,
  _links: link(ctx, `roles/${role.id}`),
  ...(users
    ? {
        _embedded: {
          users: [...ctx.world.users.values()]
            .filter((user) => user.rights.role_id === role.id)
            .map(({ id, name, email, lang }) => ({ id, name, email, lang, _links: link(ctx, `users/${id}`) })),
        },
      }
    : {}),
})

const noRole = () => problem(404, 'Role not found')

export function listRoles(ctx: Ctx): Reply {
  const users = ctx.query.get('with') === 'users'
  return list(ctx, {
    key: 'roles',
    items: [...ctx.world.roles.values()],
    id: (role) => role.id,
    view: (role) => roleView(ctx, role, users),
    params: ['with'],
    totals: true,
  })
}

export function getRole(ctx: Ctx): Reply {
  const role = ctx.world.roles.get(Number(ctx.params[0]))
  return role ? ok(roleView(ctx, role, ctx.query.get('with') === 'users')) : noRole()
}

/* What amo adds to the rights a role was made with. It lists the rights to stages and lists too, which is left empty. */
const ROLE_DEFAULTS = {
  files_access: false,
  status_rights: [],
  catalog_rights: [],
  custom_fields_rights: null,
  oper_day_reports_view_access: false,
  oper_day_user_tracking: false,
}

/* amo cuts a longer name of a role. */
const kept = (name: string): string => name.slice(0, 255)

export function createRoles(ctx: Ctx): Reply {
  if (!Array.isArray(ctx.body) || ctx.body.length === 0) return problem(400, 'Request data can not be empty')
  const items = ctx.body as Record<string, unknown>[]
  const faults: ItemErrors[] = []
  for (const [index, item] of items.entries()) {
    const errors: FieldError[] = []
    if (Object.keys(item).length === 0)
      errors.push({ code: 'NotBlank', path: String(index), detail: 'This value should not be blank.' })
    else {
      for (const key of Object.keys(item)) {
        if (!['name', 'rights', 'request_id'].includes(key))
          errors.push({ code: 'FieldNotExpected', path: key, detail: 'This field was not expected.' })
      }
      if (item.name === undefined) fail(errors, 'FieldMissing', 'name')
      if (!isObject(item.rights)) fail(errors, 'FieldMissing', 'rights')
      else {
        for (const key of RIGHTS) if (item.rights[key] === undefined) fail(errors, 'FieldMissing', `rights.${key}`)
        checkRights(errors, item.rights)
      }
    }
    if (errors.length > 0) faults.push({ request_id: requestId(item, index), errors })
  }
  if (faults.length > 0) return refused(faults)
  const made = items.map((item, index) => {
    const role: Role = {
      id: nextId(ctx.world, ctx.world.roles),
      name: kept(item.name as string),
      rights: { ...ROLE_DEFAULTS, ...(item.rights as Record<string, unknown>) },
    }
    ctx.world.roles.set(role.id, role)
    return { ...roleView(ctx, role, false), request_id: requestId(items[index], index) }
  })
  return { status: 201, json: { _total_items: made.length, _embedded: { roles: made } } }
}

export function updateRole(ctx: Ctx): Reply {
  const role = ctx.world.roles.get(Number(ctx.params[0]))
  if (!role) return noRole()
  const body = isObject(ctx.body) ? ctx.body : {}
  if (Object.keys(body).length === 0) return problem(400, 'This value should not be blank.')
  const errors: FieldError[] = []
  for (const key of Object.keys(body)) {
    if (key !== 'name' && key !== 'rights')
      errors.push({ code: 'FieldNotExpected', path: key, detail: 'This field was not expected.' })
  }
  if (body.name === '') errors.push({ code: 'NotBlank', path: 'name', detail: 'This value should not be blank.' })
  if (isObject(body.rights)) checkRights(errors, body.rights)
  if (errors.length > 0) return refused([{ request_id: '0', errors }])
  if (typeof body.name === 'string') role.name = kept(body.name)
  if (isObject(body.rights)) role.rights = { ...role.rights, ...body.rights }
  return ok(roleView(ctx, role, false))
}

export function removeRole(ctx: Ctx): Reply {
  return ctx.world.roles.delete(Number(ctx.params[0])) ? NO_CONTENT : noRole()
}

/* Creating and switching people: from the reference alone. */

export function createUsers(ctx: Ctx): Reply {
  if (!Array.isArray(ctx.body) || ctx.body.length === 0) return problem(400, 'Request data can not be empty')
  if (ctx.body.length > 10) return problem(400, 'No more than 10 users at once')
  const items = ctx.body as Record<string, unknown>[]
  const faults: ItemErrors[] = []
  for (const [index, item] of items.entries()) {
    const errors: FieldError[] = []
    if (typeof item.email !== 'string') fail(errors, 'FieldMissing', 'email')
    if (errors.length > 0) faults.push({ request_id: requestId(item, index), errors })
  }
  if (faults.length > 0) return refused(faults)
  const { users } = ctx.world.limits
  const active = [...ctx.world.users.values()].filter((user) => user.rights.is_active).length
  /* Free people count too. */
  if (users >= 0 && active + items.length > users) return problem(400, `User limit (${users}) exceeded`)
  const made = items.map((item, index) => {
    const id = nextId(ctx.world, ctx.world.users)
    const rights = isObject(item.rights) ? item.rights : {}
    const user: User = {
      id,
      name: (item.name as string | undefined) ?? (item.email as string),
      email: item.email as string,
      lang: (item.lang as string | undefined) ?? 'en',
      rights: {
        ...rights,
        is_admin: false,
        is_free: rights.is_free === true,
        is_active: true,
        group_id: (rights.group_id as number | null | undefined) ?? null,
      },
    }
    ctx.world.users.set(id, user)
    return { ...user, request_id: requestId(items[index], index) }
  })
  return { status: 201, json: { _total_items: made.length, _embedded: { users: made } } }
}

export const switchUsers =
  (active: boolean) =>
  (ctx: Ctx): Reply => {
    const items = Array.isArray(ctx.body) ? (ctx.body as Record<string, unknown>[]) : []
    if (items.length === 0 || items.length > 10) return problem(400, 'No more than 10 users at once')
    const users = items.map((item) => ctx.world.users.get(Number(item.id)))
    if (users.some((user) => !user || user.rights.is_admin)) return problem(400, 'Administrators can not be changed')
    for (const user of users) user!.rights.is_active = active
    return active ? { status: 202 } : NO_CONTENT
  }
