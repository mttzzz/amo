/* WHAT HAS CHANGED SINCE THE FILE WAS WRITTEN, by ids. It breaks what uses the file when an id, a type or a code the file
   holds is there no more; whatever is new or renamed leaves every written id working. A move changes nothing here. */

import { isKeyOf, type Written, type WrittenField } from './file.ts'
import type { Field, Named, Setup } from './setup.ts'

export interface Differences {
  broken: string[]
  told: string[]
}

/* One line for a name, whatever was typed into it. */
const shown = (name: string): string => JSON.stringify(name)

/** Entries of the file beside what amo has under the same ids, each with the words to speak of it by. */
function match<W, N extends Named>(
  found: Differences,
  kind: string,
  written: Readonly<Record<string, W>>,
  idOf: (entry: W) => number,
  now: readonly N[],
): [string, W, N][] {
  const left = new Map(now.map((item) => [item.id, item]))
  const pairs: [string, W, N][] = []
  for (const [key, entry] of Object.entries(written)) {
    const id = idOf(entry)
    const item = left.get(id)
    if (!item) {
      found.broken.push(`${kind} ${shown(key)} (${id}) is gone`)
      continue
    }
    left.delete(id)
    if (!isKeyOf(key, item)) found.told.push(`${kind} ${shown(key)} (${id}) is renamed ${shown(item.name)}`)
    pairs.push([`${kind} ${shown(item.name)} (${id})`, entry, item])
  }
  for (const { id, name } of left.values()) found.told.push(`${kind} ${shown(name)} (${id}) is new`)
  return pairs
}

function compareFields(
  found: Differences,
  where: string,
  written: Readonly<Record<string, WrittenField>>,
  now: readonly Field[],
): void {
  for (const [what, before, field] of match(found, `${where}: field`, written, ({ id }) => id, now)) {
    if (before.type !== field.type) found.broken.push(`${what} is of the type ${field.type} now, it was ${before.type}`)
    /* `fields` takes a code for a field: one that code may be written by must stay. */
    if (before.code !== field.code) {
      if (before.code === undefined) found.told.push(`${what} has got the code ${field.code}`)
      else found.broken.push(`${what} has no code ${before.code} any more`)
    }
    match(found, `${what}: option`, before.options ?? {}, ({ enum_id }) => enum_id, field.options)
  }
}

export function compare({ FIELDS, CATALOGS, PIPELINES }: Written, setup: Setup): Differences {
  const found: Differences = { broken: [], told: [] }
  compareFields(found, 'deals', FIELDS.leads, setup.leads)
  compareFields(found, 'contacts', FIELDS.contacts, setup.contacts)
  compareFields(found, 'companies', FIELDS.companies, setup.companies)
  if ((FIELDS.customers === undefined) !== (setup.customers === undefined))
    found.told.push(`buyers are ${setup.customers ? 'on' : 'off'} now`)
  compareFields(found, 'buyers', FIELDS.customers ?? {}, setup.customers ?? [])
  for (const [what, before, list] of match(found, 'list', CATALOGS, ({ id }) => id, setup.catalogs))
    compareFields(found, what, before.fields, list.fields)
  for (const [what, before, pipeline] of match(found, 'pipeline', PIPELINES, ({ id }) => id, setup.pipelines))
    match(found, `${what}: stage`, before.stages, (id) => id, pipeline.stages)
  return found
}
