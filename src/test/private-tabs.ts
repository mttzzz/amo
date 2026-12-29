// The tabs of a card: those of the cards tied to it, of lists, of widgets. A widget's takes a new name only when it is put
// on the card anew; a refusal is a number inside a 200.

import { answer } from './private-reply.ts'
import { isObject, type Ctx, type Reply } from './reply.ts'
import type { World } from './types.ts'

interface Tab {
  id: number | string
  sort: number
  name: string
  original_name: string
  type: string
  custom_name?: string
  catalog_type?: string
}

const tab = (id: number | string, name: string, type: string): Tab => ({ id, sort: 0, name, original_name: name, type })

/* Customers are a kind of card of its own number. */
const CARD_TABS: Record<number, Tab[]> = {
  1: [tab(2, 'Сделки', 'leads'), tab(3, 'Компания', 'companies')],
  2: [tab(1, 'Контакты', 'contacts'), tab(3, 'Компания', 'companies')],
  3: [tab(1, 'Контакты', 'contacts'), tab(2, 'Сделки', 'leads')],
  12: [tab(1, 'Контакты', 'contacts'), tab(3, 'Компания', 'companies')],
}

interface Kept {
  /** By `<type>:<id>`: the names given. */
  names: Map<string, { name: string; sort: number }>
  off: Set<string>
  /** Widgets and lists put on a card, `<type>:<id>`. */
  added: Set<string>
}

const kept = new WeakMap<World, Kept>()

function setOf(world: World): Kept {
  const known = kept.get(world) ?? { names: new Map(), off: new Set<string>(), added: new Set<string>() }
  kept.set(world, known)
  return known
}

/* Every tab a card of this kind can have. */
function every(world: World, type: number): Tab[] {
  const catalogs = [...world.catalogs.values()].map((catalog) => ({
    ...tab(catalog.id, catalog.name, 'catalog_elements'),
    catalog_type: catalog.type,
  }))
  const { added } = setOf(world)
  const widgets = [...world.widgets.keys()].flatMap((code) =>
    added.has(`${type}:${code}`) ? [tab(code, code, 'widgets')] : [],
  )
  return [...(CARD_TABS[type] ?? []), ...catalogs, ...widgets, tab('statistic', 'Статистика', 'statistic')]
}

/* A list is on a card from the start only when it is said to show there; any may be put on it. */
function shown(world: World, type: number): Tab[] {
  const { names, off, added } = setOf(world)
  const isOn = (one: Tab) =>
    one.type !== 'catalog_elements' ||
    added.has(`${type}:${one.id}`) ||
    world.catalogs.get(Number(one.id))?.can_show_in_cards === true
  return every(world, type)
    .filter((one) => !off.has(`${type}:${one.id}`) && isOn(one))
    .map((one, place) => {
      const given = names.get(`${type}:${one.id}`)
      return given ? { ...one, ...given, custom_name: 'true' } : { ...one, sort: place }
    })
    .toSorted((a, b) => a.sort - b.sort)
}

export function listTabs({ world, query, now }: Ctx): Reply {
  const type = Number(query.get('element_type'))
  return answer({ response: { linked_types: { [type]: shown(world, type) }, server_time: now } })
}

const refusal = (code: number, number: number) => ({ code, message: `Error ${number}.` })

export function setTabs({ world, body, now }: Ctx): Reply {
  const request = isObject(body) && isObject(body.request) ? body.request.linked_types : undefined
  if (!isObject(request)) return answer({ response: { error: 'Empty request' } }, 400)
  const set = setOf(world)
  const done: Record<string, object> = {}
  for (const [action, byType] of Object.entries(request)) {
    const tabs: Record<number, Tab[]> = {}
    const errors: Record<number, object> = {}
    for (const [key, given] of Object.entries(isObject(byType) ? byType : {})) {
      const type = Number(key)
      for (const entry of Array.isArray(given) ? given : Object.values(isObject(given) ? given : {})) {
        const id = String(isObject(entry) ? entry.id : entry)
        const place = `${type}:${id}`
        const isThere = shown(world, type).some((one) => String(one.id) === id)
        if (action === 'delete') {
          if (!isThere) errors[type] = refusal(400, 284)
          else set.off.add(place)
          continue
        }
        const isWidget = world.widgets.has(id)
        if (!isWidget && !every(world, type).some((one) => String(one.id) === id)) errors[type] = refusal(404, 282)
        else {
          const fields = isObject(entry) ? entry : {}
          /* A tab that stays on the card keeps its name. */
          if (isThere && !isWidget) set.names.set(place, { name: String(fields.name), sort: Number(fields.sort ?? 1) })
          if (!isThere) {
            set.off.delete(place)
            set.added.add(place)
            set.names.set(place, { name: String(fields.name), sort: Number(fields.sort ?? 1) })
          }
          tabs[type] = shown(world, type)
        }
      }
    }
    done[action] = {
      linked_types: Object.keys(tabs).length > 0 ? tabs : [],
      errors: Object.keys(errors).length > 0 ? errors : [],
    }
  }
  return answer({ response: { linked_types: done }, server_time: now })
}
