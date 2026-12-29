// What a widget does with the library, as a project of its own writes it: compiled against `types/` alone, with each of
// its settings (test/types.test.ts). It has no types of Node.

import { type Contact, isAmoError, type Lead, type Task } from '@mttzzz/amo'
import { createPage, leads, phonesOf } from '@mttzzz/amo/page'

export async function sumOf(query: string): Promise<number> {
  let sum = 0
  for await (const { items } of leads(createPage()).pages({ query })) {
    for (const lead of items) sum += lead.price ?? 0
  }
  return sum
}

export const describe = (lead: Lead, contact: Contact): string[] => [
  `${lead.id} ${lead.name ?? ''} ${lead.status_id}`,
  ...(lead.custom_fields_values ?? []).map((field) => `${field.field_id}: ${String(field.values[0]?.value)}`),
  ...phonesOf(contact),
]

export const isBusy = (error: unknown): boolean => isAmoError(error, 'limited', 'unavailable')

/* A misspelt key of an answer does not compile: the declarations name only what is known. */
export const misspelt = (lead: Lead, task: Task): unknown[] => [
  // @ts-expect-error -- `price`
  lead.prise,
  // @ts-expect-error -- `complete_till`
  task.complet_till,
  // @ts-expect-error -- `contacts`
  lead._embedded.contact,
]

/* What the declarations do not name yet is read so (docs/client.md). */
export const unnamed = (lead: Lead): unknown => {
  const raw: Record<string, unknown> = lead
  return raw['new_key']
}
