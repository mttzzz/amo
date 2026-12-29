import { z } from '#zod'

import { id, links, seconds, selfLinks } from './common.ts'
import { extra, softObject } from './soft.ts'

export const incomingShape = softObject({
  uid: z.string().min(1),
  account_id: extra(z.int()),
  _links: selfLinks,
  source_uid: z.string().nullish(),
  source_name: z.string().nullish(),
  category: z.string(),
  pipeline_id: id,
  created_at: seconds,
  metadata: z.record(z.string(), z.unknown()).nullish(),
  _embedded: softObject({ leads: links, contacts: links, companies: links }),
})
export type Incoming = z.infer<typeof incomingShape>
