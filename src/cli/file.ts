/* THE FILE `amo fields` WRITES: what it holds and how. It has no imports, so a project takes it as it is, and every name is
   a key: a misspelt one is an error of types. */

import type { Field, Named, Setup } from './setup.ts'

export interface WrittenField {
  id: number
  type: string
  code?: string
  /** What `fields` takes for an option: by its id, which a rename does not change. */
  options?: Record<string, { enum_id: number }>
}

export interface Written {
  FIELDS: {
    leads: Record<string, WrittenField>
    contacts: Record<string, WrittenField>
    companies: Record<string, WrittenField>
    customers?: Record<string, WrittenField>
  }
  CATALOGS: Record<string, { id: number; fields: Record<string, WrittenField> }>
  PIPELINES: Record<string, { id: number; stages: Record<string, number> }>
}

/** A string literal in single quotes: the escapes of JSON with the two quote marks the other way round. */
function quoted(text: string): string {
  const body = JSON.stringify(text).slice(1, -1)
  return `'${body.replaceAll(/\\\\|\\"|'/gu, (found) => (found === '\\"' ? '"' : found === "'" ? "\\'" : found))}'`
}

/* Written plainly, this one name sets the prototype of the object and is no key of it. */
const keyOf = (name: string): string => (name === '__proto__' ? "['__proto__']" : quoted(name))

/** Names are what people typed, and amo lets two be alike: those get their ids behind them, all of them, so that the plain
 *  name is an error of types rather than one of the two. */
function keyed<T extends Named>(items: readonly T[]): [string, T][] {
  const count = new Map<string, number>()
  for (const { name } of items) count.set(name, (count.get(name) ?? 0) + 1)
  const taken = new Set([...count].filter(([, times]) => times === 1).map(([name]) => name))
  return items.map((item) => {
    let key = item.name
    if (count.get(key)! > 1) {
      /* Somebody may have typed a name with that very id behind it. */
      do key = `${key} #${item.id}`
      while (taken.has(key))
      taken.add(key)
    }
    return [key, item]
  })
}

/** Is this the key of an item of this name: the name, or the name with its id behind it. Then it is not renamed. */
export function isKeyOf(key: string, { id, name }: Named): boolean {
  const mark = ` #${id}`
  let plain = key
  while (plain.length > name.length && plain.endsWith(mark)) plain = plain.slice(0, -mark.length)
  return plain === name
}

/** An object, an entry a line. */
const block = (entries: readonly string[]): string =>
  entries.length === 0 ? '{}' : `{\n${entries.map((entry) => `  ${entry.replaceAll('\n', '\n  ')},\n`).join('')}}`

const byName = <T extends Named>(items: readonly T[], value: (item: T) => string): string =>
  block(keyed(items).map(([key, item]) => `${keyOf(key)}: ${value(item)}`))

function fieldOf({ id, type, code, options }: Field): string {
  const parts = [`id: ${id}`, `type: ${quoted(type)}`, ...(code === undefined ? [] : [`code: ${quoted(code)}`])]
  if (options.length === 0) return `{ ${parts.join(', ')} }`
  return block([...parts, `options: ${byName(options, (option) => `{ enum_id: ${option.id} }`)}`])
}

/* A project's formatter would unquote and rewrap: the file must stay as written, or every run would change it back. */
const declared = (name: keyof Written, value: string): string =>
  `// prettier-ignore\nexport const ${name} = ${value} as const\n`

export function render({ leads, contacts, companies, customers, catalogs, pipelines }: Setup): string {
  const kinds = Object.entries({ leads, contacts, companies, customers }).flatMap(([kind, fields]) =>
    fields ? [`${kind}: ${byName(fields, fieldOf)}`] : [],
  )
  return [
    '// Written by `amo fields` from one account of amo. Do not edit: run it again.\n',
    declared('FIELDS', block(kinds)),
    declared(
      'CATALOGS',
      byName(catalogs, ({ id, fields }) => block([`id: ${id}`, `fields: ${byName(fields, fieldOf)}`])),
    ),
    declared(
      'PIPELINES',
      byName(pipelines, ({ id, stages }) =>
        block([`id: ${id}`, `stages: ${byName(stages, (stage) => String(stage.id))}`]),
      ),
    ),
  ].join('\n')
}
