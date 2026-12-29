import { z } from '#zod'

import { elementLinks, filledFieldShape, id, links, seconds, selfLinks } from './common.ts'
import { extra, softObject } from './soft.ts'

const common = {
  id,
  name: z.string().nullable(),
  /** 0 while the thing lies among the incoming requests. */
  responsible_user_id: z.int(),
  /** The department of the responsible person: 0 the first one, -1 while the thing lies among the incoming requests. */
  group_id: extra(z.int()),
  account_id: extra(z.int()),
  is_deleted: extra(z.boolean()),
  _links: selfLinks,
  /** 0: a robot, or whoever writes with a key. */
  created_by: z.int().nullish(),
  updated_by: z.int().nullish(),
  created_at: seconds,
  updated_at: seconds,
  /** The soonest task that is not done. */
  closest_task_at: seconds.nullish(),
  /** `null` when nothing is filled in. A field without a value is absent. */
  custom_fields_values: z.array(filledFieldShape).nullable(),
}
/* Only the tags of deals have colours. */
const tags = z.array(softObject({ id, name: z.string(), color: extra(z.string().nullable()) })).optional()

export const leadShape = softObject({
  ...common,
  price: z.number().nullish(),
  price_with_minor_units: extra(z.number().nullable()),
  /** The scoring of the deal; `null` without one. */
  score: extra(z.number().nullable()),
  /** Seconds of work spent on the deal, as amo reckons them. */
  labor_cost: extra(z.number().nullable()),
  /** The price is reckoned from the elements of lists. */
  is_price_computed: extra(z.boolean().nullable()),
  pipeline_id: id,
  status_id: id,
  closed_at: seconds.nullish(),
  /** Of a lost deal: `amo.lossReasons` names it. */
  loss_reason_id: z.int().nullish(),
  /** With `with: ['source_id']`; `null`: none. */
  source_id: z.int().nullish(),
  is_price_modified_by_robot: z.boolean().optional(),
  _embedded: softObject({
    tags,
    companies: links,
    contacts: z.array(softObject({ id, is_main: z.boolean().optional() })).optional(),
    catalog_elements: elementLinks,
    /** With `with: ['loss_reason']`; empty when the deal has none. */
    loss_reason: z.array(softObject({ id, name: extra(z.string()) })).optional(),
    /** With `with: ['source']`; absent when the deal has none. */
    source: softObject({ id, name: z.string() }).nullish(),
  }),
})

export const contactShape = softObject({
  ...common,
  first_name: z.string().nullish(),
  last_name: z.string().nullish(),
  /** The contact lies among the incoming requests with its deal. */
  is_unsorted: extra(z.boolean()),
  _embedded: softObject({ tags, companies: links, leads: links, catalog_elements: elementLinks, customers: links }),
})

export const companyShape = softObject({
  ...common,
  _embedded: softObject({ tags, contacts: links, leads: links, catalog_elements: elementLinks, customers: links }),
})

export type Lead = z.infer<typeof leadShape>
export type Contact = z.infer<typeof contactShape>
export type Company = z.infer<typeof companyShape>
