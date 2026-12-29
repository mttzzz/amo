// What a request has changed, one word for each thing: for an emulator that plays what amo's page hears by its socket.

import type { World } from './types.ts'

const WATCHED = ['leads', 'contacts', 'companies', 'customers', 'tasks', 'notes'] as const
type Watched = (typeof WATCHED)[number]

export interface Change {
  entity: Watched
  id: number
  /** `delete` is also the way into the bin, `restore` the way out of it. */
  action: 'add' | 'update' | 'delete' | 'restore'
  /** 0 of what is written through the API, by whomever. */
  by: number
  at: number
  /** The keys that have another value now: `status_id`, `tags`, `custom_fields_values:501`. */
  fields: string[]
  /** The card of a task or a note. */
  parent?: { entity: string; id: number }
}

interface Look {
  by: number
  isDeleted: boolean
  parent?: Change['parent']
  /** By key, the value as text. */
  values: Map<string, string>
}
export type Looks = Map<Watched, Map<number, Look>>

interface Thing {
  id: number
  updated_by?: number | null
  is_deleted?: boolean
  entity_id?: number | null
  entity_type?: string | null
  custom_fields_values?: readonly { field_id: number; values: unknown }[] | null
  _embedded?: { tags?: unknown }
}

/** They change with every write and say nothing of what was written. */
const ALWAYS = new Set(['updated_at', 'updated_by', 'is_deleted', 'custom_fields_values', '_embedded'])

function lookAt(thing: Thing): Look {
  const { updated_by, is_deleted = false, entity_id, entity_type, custom_fields_values, _embedded } = thing
  const values = new Map<string, string>()
  for (const [key, value] of Object.entries(thing)) if (!ALWAYS.has(key)) values.set(key, JSON.stringify(value))
  for (const { field_id, values: held } of custom_fields_values ?? [])
    values.set(`custom_fields_values:${field_id}`, JSON.stringify(held))
  if (_embedded?.tags) values.set('tags', JSON.stringify(_embedded.tags))
  const look: Look = { by: updated_by ?? 0, isDeleted: is_deleted, values }
  if (entity_id && entity_type) look.parent = { entity: entity_type, id: entity_id }
  return look
}

export const looksOf = (world: World): Looks =>
  new Map(
    WATCHED.map((entity) => {
      const things: Iterable<Thing> = world[entity].values()
      return [entity, new Map(Array.from(things, (thing) => [thing.id, lookAt(thing)]))]
    }),
  )

function actionOf(before: Look | undefined, after: Look | undefined): Change['action'] | undefined {
  const isThere = after !== undefined && !after.isDeleted
  /* Nothing comes into being in the bin. */
  if (before === undefined) return 'add'
  if (before.isDeleted) return isThere ? 'restore' : undefined
  return isThere ? 'update' : 'delete'
}

export function changesBetween(before: Looks, after: Looks, at: number): Change[] {
  const changes: Change[] = []
  for (const entity of WATCHED) {
    const old = before.get(entity)
    const present = after.get(entity)
    for (const id of new Set([...(old?.keys() ?? []), ...(present?.keys() ?? [])])) {
      const [was, is] = [old?.get(id), present?.get(id)]
      const action = actionOf(was, is)
      const keys = new Set([...(was?.values.keys() ?? []), ...(is?.values.keys() ?? [])])
      const fields = [...keys].filter((key) => was?.values.get(key) !== is?.values.get(key))
      if (!action || (action === 'update' && fields.length === 0)) continue
      const { by, parent } = is ?? was ?? { by: 0 }
      changes.push({ entity, id, action, by, at, fields: action === 'delete' ? [] : fields, ...(parent && { parent }) })
    }
  }
  return changes
}
