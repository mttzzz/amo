// Sources of an integration with a widget, the buttons for a site and short links.

import { list } from './list.ts'
import {
  ACCEPTED,
  fail,
  isInt,
  isObject,
  mistyped,
  NO_CONTENT,
  overlong,
  problem,
  refused,
  requestId,
  type Ctx,
  type FieldError,
  type ItemErrors,
  type Reply,
} from './reply.ts'
import type { Source, WebsiteButton } from './types.ts'
import { exists, mainPipeline, nextId } from './world.ts'

/* The integration sees its own sources alone: those made with an external id. amo's own have none. */
const own = (ctx: Ctx) =>
  [...ctx.world.sources.values()].filter((source) => source.external_id !== undefined && !source.is_removed)

const view = (source: Source) => ({
  id: source.id,
  name: source.name,
  pipeline_id: source.pipeline_id,
  external_id: source.external_id,
  services: source.services ?? [],
  default: source.default ?? false,
  origin_code: source.origin_code ?? null,
  is_error: false,
  supports_comments: false,
})

const listed = (sources: Source[], view_: (source: Source, index: number) => unknown = view): Reply => ({
  status: 200,
  list: 'sources',
  json: { _total_items: sources.length, _embedded: { sources: sources.map(view_) } },
})

/** Neither filters but `external_id`, nor pages. */
export function listSources(ctx: Ctx): Reply {
  const asked = [...ctx.query.getAll('filter[external_id]'), ...ctx.query.getAll('filter[external_id][]')]
  let found = own(ctx)
  if (asked.length > 0 && !ctx.noFilters) found = found.filter((source) => asked.includes(source.external_id!))
  return found.length === 0 ? NO_CONTENT : listed(found)
}

export function getSource(ctx: Ctx): Reply {
  const source = own(ctx).find((one) => one.id === Number(ctx.params[0]))
  return source ? { status: 200, json: view(source) } : NO_CONTENT
}

const invalidItems = (errors: unknown[]) => problem(400, 'Invalid request items', { errors })

const unknownSources = (missing: [number, unknown][], words: (id: unknown) => string) =>
  invalidItems(
    missing.map(([place, id]) => ({
      request_id: String(place),
      errors: { code: 'EntityNotFound', path: 'id', detail: words(id) },
    })),
  )

function checkSource(ctx: Ctx, item: Record<string, unknown>, isNew: boolean): FieldError[] {
  const errors: FieldError[] = []
  const { name, external_id, pipeline_id, services, origin_code } = item
  if (name === undefined) {
    if (isNew) fail(errors, 'FieldMissing', 'name')
  } else if (typeof name !== 'string') mistyped(errors, 'name', 'string')
  else if (name === '') errors.push({ code: 'NotBlank', path: 'name', detail: 'This value should not be blank.' })
  else if (name.length > 128) overlong(errors, 'name', 128)
  if (isNew) {
    if (external_id === undefined) fail(errors, 'FieldMissing', 'external_id')
    else if (typeof external_id !== 'string') mistyped(errors, 'external_id', 'string')
    else {
      if (external_id.length > 40) overlong(errors, 'external_id', 40)
      if (!/^[\u0020-\u007E]+$/.test(external_id))
        errors.push({
          code: 'InvalidValue',
          path: 'external_id',
          detail: 'external_id must consists of ascii printable or space chars.',
        })
    }
  }
  if (pipeline_id !== undefined && !ctx.world.pipelines.has(pipeline_id as number))
    errors.push({
      code: 'PipelineNotExists',
      path: 'pipeline_id',
      detail: `Pipeline with id ${JSON.stringify(pipeline_id)} not exists`,
    })
  if (services === null) fail(errors, 'NotNullable', 'services')
  if (origin_code === null) fail(errors, 'NotNullable', 'origin_code')
  for (const [index, service] of (Array.isArray(services) ? services : []).entries()) {
    if (!isObject(service)) continue
    for (const key of ['type', 'pages'])
      if (service[key] === undefined) fail(errors, 'FieldMissing', `services.${index}.${key}`)
    for (const key of Object.keys(isObject(service.params) ? service.params : {}))
      if (key !== 'waba' && key !== 'is_supports_list_message')
        errors.push({
          code: 'FieldNotExpected',
          path: `services.${index}.params.${key}`,
          detail: 'This field was not expected.',
        })
  }
  return errors
}

