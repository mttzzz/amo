import { z } from '#zod'

import { readAll, readList } from './answers.ts'
import { AmoError, isAmoError } from './errors.ts'
import { type Page, pagesOf } from './pages.ts'
import { type Changed, changeMany, checked, checkId, getNamed, removeMany, writeMany, writeOne } from './requests.ts'
import { selfLinks } from './shapes/common.ts'
import { extra, softObject } from './shapes/soft.ts'
import type { Transport } from './transport.ts'

/* TEMPLATES OF CHATS. An integration sees only its own. Unlike in names and notes, emoji are kept here. */

const id = z.int().positive()

const reviewShape = softObject({
  id,
  source_id: z.int().nullish(),
  /** `review`, `approved`, `paused`, `rejected`. */
  status: z.string(),
  reject_reason: z.string().nullish(),
})
export type TemplateReview = z.infer<typeof reviewShape>

export const chatTemplateShape = softObject({
  id,
  name: z.string(),
  content: z.string(),
  /** `amocrm` or `waba`. */
  type: z.string(),
  external_id: z.string().nullish(),
  is_editable: extra(z.boolean()),
  buttons: z.array(softObject({ type: z.string(), text: z.string(), url: z.string().optional() })),
  attachment: softObject({ id: z.string(), name: z.string().nullish(), type: z.string() }).nullish(),
  created_at: z.int(),
  updated_at: z.int(),
  waba_header: z.string().nullish(),
  waba_header_type: z.string().nullish(),
  waba_footer: z.string().nullish(),
  waba_category: z.string().nullish(),
  waba_language: z.string().nullish(),
  waba_template_type: extra(z.unknown()),
  waba_template_body: extra(z.unknown()),
  account_id: extra(z.int()),
  _links: selfLinks,
  /** amo is PHP: nothing comes as `[]`. */
  waba_examples: z.union([z.record(z.string(), z.string()), z.tuple([])]).nullish(),
  /** `draft`, `review`, `approved`, `paused`, `rejected`; told by the list, not always by one template. */
  review_status: z.string().nullish(),
  is_on_review: z.boolean().nullish(),
  /** Only when asked by `reviews`. */
  _embedded: softObject({ reviews: z.array(reviewShape).optional() }).optional(),
})
export type ChatTemplate = z.infer<typeof chatTemplateShape>

const text = z.string().min(1)
const button = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('inline'), text }),
  z.strictObject({ type: z.literal('url'), text, url: z.url() }),
])
const attachment = z.strictObject({
  /** The uuid of a file of amo Drive. **amo does not look whether there is one.** */
  id: z.uuid(),
  name: text,
  type: z.enum(['picture', 'file', 'document', 'video']),
})
const fields = {
  name: z.string().min(1).max(255),
  content: text,
  type: z.enum(['amocrm', 'waba']).optional(),
  /** Your own id of it. amo lets several templates share one. It cannot be taken away once given. */
  external_id: text.optional(),
  is_editable: z.boolean().optional(),
  /** They can be replaced and never taken away: amo refuses an empty list and ignores `null`. */
  buttons: z.array(button).min(1).readonly().optional(),
  waba_header: z.string().min(1).max(60).nullish(),
  waba_header_type: z.enum(['text', 'media']).optional(),
  waba_footer: text.optional(),
  waba_category: z.enum(['UTILITY', 'AUTHENTICATION', 'MARKETING']).optional(),
  waba_language: text.optional(),
  /** An example for every marker of the content. */
  waba_examples: z.record(z.string(), z.string()).optional(),
}
const templateInput = z.strictObject({ ...fields, attachment: attachment.optional() })
/* A WhatsApp Business template can be changed only while it is a draft. */
const templateChange = z.strictObject({
  ...fields,
  name: fields.name.optional(),
  content: fields.content.optional(),
  attachment: attachment.nullish(),
})
const verdict = z.strictObject({
  status: z.enum(['approved', 'paused', 'rejected']),
  reject_reason: z.string().max(65_535).optional(),
})

export type ChatTemplateInput = z.input<typeof templateInput>
export type ChatTemplateChange = z.input<typeof templateChange>
export type TemplateVerdict = z.input<typeof verdict>

export interface ChatTemplates {
  pages: (options?: {
    external_id?: string | readonly string[]
    reviews?: boolean
  }) => AsyncGenerator<Page<ChatTemplate>, void, void>
  get: (templateId: number, options?: { reviews?: boolean }) => Promise<ChatTemplate | null>
  create: (input: ChatTemplateInput) => Promise<ChatTemplate>
  createMany: (inputs: readonly ChatTemplateInput[]) => Promise<ChatTemplate[]>
  /** `null`: nothing was named, nothing sent. */
  update: (templateId: number, change: ChatTemplateChange) => Promise<ChatTemplate | null>
  updateMany: (changes: readonly (ChatTemplateChange & { id: number })[]) => Promise<Changed[]>
  /** Takes its attached file with it, unless something else holds the file. */
  remove: (templateId: number) => Promise<boolean>
  /** Resolves with the ids amo did not have. */
  removeMany: (ids: readonly number[]) => Promise<number[]>
  /**
   * Submits a WhatsApp template to be approved: the integration hears of it by the webhook `add_chat_template_review`.
   * With no WhatsApp Business source amo answers 200 and does nothing: `switched_off`, `waba`.
   */
  review: (templateId: number) => Promise<TemplateReview[]>
  /** What the review has come to; the integration says so itself. */
  setReview: (templateId: number, reviewId: number, to: TemplateVerdict) => Promise<TemplateReview>
}

