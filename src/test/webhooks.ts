// Webhooks as a resource: one per address. amo switches a silent one off; a test does so by `disabled = true`.

import { WEBHOOK_EVENTS } from '../webhooks.ts'
import {
  fail,
  isInt,
  isObject,
  mistyped,
  NO_CONTENT,
  problem,
  refused,
  type Ctx,
  type FieldError,
  type Reply,
} from './reply.ts'
import type { Webhook } from './types.ts'
import { nextId } from './world.ts'

const events = new Set<string>(WEBHOOK_EVENTS)

const view = (ctx: Ctx, hook: Webhook, settings: unknown) => ({
  id: hook.id,
  destination: hook.destination,
  created_at: hook.created_at,
  updated_at: hook.updated_at,
  account_id: ctx.world.account.id,
  created_by: hook.created_by,
  sort: hook.sort,
  disabled: hook.disabled,
  settings,
})

const MOST = 100
const sameAddress = (one: string) => (hook: Webhook) => hook.destination.toLowerCase() === one.toLowerCase()

/** No pages; the filter takes the exact address, the case of letters apart. */
export function listWebhooks(ctx: Ctx): Reply {
  const asked = ctx.query.get('filter[destination]') ?? ctx.query.get('filter[destination][]')
  let found = [...ctx.world.webhooks.values()]
  if (asked !== null && !ctx.noFilters) found = found.filter(sameAddress(asked))
  const webhooks = found.map((hook) => view(ctx, hook, hook.settings.toSorted()))
  return { status: 200, list: 'webhooks', json: { _total_items: webhooks.length, _embedded: { webhooks } } }
}

/** What amo says of an address it will not call: of one with no host of the outside, of one that is no web address. */
function addressFaults(address: string): FieldError[] {
  const url = URL.parse(address)
  const isWeb = url?.protocol === 'http:' || url?.protocol === 'https:'
  const isOutside = url?.hostname.includes('.') === true && url.hostname !== '127.0.0.1'
  const fault = (path: string, detail: string) => ({ code: '57c2f299-1154-4870-89bb-ef3b1f5ad229', path, detail })
  return [
    ...(isOutside ? [] : [fault('destination.destination', 'Invalid URL')]),
    ...(isWeb ? [] : [fault('destination', 'This value is not a valid URL.')]),
  ]
}

/** The address of a request, or the refusal of one that has none. */
function addressOf(body: unknown): string | Reply {
  const errors: FieldError[] = []
  if (!isObject(body) || body.destination === undefined) fail(errors, 'FieldMissing', 'destination')
  else if (typeof body.destination !== 'string') mistyped(errors, 'destination', 'string')
  return errors.length > 0 ? refused([{ request_id: '0', errors }]) : (body as Webhook).destination
}

export function subscribe(ctx: Ctx): Reply {
  const address = addressOf(ctx.body)
  if (typeof address !== 'string') return address
  const body = ctx.body as Record<string, unknown>
  const { settings, sort } = body
  const errors = addressFaults(address)
  if (settings === undefined) fail(errors, 'FieldMissing', 'settings')
  else if (!Array.isArray(settings)) mistyped(errors, 'settings', 'array')
  else if (settings.length === 0)
    errors.push({ code: 'NotBlank', path: 'settings', detail: 'This value should not be blank.' })
  else
    for (const [index, name] of settings.entries()) {
      const catalog = /^(?:add|update|delete)_catalog_(?<id>\d+)$/.exec(String(name))?.groups?.id
      if (!events.has(String(name)) && !(catalog && ctx.world.catalogs.has(Number(catalog))))
        fail(errors, 'NotSupportedChoice', `settings.${index}`)
    }
  for (const key of Object.keys(body))
    if (key !== 'destination' && key !== 'settings' && key !== 'sort')
      errors.push({ code: 'FieldNotExpected', path: key, detail: 'This field was not expected.' })
  if (errors.length > 0) return refused([{ request_id: '0', errors }])

  const wanted = [...new Set(settings as string[])]
  const known = [...ctx.world.webhooks.values()].find(sameAddress(address))
  if (!known && ctx.world.webhooks.size >= MOST) return problem(422, 'Webhooks limit is reached')
  const hook: Webhook = known ?? {
    id: nextId(ctx.world, ctx.world.webhooks),
    destination: address,
    settings: [],
    sort: 1,
    disabled: false,
    created_by: ctx.world.account.current_user_id,
    created_at: ctx.now,
    updated_at: ctx.now,
  }
  Object.assign(hook, { destination: address, settings: wanted, updated_at: ctx.now })
  if (isInt(sort)) hook.sort = sort
  ctx.world.webhooks.set(hook.id, hook)
  return { status: 201, json: view(ctx, hook, Object.fromEntries(wanted.map((name) => [name, 1]))) }
}

export function unsubscribe(ctx: Ctx): Reply {
  const address = addressOf(ctx.body)
  if (typeof address !== 'string') return address
  const hook = [...ctx.world.webhooks.values()].find(sameAddress(address))
  if (!hook) return problem(404, 'Webhook not found')
  ctx.world.webhooks.delete(hook.id)
  return NO_CONTENT
}