/** `external_id` cannot be changed, unknown keys are swallowed. */
function change(ctx: Ctx, source: Source, item: Record<string, unknown>): void {
  if (typeof item.name === 'string') source.name = item.name
  if (isInt(item.pipeline_id)) source.pipeline_id = item.pipeline_id
  if (Array.isArray(item.services)) source.services = item.services
  if (typeof item.origin_code === 'string') source.origin_code = item.origin_code
  if (item.default === true) for (const other of own(ctx)) other.default = other === source
  else if (item.default === false) source.default = false
}

/** The batch of a write, or the refusal of what is none. */
function batchOf(ctx: Ctx): Record<string, unknown>[] | Reply {
  if (!Array.isArray(ctx.body) || ctx.body.length === 0) return problem(400, 'Request data can not be empty')
  if (ctx.body.length > 50) return problem(400, 'Request data  should contain 50 elements or less')
  return ctx.body.map((item) => (isObject(item) ? item : {}))
}

function faultyOf(ctx: Ctx, items: Record<string, unknown>[], isNew: boolean): ItemErrors[] {
  return items.flatMap((item, index) => {
    const errors = checkSource(ctx, item, isNew)
    return errors.length > 0 ? [{ request_id: requestId(item, index), errors }] : []
  })
}

export function createSources(ctx: Ctx): Reply {
  const items = batchOf(ctx)
  if (!Array.isArray(items)) return items
  const faulty = faultyOf(ctx, items, true)
  if (faulty.length > 0) return refused(faulty)
  const seen = new Set<unknown>()
  for (const [index, { external_id }] of items.entries()) {
    if (seen.has(external_id)) {
      const detail = `Duplicated value "${String(external_id)}" at path external_id`
      return refused([{ request_id: String(index), errors: [{ code: 'DuplicateValue', path: 'external_id', detail }] }])
    }
    seen.add(external_id)
  }
  for (const [index, { external_id }] of items.entries()) {
    const taken = own(ctx).find((source) => source.external_id === external_id)
    if (!taken) continue
    const detail = `source with id ${taken.id} and the same external_id ${String(external_id)} already exists`
    return invalidItems([
      { request_id: String(index), errors: { code: 'SourceAlreadyExists', path: 'external_id', detail } },
    ])
  }
  if (items.some((item) => typeof item.origin_code === 'string') && !ctx.world.channel) {
    const { origin_code } = items.find((item) => typeof item.origin_code === 'string')!
    return problem(400, `Origin code ${String(origin_code)} not found`)
  }
  const made = items.map((item) => {
    /* A removed source comes back under its external id: its id and its name stay, the answer shows the new name. */
    const removed = [...ctx.world.sources.values()].find(
      (source) => source.is_removed && source.external_id === item.external_id,
    )
    const id = removed?.id ?? nextId(ctx.world, ctx.world.sources)
    const source: Source = {
      id,
      name: '',
      type: 5,
      pipeline_id: mainPipeline(ctx.world).id,
      client_uuid: '00000000-0000-4000-8000-000000000001',
      external_id: item.external_id as string,
      default: false,
      services: [],
    }
    ctx.world.sources.set(id, source)
    change(ctx, source, item)
    const told = view(source)
    if (removed) source.name = removed.name
    return { source, told }
  })
  return listed(
    made.map((one) => one.source),
    (_, index) => ({ ...made[index]!.told, request_id: requestId(items[index], index) }),
  )
}

export function updateSource(ctx: Ctx): Reply {
  const id = Number(ctx.params[0])
  const source = own(ctx).find((one) => one.id === id)
  if (!source) return problem(404, `id not found: ${id}`)
  if (!isObject(ctx.body) || Object.keys(ctx.body).length === 0) return problem(400, 'This value should not be blank.')
  const errors = checkSource(ctx, ctx.body, false)
  if (errors.length > 0) return refused([{ request_id: '0', errors }])
  change(ctx, source, ctx.body)
  return { status: 200, json: view(source) }
}