const LIST = 'GET /api/v4/chats/templates'
const GET = 'GET /api/v4/chats/templates/{id}'
const ADD = 'POST /api/v4/chats/templates'
const EDIT = 'PATCH /api/v4/chats/templates/{id}'
const EDIT_MANY = 'PATCH /api/v4/chats/templates'
const REMOVE = 'DELETE /api/v4/chats/templates/{id}'
const REMOVE_MANY = 'DELETE /api/v4/chats/templates'
const SUBMIT = 'POST /api/v4/chats/templates/{id}/review'
const DECIDE = 'POST /api/v4/chats/templates/{id}/review/{review_id}'
const KEY = 'chat_templates'
/* amo gives no more to a page of templates. */
const PAGE = 50

export function createChatTemplates(transport: Transport): ChatTemplates {
  async function get(templateId: number, { reviews }: { reviews?: boolean } = {}): Promise<ChatTemplate | null> {
    checkId(GET, templateId)
    const query = { with: reviews ? 'reviews' : undefined }
    return getNamed(transport, GET, chatTemplateShape, { path: { id: templateId }, query })
  }
  async function createMany(inputs: readonly ChatTemplateInput[]): Promise<ChatTemplate[]> {
    const body = inputs.map((input) => checked(ADD, templateInput, input))
    return writeMany(transport, ADD, { key: KEY, shape: chatTemplateShape, body })
  }
  return {
    pages({ external_id, reviews } = {}) {
      const many = typeof external_id === 'object'
      const asked = external_id === undefined ? undefined : new Set(many ? external_id : [external_id])
      return pagesOf(transport, {
        operation: LIST,
        key: KEY,
        shape: chatTemplateShape,
        limit: PAGE,
        parts: {
          query: {
            [many ? 'filter[external_id][]' : 'filter[external_id]']: external_id,
            with: reviews ? 'reviews' : undefined,
          },
        },
        fits: (template) => asked?.has(template.external_id ?? '') ?? true,
      })
    },
    get,
    async create(input) {
      const [made] = await createMany([input])
      return chatTemplateShape.parse(made)
    },
    createMany,
    async update(templateId, change) {
      checkId(EDIT, templateId)
      const body = checked(EDIT, templateChange, change)
      if (Object.values(body).every((value) => value === undefined)) return null
      return writeOne(transport, EDIT, chatTemplateShape, { path: { id: templateId }, body })
    },
    async updateMany(changes) {
      const body = changes.map(({ id: templateId, ...change }) => ({
        id: templateId,
        ...checked(EDIT_MANY, templateChange, change),
      }))
      return changeMany(transport, EDIT_MANY, { key: KEY, body, isWhole: true })
    },
    async remove(templateId) {
      checkId(REMOVE, templateId)
      try {
        await transport.send(REMOVE, { path: { id: templateId } })
        return true
      } catch (error) {
        /* A template that is not there is a 500 «Failed to delete templates» to amo. */
        if (isAmoError(error, 'unknown_outcome') && error.status === 500) {
          /* A look that fails tells nothing: what became of the removal is still the answer. */
          if ((await get(templateId).catch(() => undefined)) === null) return false
        }
        throw error
      }
    },
    removeMany: (ids) => removeMany(transport, REMOVE_MANY, ids),
    async review(templateId) {
      checkId(SUBMIT, templateId)
      const answer = await transport.send(SUBMIT, { path: { id: templateId }, body: {} })
      /* Accepted without a word: what was submitted is not told. */
      if (answer.body === null)
        throw new AmoError('unknown_outcome', { operation: SUBMIT, status: answer.status, reason: 'empty' })
      const reviews = readAll(reviewShape, SUBMIT, answer, readList('reviews', SUBMIT, answer).elements)
      if (reviews.length > 0) return reviews
      /* Nothing was submitted, and amo does not say why. */
      if ((await get(templateId))?.type !== 'waba')
        throw new AmoError('invalid', { operation: SUBMIT, faults: [{ path: 'type', code: 'not_waba' }] })
      throw new AmoError('switched_off', { operation: SUBMIT, faults: [{ path: 'waba', code: 'switched_off' }] })
    },
    async setReview(templateId, reviewId, to) {
      checkId(DECIDE, templateId)
      checkId(DECIDE, reviewId, 'review_id')
      const path = { id: templateId, review_id: reviewId }
      return writeOne(transport, DECIDE, reviewShape, { path, body: checked(DECIDE, verdict, to) })
    },
  }
}
