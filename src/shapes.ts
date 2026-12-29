import { z } from 'zod'

/* WHAT IS READ OF AMO'S ANSWERS. Only what somebody relies on is required; unknown keys pass through as they are. */

export type EntityType = 'leads' | 'contacts' | 'companies'

const id = z.int().positive()
const seconds = z.int()
/* A list that was not asked for is absent, never empty: see `embeds` in entities.ts. */
const links = z.array(z.looseObject({ id })).optional()

const fieldValue = z.looseObject({
  /** A number comes as a string (`"12.5"`), a date as seconds. */
  value: z.unknown(),
  enum_id: z.int().nullish(),
  enum_code: z.string().nullish(),
})

export const filledFieldShape = z.looseObject({
  field_id: id,
  field_name: z.string().nullish(),
  field_code: z.string().nullish(),
  field_type: z.string().nullish(),
  values: z.array(fieldValue),
})

const common = {
  id,
  name: z.string().nullable(),
  /** 0 while the thing lies among the incoming requests. */
  responsible_user_id: z.int(),
  created_at: seconds,
  updated_at: seconds,
  /** `null` when nothing is filled in. A field without a value is absent. */
  custom_fields_values: z.array(filledFieldShape).nullable(),
}
const tags = z.array(z.looseObject({ id, name: z.string() })).optional()

export const leadShape = z.looseObject({
  ...common,
  price: z.number().nullish(),
  pipeline_id: id,
  status_id: id,
  closed_at: seconds.nullish(),
  _embedded: z.looseObject({
    tags,
    companies: links,
    contacts: z.array(z.looseObject({ id, is_main: z.boolean().optional() })).optional(),
    catalog_elements: links,
    loss_reason: links,
  }),
})

export const contactShape = z.looseObject({
  ...common,
  first_name: z.string().nullish(),
  last_name: z.string().nullish(),
  _embedded: z.looseObject({ tags, companies: links, leads: links, catalog_elements: links }),
})

export const companyShape = z.looseObject({
  ...common,
  _embedded: z.looseObject({ tags, contacts: links, leads: links, catalog_elements: links }),
})

export type FilledField = z.infer<typeof filledFieldShape>
export type Lead = z.infer<typeof leadShape>
export type Contact = z.infer<typeof contactShape>
export type Company = z.infer<typeof companyShape>

export const noteShape = z.looseObject({
  id,
  entity_id: id,
  note_type: z.string(),
  /** `&`, `<` and `>` of a text come as `&amp;`, `&lt;` and `&gt;`. */
  params: z.record(z.string(), z.unknown()).nullish(),
  created_at: seconds,
  updated_at: seconds,
  created_by: z.int().nullish(),
  responsible_user_id: z.int().nullish(),
})
export type Note = z.infer<typeof noteShape>

export const taskShape = z.looseObject({
  id,
  text: z.string().nullable(),
  entity_id: z.int().nullish(),
  entity_type: z.string().nullish(),
  task_type_id: z.int().nullish(),
  responsible_user_id: z.int(),
  is_completed: z.boolean(),
  complete_till: seconds,
  created_at: seconds,
  updated_at: seconds,
})
export type Task = z.infer<typeof taskShape>

export const incomingShape = z.looseObject({
  uid: z.string().min(1),
  source_uid: z.string().nullish(),
  source_name: z.string().nullish(),
  category: z.string(),
  pipeline_id: id,
  created_at: seconds,
  metadata: z.record(z.string(), z.unknown()).nullish(),
  _embedded: z.looseObject({ leads: links, contacts: links, companies: links }),
})
export type Incoming = z.infer<typeof incomingShape>

/* DICTIONARIES. They are kept in memory or in a table of the project, so unknown keys are dropped here. */

export const fieldShape = z.object({
  id,
  name: z.string(),
  code: z.string().nullish(),
  /** `text`, `select`, `multitext` (phones and mails), …: a type amo adds later is no fault. */
  type: z.string(),
  sort: z.int().nullish(),
  group_id: z.string().nullish(),
  is_api_only: z.boolean().nullish(),
  enums: z.array(z.object({ id, value: z.string(), sort: z.int().nullish() })).nullish(),
})
export type Field = z.infer<typeof fieldShape>

const stage = z.object({
  id,
  name: z.string(),
  sort: z.int(),
  /** 1: the incoming requests. */
  type: z.int(),
  color: z.string().nullish(),
  pipeline_id: id,
})
export type Stage = z.infer<typeof stage>

export const pipelineShape = z.object({
  id,
  name: z.string(),
  sort: z.int(),
  is_main: z.boolean(),
  is_archive: z.boolean(),
  is_unsorted_on: z.boolean(),
  _embedded: z.object({ statuses: z.array(stage).min(1) }),
})
export type Pipeline = z.infer<typeof pipelineShape>

export const personShape = z.object({
  id,
  name: z.string(),
  email: z.string().nullish(),
  lang: z.string().nullish(),
  rights: z.object({
    is_admin: z.boolean(),
    is_active: z.boolean(),
    is_free: z.boolean().nullish(),
    /** The department; `null` or 0 for the first one. */
    group_id: z.int().nullish(),
    role_id: z.int().nullish(),
  }),
})
export type Person = z.infer<typeof personShape>

export const accountShape = z.object({
  id,
  name: z.string(),
  subdomain: z.string(),
  /** Whose key it is. */
  current_user_id: z.int().nullish(),
  language: z.string().nullish(),
  country: z.string().nullish(),
  currency: z.string().nullish(),
  is_unsorted_on: z.boolean().nullish(),
  amojo_id: z.string().nullish(),
  /** The address of amo Drive: it differs by account. */
  drive_url: z.string().nullish(),
  _embedded: z.object({
    datetime_settings: z.object({
      /** `Europe/Moscow`: midnight of dates is reckoned by it. */
      timezone: z.string(),
    }),
  }),
})
export type Account = z.infer<typeof accountShape>