/** All or nothing; of the same one twice the last one counts. */
export function updateSources(ctx: Ctx): Reply {
  const items = batchOf(ctx)
  if (!Array.isArray(items)) return items
  const sources = new Map(own(ctx).map((source) => [source.id, source]))
  const missing = items.flatMap((item, place): [number, unknown][] =>
    sources.has(item.id as number) ? [] : [[place, item.id]],
  )
  if (missing.length > 0) return unknownSources(missing, (id) => `source with id ${String(id)} not found`)
  const faulty = faultyOf(ctx, items, false)
  if (faulty.length > 0) return refused(faulty)
  const changed = new Map<number, Source>()
  for (const item of items) {
    const source = sources.get(item.id as number)!
    change(ctx, source, item)
    changed.set(source.id, source)
  }
  return listed([...changed.values()])
}

export function removeSource(ctx: Ctx): Reply {
  const id = Number(ctx.params[0])
  const source = own(ctx).find((one) => one.id === id)
  if (!source) return problem(404, `id not found: ${id}`)
  source.is_removed = true
  return NO_CONTENT
}

export function removeSources(ctx: Ctx): Reply {
  const items = batchOf(ctx)
  if (!Array.isArray(items)) return items
  const known = new Set(own(ctx).map((source) => source.id))
  const missing = items.flatMap((item, place): [number, unknown][] =>
    known.has(item.id as number) ? [] : [[place, item.id]],
  )
  if (missing.length > 0) return unknownSources(missing, (id) => `source with id = ${String(id)} not found`)
  for (const item of items) ctx.world.sources.get(item.id as number)!.is_removed = true
  return NO_CONTENT
}

// Buttons for a site.

const buttonView = (ctx: Ctx, button: WebsiteButton) => ({
  account_id: ctx.world.account.id,
  source_id: button.source_id,
  button_id: button.button_id,
  is_duplication_control_enabled: false,
  name: '',
  creation_status: 'created',
  pipeline_id: button.pipeline_id,
  is_deleted: false,
  ...(ctx.query.get('with') === 'scripts' && {
    script: `<script src="${ctx.origin}/buttons/${button.button_id}.js" async></script>`,
  }),
})

export function listButtons(ctx: Ctx): Reply {
  return list(ctx, {
    key: 'website_buttons',
    items: [...ctx.world.websiteButtons.values()],
    view: (button) => buttonView(ctx, button),
    id: (button) => button.source_id,
    params: ['with'],
  })
}

const buttonOf = (ctx: Ctx) => ctx.world.websiteButtons.get(Number(ctx.params[0]))
const noButton = () => problem(404, 'Source not found')

export function getButton(ctx: Ctx): Reply {
  const button = buttonOf(ctx)
  return button ? { status: 200, json: buttonView(ctx, button) } : noButton()
}

/** A button is a source of its own, which `/sources` does not tell. */
function addSource(ctx: Ctx, type: number, name: string, pipeline: number): number {
  const id = nextId(ctx.world, ctx.world.sources)
  const client = '00000000-0000-4000-8000-000000000001'
  ctx.world.sources.set(id, { id, name, type, pipeline_id: pipeline, client_uuid: client })
  return id
}

export function createButton(ctx: Ctx): Reply {
  const body = isObject(ctx.body) ? ctx.body : {}
  const { pipeline_id, trusted_websites, is_used_in_app } = body
  if (pipeline_id === undefined) {
    const errors: FieldError[] = []
    fail(errors, 'FieldMissing', 'pipeline_id')
    return refused([{ request_id: '0', errors }])
  }
  if (!ctx.world.pipelines.has(pipeline_id as number)) return problem(400, 'Pipeline not found')
  const websites = Array.isArray(trusted_websites) ? (trusted_websites as string[]) : []
  if (websites.length === 0 && is_used_in_app !== true)
    return problem(400, 'Invalid trusted websites provided with isUsedInApp param')
  const sourceId = addSource(ctx, 6, 'CRM Plugin', pipeline_id as number)
  ctx.world.websiteButtons.set(sourceId, {
    source_id: sourceId,
    button_id: nextId(ctx.world, ctx.world.websiteButtons),
    pipeline_id: pipeline_id as number,
    trusted_websites: websites,
    has_online_chat: false,
  })
  return { status: 202, json: { source_id: sourceId, trusted_websites: websites, name: null } }
}

