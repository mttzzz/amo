import { z } from '#zod'

import { id } from './common.ts'

/* DICTIONARIES. They are kept in memory or in a table of the project, so unknown keys are dropped here. */

export const enumShape = z.object({ id, value: z.string(), sort: z.int().nullish(), code: z.string().nullish() })

export const fieldShape = z.object({
  id,
  name: z.string(),
  code: z.string().nullish(),
  /** `text`, `select`, `multitext` (phones and mails), …: a type amo adds later is no fault. */
  type: z.string(),
  sort: z.int().nullish(),
  group_id: z.string().nullish(),
  is_api_only: z.boolean().nullish(),
  enums: z.array(enumShape).nullish(),
  /** Stages a deal does not enter while the field is empty. */
  required_statuses: z.array(z.object({ pipeline_id: z.int(), status_id: z.int() })).nullish(),
  /** Of a list's field: whether its column shows, and whether an element must have it. */
  is_visible: z.boolean().nullish(),
  is_required: z.boolean().nullish(),
  /** The options of a `category` field: a flat list, a child names its parent. */
  nested: z.array(z.object({ id, parent_id: z.int().nullish(), value: z.string(), sort: z.int().nullish() })).nullish(),
})
export type Field = z.infer<typeof fieldShape>

export const stageShape = z.object({
  id,
  name: z.string(),
  sort: z.int(),
  /** 1: the incoming requests. */
  type: z.int(),
  color: z.string().nullish(),
  pipeline_id: id,
})
export type Stage = z.infer<typeof stageShape>

export const pipelineShape = z.object({
  id,
  /* amo takes an empty name in a change and answers `null` from then on; one such pipeline must not hide the rest. */
  name: z
    .string()
    .nullish()
    .transform((name) => name ?? ''),
  sort: z.int(),
  is_main: z.boolean(),
  is_archive: z.boolean(),
  is_unsorted_on: z.boolean(),
  _embedded: z.object({ statuses: z.array(stageShape).min(1) }),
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
  language: z.string().nullish(),
  country: z.string().nullish(),
  currency: z.string().nullish(),
  is_unsorted_on: z.boolean().nullish(),
  amojo_id: z.string().nullish(),
  /** The address of amo Drive: it differs by account. */
  drive_url: z.string().nullish(),
  /** How buyers work: `disabled`, `segments`, `periodicity`, `unavailable`. */
  customers_mode: z.string().nullish(),
  /** The paid package «API filtering»: without it the lists of cards obey fewer filters. */
  is_api_filter_enabled: z.boolean().nullish(),
  _embedded: z.object({
    datetime_settings: z.object({
      /** `Europe/Moscow`: midnight of dates is reckoned by it. */
      timezone: z.string(),
    }),
  }),
})
export type Account = z.infer<typeof accountShape>
