import { z } from '#zod'

import { selfLinks } from '../shapes/common.ts'
import { extra, softObject } from '../shapes/soft.ts'

/* THE ROWS OF THE OLD LISTS. amo's own names; only what is certain is required. Its PHP writes an empty list or object as
   `{}` and an absent moment or id as 0: both are told plainly here. */

const isEmptyObject = (value: unknown): boolean =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).length === 0
/* `{}` in the place of nothing. */
const nothingAs = <T extends z.ZodType>(nothing: unknown, shape: T) =>
  z.preprocess((value) => (isEmptyObject(value) ? nothing : value), shape)

const id = z.int().positive()
const moment = z.int()
/** 0: there is none. */
const orNone = z
  .int()
  .transform((value) => value || null)
  .nullish()

const company = nothingAs(null, softObject({ id, name: z.string().nullish() }).nullable())
const linked = nothingAs({ id: [] }, softObject({ id: z.array(id) }))
const tags = nothingAs([], z.array(softObject({ id, name: z.string() })))
const fields = nothingAs(
  [],
  z.array(
    softObject({
      id,
      name: z.string(),
      code: z.string().nullish(),
      type_id: z.int(),
      values: z.array(softObject({ value: z.unknown(), enum: z.int().nullish() })),
    }),
  ),
)

const common = {
  id,
  account_id: extra(z.int()),
  group_id: extra(z.int()),
  _links: selfLinks,
  responsible_user_id: z.int(),
  created_by: z.int().nullish(),
  updated_by: z.int().nullish(),
  created_at: moment,
  updated_at: moment,
}
const named = {
  ...common,
  name: z.string().nullable(),
  tags,
  custom_fields: fields,
  closest_task_at: orNone,
}
const card = { ...named, company }

const lead = softObject({
  ...card,
  pipeline_id: id,
  status_id: id,
  sale: z.number().nullish(),
  sale_with_minor_units: extra(z.number().nullable()),
  is_deleted: z.boolean().optional(),
  closed_at: orNone,
  loss_reason_id: orNone,
  main_contact: nothingAs(null, softObject({ id }).nullable()),
  contacts: linked,
})
const person = softObject({
  ...card,
  first_name: z.string().nullish(),
  last_name: z.string().nullish(),
  leads: linked,
  is_unsorted: z.boolean().optional(),
  customers: extra(z.unknown()),
})
/* A company's row has no company and no names of a person. */
const firm = softObject({
  ...named,
  leads: linked,
  contacts: linked,
  is_unsorted: z.boolean().optional(),
  customers: extra(z.unknown()),
})
const task = softObject({
  ...common,
  /** The card: 1 a contact, 2 a deal, 3 a company; 0 and no `element_id`: none. */
  element_id: z.int(),
  element_type: z.int(),
  task_type: z.int(),
  text: z.string().nullable(),
  is_completed: z.boolean(),
  complete_till_at: moment,
  duration: z.int().nullish(),
  author_name: extra(z.string().nullable()),
  result: nothingAs(null, softObject({ text: z.string().nullish() }).nullable()),
})
const note = softObject({
  ...common,
  element_id: id,
  element_type: z.int(),
  /** By its number: 4 an ordinary note, 10 and 11 calls, 25 a message of a service. */
  note_type: z.int(),
  text: z.string().nullish(),
  params: nothingAs(null, z.record(z.string(), z.unknown()).nullish()),
  is_editable: extra(z.boolean()),
  attachment: extra(z.unknown()),
})

export const OLD_ROWS = { leads: lead, contacts: person, companies: firm, tasks: task, notes: note }
export type OldList = keyof typeof OLD_ROWS
export type OldRows = { [K in OldList]: z.output<(typeof OLD_ROWS)[K]> }
