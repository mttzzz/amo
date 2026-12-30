import { z } from '#zod'

import { id, seconds, selfLinks } from './common.ts'
import { extra, softObject } from './soft.ts'

export const taskShape = softObject({
  id,
  text: z.string().nullable(),
  /** The department of the responsible person. */
  group_id: extra(z.int()),
  account_id: extra(z.int()),
  _links: selfLinks,
  entity_id: z.int().nullish(),
  entity_type: z.string().nullish(),
  task_type_id: z.int().nullish(),
  responsible_user_id: z.int(),
  is_completed: z.boolean(),
  complete_till: seconds,
  duration: z.int().nullish(),
  /** `null` when there is none: amo then gives an empty list. A few completed tasks have one without a text. */
  result: z.preprocess(
    (value) => (Array.isArray(value) && value.length === 0 ? null : value),
    softObject({ text: z.string().nullish() }).nullish(),
  ),
  created_by: z.int().nullish(),
  updated_by: z.int().nullish(),
  created_at: seconds,
  updated_at: seconds,
})
export type Task = z.infer<typeof taskShape>