export function updateButton(ctx: Ctx): Reply {
  const button = buttonOf(ctx)
  if (!button) return noButton()
  if (!isObject(ctx.body) || Object.keys(ctx.body).length === 0) return problem(400, 'This value should not be blank.')
  const websites = isObject(ctx.body.trusted_websites) ? ctx.body.trusted_websites.add : undefined
  if (!Array.isArray(websites) || websites.length === 0) {
    const errors: FieldError[] = [
      { code: 'NotBlank', path: 'trusted_websites.add', detail: 'This value should not be blank.' },
      { code: 'TooFew', path: 'trusted_websites.add', detail: 'This collection should contain 1 element or more.' },
    ]
    return refused([{ request_id: '0', errors }])
  }
  button.trusted_websites = [...new Set([...button.trusted_websites, ...(websites as string[])])]
  return { status: 200, json: buttonView(ctx, button) }
}

export function addOnlineChat(ctx: Ctx): Reply {
  const button = buttonOf(ctx)
  if (!button) return noButton()
  if (!button.has_online_chat) addSource(ctx, 12, 'Онлайн чат', button.pipeline_id)
  button.has_online_chat = true
  return ACCEPTED
}

// Short links.

const badLinks = (errors: Record<string, unknown>): Reply => ({
  status: 400,
  json: {
    errors,
    title: 'Incorrect parameters',
    type: 'https://httpstatus.es/400',
    status: 400,
    detail: 'Some parameters incorrect. All errors are saved in "errors" key.',
  },
})

/** All or none; a contact that is not there is named by its id. */
export function createShortLinks(ctx: Ctx): Reply {
  if (!Array.isArray(ctx.body)) return badLinks({ 'Invalid item': isObject(ctx.body) ? ctx.body.url : ctx.body })
  if (ctx.body.length === 0) return badLinks({ 'Empty items': [] })
  const items: { url: string; entity_id: number }[] = []
  for (const item of ctx.body) {
    const metadata = isObject(item) && isObject(item.metadata) ? item.metadata : {}
    if (!isObject(item) || typeof item.url !== 'string' || item.url === '') return badLinks({ 'Invalid item': item })
    if (metadata.entity_type !== 'contacts') return badLinks({ 'Entity type is invalid': item })
    items.push({ url: item.url, entity_id: metadata.entity_id as number })
  }
  const missing = items.flatMap(({ entity_id }, place): [number, number][] =>
    exists(ctx.world, { type: 'contacts', id: entity_id }) ? [] : [[place, entity_id]],
  )
  if (missing.length > 0) {
    /* PHP writes a map whose keys are 0, 1, 2… as a list. */
    const isList = missing.every(([place], index) => place === index)
    const named = isList ? missing.map(([, id]) => id) : Object.fromEntries(missing)
    return badLinks({ contacts_not_found: named })
  }
  const unlinkable = items.filter(({ url }) => !/^https?:\/\/\S+$/i.test(url))
  if (unlinkable.length > 0) {
    const account_id = ctx.world.account.id
    const incorrect_url = unlinkable.map(({ url, entity_id }) => ({
      url,
      properties: [{ type: 1, account_id, contact_id: entity_id }],
    }))
    return badLinks({ incorrect_url })
  }
  const made = items.map(({ url, entity_id }) => {
    const short = `https://amo.sh/K/${ctx.world.shortLinks.length + 1}`
    ctx.world.shortLinks.push({ url: short, target: url, contact_id: entity_id })
    return { url: short, account_id: ctx.world.account.id, metadata: { entity_type: 'contacts', entity_id } }
  })
  return { status: 201, list: 'short_links', json: { _embedded: { short_links: made } } }
}
