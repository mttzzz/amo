import { z } from 'zod'

import { readBody, readList } from '../answers.ts'
import { AmoError, isAmoError } from '../errors.ts'
import type { Transport } from '../transport.ts'
import { cardsById } from './cards.ts'

/* WHAT A CARD HOLDS, read by the official API: before a merge and after it, so that nothing is lost by it, and to put
   back what an undone merge leaves behind. */

export type Mergeable = 'leads' | 'contacts' | 'companies'

/** A card as it was: plain JSON, it may be kept beside the merge. */
export interface CardSnapshot {
  id: number
  name: string | null
  responsible_user_id: number
  price?: number | null | undefined
  status_id?: number | undefined
  pipeline_id?: number | undefined
  loss_reason_id?: number | null | undefined
  /** The values as they are written back. */
  fields: { field_id: number; field_type: string; values: Record<string, unknown>[] }[]
  tags: { id: number; name: string }[]
  contacts: number[]
  companies: number[]
  leads: number[]
  elements: { id: number; catalog_id: number; quantity: number; price_id?: number | undefined }[]
  /** `null`: the key has no right `files`, and they are not looked after. */
  files: string[] | null
}

const WITH: Readonly<Record<Mergeable, string>> = {
  leads: 'contacts,catalog_elements',
  contacts: 'leads,catalog_elements',
  companies: 'contacts,leads,catalog_elements',
}
const linked = z.array(z.looseObject({ id: z.int() })).nullish()
const cardShape = z.looseObject({
  id: z.int().positive(),
  name: z.string().nullable(),
  responsible_user_id: z.int(),
  price: z.number().nullish(),
  status_id: z.int().optional(),
  pipeline_id: z.int().optional(),
  loss_reason_id: z.int().nullish(),
  custom_fields_values: z
    .array(
      z.looseObject({
        field_id: z.int(),
        field_type: z.string(),
        is_computed: z.boolean().optional(),
        values: z.array(z.record(z.string(), z.unknown())),
      }),
    )
    .nullable(),
  _embedded: z.looseObject({
    tags: z.array(z.looseObject({ id: z.int(), name: z.string() })).nullish(),
    contacts: linked,
    companies: linked,
    leads: linked,
    catalog_elements: z
      .array(
        z.looseObject({
          id: z.int(),
          metadata: z.looseObject({ catalog_id: z.int(), quantity: z.number(), price_id: z.int().nullish() }),
        }),
      )
      .nullish(),
  }),
})

const record = z.record(z.string(), z.unknown())

/* What is read and cannot be written: empty keys of a legal entity and of an option, the mark of a file in the bin. */
function writable(value: Record<string, unknown>): Record<string, unknown> {
  const kept = Object.entries(value).filter(([key, inner]) => inner !== null && key !== 'is_deleted')
  return Object.fromEntries(
    kept.map(([key, inner]) => {
      const nested = record.safeParse(inner).data
      return [key, nested ? writable(nested) : inner]
    }),
  )
}

async function filesOf(transport: Transport, what: Mergeable, id: number): Promise<string[] | null> {
  const operation = `GET /api/v4/${what}/{id}/files`
  try {
    const answer = await transport.send(operation, { path: { id }, query: { limit: 250 } })
    const shape = z.object({ file_uuid: z.string() })
    const { elements } = readList('files', operation, answer)
    return elements.map((element) => readBody(shape, operation, { ...answer, body: element }).file_uuid)
  } catch (error) {
    if (isAmoError(error, 'forbidden') && error.scopes) return null
    throw error
  }
}

/** The cards in the order of the ids; one that is not there, or is of another kind, is `not_found`. */
export async function snapshots(
  transport: Transport,
  what: Mergeable,
  ids: readonly number[],
): Promise<CardSnapshot[]> {
  const cards = await cardsById(transport, what, ids, cardShape, { with: WITH[what] })
  const missing = ids.flatMap((id, place) => (cards.has(id) ? [] : [{ path: `ids.${place}`, code: 'not_found' }]))
  if (missing.length > 0) {
    throw new AmoError('not_found', { operation: `GET /api/v4/${what}`, faults: missing })
  }
  const taken: CardSnapshot[] = []
  for (const id of ids) {
    const card = cards.get(id)
    if (!card) continue
    const { _embedded: inside, custom_fields_values } = card
    const idsOf = (list: z.infer<typeof linked>): number[] => [...new Set(list?.map((one) => one.id))]
    taken.push({
      id,
      name: card.name,
      responsible_user_id: card.responsible_user_id,
      price: card.price,
      status_id: card.status_id,
      pipeline_id: card.pipeline_id,
      loss_reason_id: card.loss_reason_id,
      fields: (custom_fields_values ?? [])
        /* A field amo counts itself cannot be written. */
        .filter((field) => !field.is_computed)
        .map(({ field_id, field_type, values }) => ({
          field_id,
          field_type,
          values: values.map(writable),
        })),
      tags: (inside.tags ?? []).map((tag) => ({ id: tag.id, name: tag.name })),
      contacts: idsOf(inside.contacts),
      companies: idsOf(inside.companies),
      leads: idsOf(inside.leads),
      elements: (inside.catalog_elements ?? []).map(({ id: element, metadata }) => ({
        id: element,
        catalog_id: metadata.catalog_id,
        quantity: metadata.quantity,
        price_id: metadata.price_id ?? undefined,
      })),
      // oxlint-disable-next-line no-await-in-loop -- one card after the other
      files: await filesOf(transport, what, id),
    })
  }
  return taken
}
