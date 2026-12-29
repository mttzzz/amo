// Templates of chats and their review for WhatsApp.

import { list, strings } from './list.ts'
import {
  isObject,
  NO_CONTENT,
  overlong,
  problem,
  refused,
  requestId,
  type Ctx,
  type FieldError,
  type Reply,
} from './reply.ts'
import type { ChatTemplate } from './types.ts'
import { nextId } from './world.ts'

const KEY = 'chat_templates'
const WABA_FIELDS = ['waba_footer', 'waba_category', 'waba_language', 'waba_examples'] as const

function view(ctx: Ctx, template: ChatTemplate) {
  const { reviews, waba, ...shown } = template
  return {
    ...shown,
    account_id: ctx.world.account.id,
    waba_header: waba.waba_header ?? null,
    waba_header_type: waba.waba_header_type ?? null,
    ...(template.type === 'waba' && { ...waba, review_status: reviews[0]?.status ?? 'draft' }),
    ...(ctx.query.get('with') === 'reviews' && {
      is_on_review: reviews.some((review) => review.status === 'review'),
      _embedded: { reviews },
    }),
  }
}

/* A list, and the answer to a creation, name every field of WhatsApp; one template alone does not. */
const inList = (ctx: Ctx, template: ChatTemplate) => ({
  waba_footer: null,
  waba_category: null,
  waba_template_type: null,
  waba_template_body: null,
  waba_language: null,
  waba_examples: null,
  ...view(ctx, template),
})

const listed = (ctx: Ctx, templates: ChatTemplate[]): Reply => ({
  status: 200,
  list: KEY,
  json: { _total_items: templates.length, _embedded: { [KEY]: templates.map((template) => inList(ctx, template)) } },
})

/** Newest first, by `external_id` oldest first; 50 a page at most; no other filter. */
export function listTemplates(ctx: Ctx): Reply {
  const isByExternalId = ctx.query.has('filter[external_id]') || ctx.query.has('filter[external_id][]')
  return list(ctx, {
    key: KEY,
    items: [...ctx.world.chatTemplates.values()],
    view: (template) => inList(ctx, template),
    id: (template) => template.id,
    filters: { external_id: strings((template) => template.external_id) },
    natural: (a, b) => (isByExternalId ? a.id - b.id : b.id - a.id),
    params: ['with'],
    max: 50,
  })
}

export function getTemplate(ctx: Ctx): Reply {
  const template = ctx.world.chatTemplates.get(Number(ctx.params[0]))
  return template ? { status: 200, json: view(ctx, template) } : problem(404, 'Template not found')
}

const blank = (path: string): FieldError => ({ code: 'NotBlank', path, detail: 'This value should not be blank.' })

function faultsOf(item: Record<string, unknown>, isNew: boolean): FieldError[] {
  const errors: FieldError[] = []
  for (const key of ['name', 'content']) {
    const value = item[key]
    if (value === undefined) {
      if (isNew) errors.push({ code: 'FieldMissing', path: key, detail: 'This field is missing.' })
    } else if (value === '' || value === null) errors.push(blank(key))
  }
  if (typeof item.name === 'string' && item.name.length > 255) overlong(errors, 'name', 255)
  if (item.type !== undefined && item.type !== 'amocrm' && item.type !== 'waba')
    errors.push({ code: 'NotSupportedChoice', path: 'type', detail: 'The value you selected is not a valid choice.' })
  if (Array.isArray(item.buttons) && item.buttons.length === 0)
    errors.push({ code: 'TooFew', path: 'buttons', detail: 'This collection should contain 1 element or more.' })
  if (!isNew && item.external_id === null) errors.push(blank('external_id'))
  return errors
}

/* What cannot be taken away stays: buttons and `external_id` given as `null` change nothing. */
function change(ctx: Ctx, template: ChatTemplate, item: Record<string, unknown>): void {
  for (const key of ['name', 'content', 'type', 'external_id'] as const) {
    const value = item[key]
    if (typeof value === 'string') template[key] = value
  }
  if (typeof item.is_editable === 'boolean') template.is_editable = item.is_editable
  if (Array.isArray(item.buttons)) template.buttons = item.buttons
  if (item.attachment === null) template.attachment = null
  else if (isObject(item.attachment)) template.attachment = { ...item.attachment, is_external: true }
  for (const key of [...WABA_FIELDS, 'waba_header', 'waba_header_type'])
    if (item[key] !== undefined) template.waba[key] = item[key]
  template.updated_at = ctx.now
}

const missingTemplates = (missing: unknown[]) =>
  problem(400, 'Invalid request items', {
    errors: missing.map((id) => ({
      code: 'EntityNotFound',
      path: 'id',
      detail: `Template with id ${String(id)} not found`,
    })),
  })

