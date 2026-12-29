import { z } from '#zod'

import { id, seconds, selfLinks } from './common.ts'
import { extra, softObject } from './soft.ts'

export const noteShape = softObject({
  id,
  entity_id: id,
  /** The department of the responsible person. */
  group_id: extra(z.int()),
  account_id: extra(z.int()),
  _links: selfLinks,
  note_type: z.string(),
  /** By the type, `noteParams` reads them. `&`, `<`, `>` and `"` of a `common` text come as `&amp;`, `&lt;`, … */
  /* A note without any amo may give an empty list, as PHP writes an empty map; not seen by ourselves. */
  params: z.preprocess(
    (value) => (Array.isArray(value) && value.length === 0 ? {} : value),
    z.record(z.string(), z.unknown()).nullish(),
  ),
  created_at: seconds,
  updated_at: seconds,
  created_by: z.int().nullish(),
  updated_by: z.int().nullish(),
  responsible_user_id: z.int().nullish(),
  /** Only when asked by `with: ['is_pinned']`. */
  is_pinned: z.boolean().optional(),
})
export type Note = z.infer<typeof noteShape>
