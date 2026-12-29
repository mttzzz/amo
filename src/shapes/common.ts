import { z } from '#zod'

import { extra, softObject } from './soft.ts'

/* WHAT IS READ OF AMO'S ANSWERS. Only what somebody relies on is required; unknown keys pass through as they are, and
   the types name only the known ones (`softObject`). */

export type EntityType = 'leads' | 'contacts' | 'companies'

/** What may carry custom fields: the three cards, buyers, their segments, a list by its id. */
export type FieldsOf = EntityType | 'customers' | 'segments' | { readonly catalog: number }

export const id = z.int().positive()
export const seconds = z.int()
/* A list that was not asked for is absent, never empty: see `embeds` in entities.ts. */
export const links = z.array(softObject({ id })).optional()

/** The address of the thing in amo's API. */
export const selfLinks = extra(softObject({ self: softObject({ href: z.string() }).optional() }))

/** The elements of lists tied to a card or a buyer. */
export const elementLinks = z
  .array(
    softObject({
      id,
      metadata: extra(
        softObject({
          /** How many; a fraction is kept. */
          quantity: z.number().optional(),
          catalog_id: z.int().optional(),
          /** The price field of the list chosen for this tie. */
          price_id: z.int().nullish(),
        }).nullable(),
      ),
      account_id: extra(z.int()),
    }),
  )
  .optional()

const fieldValue = softObject({
  /** A number comes as a string (`"12.5"`), a date as seconds. A chain of lists has none: `catalog_id` and
   *  `catalog_element_id` stand in its place. */
  value: z.unknown().optional(),
  enum_id: z.int().nullish(),
  enum_code: z.string().nullish(),
  catalog_id: extra(z.int().nullable()),
  catalog_element_id: extra(z.int().nullable()),
})

export const filledFieldShape = softObject({
  field_id: id,
  field_name: z.string().nullish(),
  field_code: z.string().nullish(),
  field_type: z.string().nullish(),
  values: z.array(fieldValue),
  /** The key's person sees no more of the value than a mask. */
  is_masked: extra(z.boolean()),
  is_computed: extra(z.boolean()),
})
export type FilledField = z.infer<typeof filledFieldShape>

/** amo is PHP: a list with gaps in its keys comes as an object. */
export const listOf = <T extends z.ZodType>(element: T) =>
  z.preprocess(
    (value) => (typeof value === 'object' && value !== null && !Array.isArray(value) ? Object.values(value) : value),
    z.array(element),
  )