function batchOf(ctx: Ctx): Record<string, unknown>[] | Reply {
  if (!Array.isArray(ctx.body) || ctx.body.length === 0) return problem(400, 'This value should not be blank.')
  return ctx.body.map((item) => (isObject(item) ? item : {}))
}

function faulty(items: Record<string, unknown>[], isNew: boolean): Reply | undefined {
  const found = items.flatMap((item, index) => {
    const errors = faultsOf(item, isNew)
    return errors.length > 0 ? [{ request_id: requestId(item, index), errors }] : []
  })
  return found.length > 0 ? refused(found) : undefined
}

export function createTemplates(ctx: Ctx): Reply {
  const items = batchOf(ctx)
  if (!Array.isArray(items)) return items
  const fault = faulty(items, true)
  if (fault) return fault
  const made = items.map((item) => {
    const id = nextId(ctx.world, ctx.world.chatTemplates)
    const template: ChatTemplate = {
      id,
      type: 'amocrm',
      name: '',
      content: '',
      created_at: ctx.now,
      updated_at: ctx.now,
      buttons: [],
      attachment: null,
      is_editable: false,
      external_id: null,
      waba: {},
      reviews: [],
    }
    change(ctx, template, item)
    ctx.world.chatTemplates.set(id, template)
    return template
  })
  return listed(ctx, made)
}

export function updateTemplate(ctx: Ctx): Reply {
  const id = Number(ctx.params[0])
  const template = ctx.world.chatTemplates.get(id)
  if (!template) return missingTemplates([id])
  const item = isObject(ctx.body) ? ctx.body : {}
  const errors = faultsOf(item, false)
  if (errors.length > 0) return refused([{ request_id: '0', errors }])
  change(ctx, template, item)
  return { status: 200, json: view(ctx, template) }
}

/** All or nothing; of the same one twice the last one counts. */
export function updateTemplates(ctx: Ctx): Reply {
  const items = batchOf(ctx)
  if (!Array.isArray(items)) return items
  const missing = items.filter((item) => !ctx.world.chatTemplates.has(item.id as number)).map((item) => item.id)
  if (missing.length > 0) return missingTemplates(missing)
  const fault = faulty(items, false)
  if (fault) return fault
  const changed = new Map<number, ChatTemplate>()
  for (const item of items) {
    const template = ctx.world.chatTemplates.get(item.id as number)!
    change(ctx, template, item)
    changed.set(template.id, template)
  }
  return listed(ctx, [...changed.values()])
}

export function removeTemplate(ctx: Ctx): Reply {
  return ctx.world.chatTemplates.delete(Number(ctx.params[0])) ? NO_CONTENT : problem(500, 'Failed to delete templates')
}

export function removeTemplates(ctx: Ctx): Reply {
  const items = batchOf(ctx)
  if (!Array.isArray(items)) return items
  const missing = items.filter((item) => !ctx.world.chatTemplates.has(item.id as number)).map((item) => item.id)
  if (missing.length > 0) return missingTemplates(missing)
  for (const item of items) ctx.world.chatTemplates.delete(item.id as number)
  return NO_CONTENT
}

const noEntity = () => problem(404, 'Requested entity not found')

/* A source of a WhatsApp Business number: only to such is a template submitted. */
const wabaSources = (ctx: Ctx) =>
  [...ctx.world.sources.values()].filter((source) =>
    source.services?.some((service) => isObject(service) && isObject(service.params) && service.params.waba === true),
  )

/** With nowhere to submit to amo answers 200 and an empty list. */
export function submitTemplate(ctx: Ctx): Reply {
  const template = ctx.world.chatTemplates.get(Number(ctx.params[0]))
  if (!template) return noEntity()
  if (template.type === 'waba')
    for (const source of wabaSources(ctx))
      if (!template.reviews.some((review) => review.source_id === source.id))
        template.reviews.push({
          id: nextId(ctx.world, new Set()),
          source_id: source.id,
          status: 'review',
          reject_reason: '',
        })
  return {
    status: 200,
    list: 'reviews',
    json: { _total_items: template.reviews.length, _embedded: { reviews: template.reviews } },
  }
}

export function decideReview(ctx: Ctx): Reply {
  const [templateId, reviewId] = ctx.params.map(Number)
  const template = ctx.world.chatTemplates.get(templateId!)
  const review = template?.reviews.find((one) => one.id === reviewId)
  if (!review) return noEntity()
  const { status, reject_reason } = isObject(ctx.body) ? ctx.body : {}
  if (status !== 'approved' && status !== 'paused' && status !== 'rejected')
    return refused([
      {
        request_id: '0',
        errors: [
          { code: 'NotSupportedChoice', path: 'status', detail: 'The value you selected is not a valid choice.' },
        ],
      },
    ])
  review.status = status
  if (typeof reject_reason === 'string') review.reject_reason = reject_reason
  return { status: 200, json: review }
}
