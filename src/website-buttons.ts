import { z } from '#zod'

import { type Page, pagesOf } from './pages.ts'
import { checked, checkId, getNamed, writeOne } from './requests.ts'
import { extra, softObject } from './shapes/soft.ts'
import type { Transport } from './transport.ts'

/* BUTTONS FOR A SITE («CRM Plugin»), with the online chat that may stand in them. Creating is accepted and done a moment
   later. Each button is a source of its own, not told by `/sources`; while it lives its pipeline cannot be deleted, and the
   API has no way to delete it. */

const id = z.int().positive()

export const websiteButtonShape = softObject({
  source_id: id,
  button_id: id,
  /** `null`: in no pipeline, by the reference. */
  pipeline_id: id.nullable(),
  account_id: extra(z.int()),
  name: z.string().nullish(),
  creation_status: z.string().optional(),
  is_duplication_control_enabled: extra(z.boolean()),
  is_deleted: z.boolean().optional(),
  /** Only when asked by `scripts`: what goes on the site. */
  script: z.string().nullish(),
})
export type WebsiteButton = z.infer<typeof websiteButtonShape>

const createdShape = softObject({ source_id: id, trusted_websites: z.array(z.string()) })
export type CreatedWebsiteButton = z.infer<typeof createdShape>

/* amo takes ten domains. */
const websites = z.array(z.string().min(1)).min(1).max(10).readonly()
const buttonInput = z
  .strictObject({
    pipeline_id: id,
    trusted_websites: websites.optional(),
    /** A button for an app, without a site: the only case that needs no domain. */
    is_used_in_app: z.boolean().optional(),
  })
  .refine((input) => input.is_used_in_app === true || input.trusted_websites !== undefined, {
    path: ['trusted_websites'],
  })
const buttonChange = z.strictObject({ trusted_websites: z.strictObject({ add: websites }) })

export type WebsiteButtonInput = z.input<typeof buttonInput>
export type WebsiteButtonChange = z.input<typeof buttonChange>

export interface WebsiteButtons {
  pages: (options?: { scripts?: boolean }) => AsyncGenerator<Page<WebsiteButton>, void, void>
  get: (sourceId: number, options?: { scripts?: boolean }) => Promise<WebsiteButton | null>
  /** For the key of an integration with administrator rights. */
  create: (input: WebsiteButtonInput) => Promise<CreatedWebsiteButton>
  /** Domains can be added and never taken away. */
  update: (sourceId: number, change: WebsiteButtonChange) => Promise<WebsiteButton>
  /** Puts the online chat into the button: another source appears, of the chat. */
  addOnlineChat: (sourceId: number) => Promise<void>
}

const LIST = 'GET /api/v4/website_buttons'
const GET = 'GET /api/v4/website_buttons/{source_id}'
const ADD = 'POST /api/v4/website_buttons'
const EDIT = 'PATCH /api/v4/website_buttons/{source_id}'
const CHAT = 'POST /api/v4/website_buttons/{source_id}/online_chat'

const asked = (scripts: boolean | undefined) => ({ with: scripts ? 'scripts' : undefined })

export function createWebsiteButtons(transport: Transport): WebsiteButtons {
  return {
    pages: ({ scripts } = {}) =>
      pagesOf(transport, {
        operation: LIST,
        key: 'website_buttons',
        shape: websiteButtonShape,
        parts: { query: asked(scripts) },
      }),
    async get(sourceId, { scripts } = {}) {
      checkId(GET, sourceId, 'source_id')
      const parts = { path: { source_id: sourceId }, query: asked(scripts) }
      return getNamed(transport, GET, websiteButtonShape, parts)
    },
    async create(input) {
      return writeOne(transport, ADD, createdShape, { body: checked(ADD, buttonInput, input) })
    },
    async update(sourceId, change) {
      checkId(EDIT, sourceId, 'source_id')
      const body = checked(EDIT, buttonChange, change)
      return writeOne(transport, EDIT, websiteButtonShape, { path: { source_id: sourceId }, body })
    },
    async addOnlineChat(sourceId) {
      checkId(CHAT, sourceId, 'source_id')
      await transport.send(CHAT, { path: { source_id: sourceId } })
    },
  }
}
