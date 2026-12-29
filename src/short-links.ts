import { z } from 'zod'

import { checked, writeMany } from './requests.ts'
import type { Transport } from './transport.ts'

/* SHORT LINKS. A link is made for one contact: when he follows it, amo notes the visit on his card. The same address asked
   for twice gives two different links. */

export const shortLinkShape = z.looseObject({
  /** The short address itself. */
  url: z.string(),
  account_id: z.int().optional(),
  metadata: z.looseObject({ entity_type: z.string(), entity_id: z.int() }).optional(),
})
export type ShortLink = z.infer<typeof shortLinkShape>

/* amo shortens web addresses alone: `mailto:`, `ftp:`, `tg:` are refused. */
const linkInput = z.strictObject({ url: z.url({ protocol: /^https?$/u }), contact_id: z.int().positive() })
export type ShortLinkInput = z.input<typeof linkInput>

export interface ShortLinks {
  create: (input: ShortLinkInput) => Promise<ShortLink>
  /** At most 250, all or none; in the order asked. A contact that is not there is `not_found`, its fault names his id. */
  createMany: (inputs: readonly ShortLinkInput[]) => Promise<ShortLink[]>
}

const ADD = 'POST /api/v4/short_links'

export function createShortLinks(transport: Transport): ShortLinks {
  async function createMany(inputs: readonly ShortLinkInput[]): Promise<ShortLink[]> {
    const body = inputs.map((input) => {
      const { url, contact_id } = checked(ADD, linkInput, input)
      return { url, metadata: { entity_type: 'contacts', entity_id: contact_id } }
    })
    return writeMany(transport, ADD, { key: 'short_links', shape: shortLinkShape, body })
  }
  return {
    async create(input) {
      const [made] = await createMany([input])
      return shortLinkShape.parse(made)
    },
    createMany,
  }
}
