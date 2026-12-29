// Dictionaries: the account, fields, pipelines, people, reasons of loss.

import { list, readFilters } from './list.ts'
import { link, NO_CONTENT, ok, problem, withs, type Ctx, type Reply } from './reply.ts'
import type { CustomField, EntityType, Pipeline, Status, User } from './types.ts'

/** Parts of the account that amo puts into `_embedded` when asked. */
const ACCOUNT_EMBEDDED = ['users_groups', 'task_types', 'datetime_settings', 'entity_names', 'amojo_rights']
const ACCOUNT_PLAIN = ['amojo_id', 'version', 'drive_url']

export function getAccount(ctx: Ctx): Reply {
  const { account } = ctx.world
  const { amojo_id, version, drive_url, task_types, users_groups, datetime_settings, ...base } = account
  const asked = withs(ctx, [...ACCOUNT_PLAIN, ...ACCOUNT_EMBEDDED])
  const parts: Record<string, unknown> = {
    amojo_id,
    version,
    drive_url,
    task_types,
    users_groups,
    datetime_settings,
    entity_names: {},
    amojo_rights: { can_direct: true, can_create_groups: true },
  }
  const pick = (names: string[]) =>
    Object.fromEntries(names.filter((name) => asked.has(name)).map((name) => [name, parts[name]]))
  const embedded = pick(ACCOUNT_EMBEDDED)
  return ok({
    ...base,
    // Both are the moment of the question.
    created_at: ctx.now,
    updated_at: ctx.now,
    ...pick(ACCOUNT_PLAIN),
    _links: link(ctx, 'account'),
    ...(Object.keys(embedded).length > 0 ? { _embedded: embedded } : {}),
  })
}

function fieldView(ctx: Ctx, field: CustomField) {
  return {
    ...field,
    account_id: ctx.world.account.id,
    _links: link(ctx, `${field.entity_type}/custom_fields/${field.id}`),
  }
}

export function listFields(ctx: Ctx): Reply {
  const fields = ctx.world.fields[ctx.params[0] as EntityType]
  return list(ctx, {
    key: 'custom_fields',
    items: fields,
    id: (field) => field.id,
    view: (field) => fieldView(ctx, field),
    filters: {
      type: (parts) => {
        const wanted = new Set(parts.map((part) => part.value))
        return (field) => wanted.has(field.type)
      },
    },
    orders: { id: (field) => field.id, sort: (field) => field.sort },
    natural: (a, b) => a.sort - b.sort || a.id - b.id,
    totals: true,
  })
}

export function getField(ctx: Ctx): Reply {
  const field = ctx.world.fields[ctx.params[0] as EntityType].find((one) => one.id === Number(ctx.params[1]))
  return field ? ok(fieldView(ctx, field)) : problem(404, 'Custom field not found')
}

/** A dictionary that amo gives whole, without pages. */
function whole(ctx: Ctx, path: string, key: string, items: unknown[]): Reply {
  // Nothing here has filters or pages: what was sent is ignored.
  for (const [, parts] of readFilters(ctx.query)) for (const part of parts) ctx.ignore(part.param)
  if (items.length === 0) return NO_CONTENT
  return {
    status: 200,
    list: key,
    json: { _total_items: items.length, _links: link(ctx, path), _embedded: { [key]: items } },
  }
}

const statusView = (ctx: Ctx, status: Status) => ({
  ...status,
  _links: link(ctx, `leads/pipelines/${status.pipeline_id}/statuses/${status.id}`),
})

const pipelineView = (ctx: Ctx, pipeline: Pipeline) => ({
  ...pipeline,
  _links: link(ctx, `leads/pipelines/${pipeline.id}`),
  _embedded: { statuses: pipeline._embedded.statuses.map((status) => statusView(ctx, status)) },
})

const noPipeline = () => problem(404, 'Pipeline not found')

export function listPipelines(ctx: Ctx): Reply {
  const pipelines = [...ctx.world.pipelines.values()].toSorted((a, b) => a.sort - b.sort)
  return whole(
    ctx,
    'leads/pipelines',
    'pipelines',
    pipelines.map((pipeline) => pipelineView(ctx, pipeline)),
  )
}

export function getPipeline(ctx: Ctx): Reply {
  const pipeline = ctx.world.pipelines.get(Number(ctx.params[0]))
  return pipeline ? ok(pipelineView(ctx, pipeline)) : noPipeline()
}

export function listStatuses(ctx: Ctx): Reply {
  const pipeline = ctx.world.pipelines.get(Number(ctx.params[0]))
  if (!pipeline) return noPipeline()
  const statuses = pipeline._embedded.statuses.map((status) => statusView(ctx, status))
  return whole(ctx, `leads/pipelines/${pipeline.id}/statuses`, 'statuses', statuses)
}

export function getStatus(ctx: Ctx): Reply {
  const pipeline = ctx.world.pipelines.get(Number(ctx.params[0]))
  if (!pipeline) return noPipeline()
  const status = pipeline._embedded.statuses.find((one) => one.id === Number(ctx.params[1]))
  return status ? ok(statusView(ctx, status)) : problem(404, 'Status not found')
}

function userView(ctx: Ctx, user: User, asked: Set<string>) {
  const embedded: Record<string, unknown> = {}
  if (asked.has('role')) embedded.roles = []
  if (asked.has('group'))
    embedded.groups = ctx.world.account.users_groups.filter((group) => group.id === (user.rights.group_id ?? 0))
  const { phone_number, amojo_id, ...shown } = user
  return {
    ...shown,
    ...(asked.has('phone_number') ? { phone_number } : {}),
    ...(asked.has('amojo_id') ? { amojo_id } : {}),
    _links: link(ctx, `users/${user.id}`),
    ...(Object.keys(embedded).length > 0 ? { _embedded: embedded } : {}),
  }
}

const USER_WITH = ['role', 'group', 'uuid', 'amojo_id', 'user_rank', 'phone_number']

export function listUsers(ctx: Ctx): Reply {
  const asked = withs(ctx, USER_WITH)
  return list(ctx, {
    key: 'users',
    items: [...ctx.world.users.values()],
    id: (user) => user.id,
    view: (user) => userView(ctx, user, asked),
    params: ['with'],
    totals: true,
  })
}

export function getUser(ctx: Ctx): Reply {
  const user = ctx.world.users.get(Number(ctx.params[0]))
  return user ? ok(userView(ctx, user, withs(ctx, USER_WITH))) : problem(404, 'User not found')
}

export function listLossReasons(ctx: Ctx): Reply {
  const reasons = [...ctx.world.lossReasons.values()].map((reason) => ({
    ...reason,
    _links: link(ctx, `leads/loss_reasons/${reason.id}`),
  }))
  return whole(ctx, 'leads/loss_reasons', 'loss_reasons', reasons)
}

export function getLossReason(ctx: Ctx): Reply {
  const reason = ctx.world.lossReasons.get(Number(ctx.params[0]))
  return reason
    ? ok({ ...reason, _links: link(ctx, `leads/loss_reasons/${reason.id}`) })
    : problem(404, 'Loss reason not found')
}

/** Where the account of the key is now: asked on the common host when the own one is gone. */
export function getSubdomain(ctx: Ctx): Reply {
  const { account } = ctx.world
  const subdomain = ctx.renamed ? 'renamed' : account.subdomain
  const zone = new URL(ctx.origin).hostname.endsWith('kommo.com') ? 'com' : 'ru'
  const domain = `${subdomain}.${zone === 'com' ? 'kommo' : 'amocrm'}.${zone}`
  return ok({ id: account.id, subdomain, domain, top_level_domain: zone })
}
