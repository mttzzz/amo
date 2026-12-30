import { z } from '#zod'

import type { FilledField } from '../shapes/common.ts'
import { unescaped } from '../text.ts'

/* Everything in a form is a text. What is known to be a number becomes one; what does not read, or is not there, is `null`:
   one odd value does not take the event with it. */

const numeric = (value: unknown): unknown => (typeof value === 'string' && value.trim() !== '' ? Number(value) : value)

export const id = z.preprocess(numeric, z.int().positive())
export const whole = z.preprocess(numeric, z.int().nullable()).catch(null)
export const number = z.preprocess(numeric, z.number().nullable()).catch(null)
/** An id, `null` for the nought amo writes where there is none. */
export const idOrNone = whole.transform((value) => value || null)
/** What amo leaves out when there is nothing. */
export const anything = z.unknown().optional()
export const text = z.string().nullable().catch(null)
/** A text amo sends with `&`, `<`, `>` and `"` as entities: the name of a card, a tag, the text of a task. Names of elements,
 *  notes and what a task was before come as they were written. */
export const escapedText = text.transform((value) => (value === null ? null : unescaped(value)))
export const flag = z
  .preprocess(
    (value) => (value === '1' || value === 1 ? true : value === '0' || value === 0 ? false : value),
    z.boolean().nullable(),
  )
  .catch(null)

const isTree = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** A list of PHP: with gaps in its keys it comes as an object, an empty one not at all. */
export const elementsOf = (value: unknown): unknown[] => {
  if (Array.isArray(value)) return value
  return isTree(value) ? Object.values(value) : []
}

const field = z.object({ id, name: text, code: text, values: anything })
const option = z.object({ value: anything, enum: idOrNone, subtype: text })

/* A value is a text (dates) or an object; the only one of a radio button comes without its list. */
function valuesOf(values: unknown): FilledField['values'] {
  const list = isTree(values) && 'value' in values ? [values] : elementsOf(values)
  return list.map((held) => {
    if (!isTree(held)) return { value: held }
    const { value: given, enum: enum_id, subtype } = option.parse(held)
    const value = typeof given === 'string' ? unescaped(given) : given
    return { value, ...(enum_id !== null && { enum_id }), ...(subtype !== null && { enum_code: subtype }) }
  })
}

/** In the shape of a card's fields, for `fieldValue` and `phonesOf`. A field without an id that reads is left out, and the
 *  event stays: `raw` has it. */
export const fields = anything.transform((given): FilledField[] | null => {
  const read = elementsOf(given).flatMap((one): FilledField[] => {
    const found = field.safeParse(one).data
    if (!found) return []
    return [{ field_id: found.id, field_name: found.name, field_code: found.code, values: valuesOf(found.values) }]
  })
  return read.length > 0 ? read : null
})

const named = z.object({ id, name: z.string().transform(unescaped) })
export const tags = anything.transform((given) => elementsOf(given).flatMap((one) => named.safeParse(one).data ?? []))

/** `["5"]`, or `{ "5": { "ID": "5" } }`. */
export const idsOf = (given: unknown): number[] =>
  elementsOf(given).flatMap((one) => id.safeParse(isTree(one) ? (one.ID ?? one.id) : one).data ?? [])
