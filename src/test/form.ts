// A form as PHP reads it: `ID[]=1&ID[]=2`, `request[catalogs][delete]=5`.

import { isObject } from './reply.ts'

type Tree = Record<string, unknown>

/** An array of PHP whose keys are 0, 1, 2… is a list. */
function lists(node: Tree): unknown {
  const entries = Object.entries(node).map(([key, value]) => [key, isObject(value) ? lists(value) : value] as const)
  return entries.length > 0 && entries.every(([key], place) => key === String(place))
    ? entries.map(([, value]) => value)
    : Object.fromEntries(entries)
}

export function parseForm(text: string): unknown {
  const root: Tree = {}
  for (const [key, value] of new URLSearchParams(text)) {
    const found = /^(?<name>[^[]*)(?<rest>(?:\[[^\]]*\])*)$/.exec(key)?.groups
    const parts = found?.rest?.matchAll(/\[(?<part>[^\]]*)\]/g) ?? []
    const path = found ? [found.name!, ...Array.from(parts, (part) => part.groups!.part!)] : [key]
    let node = root
    for (const [depth, part] of path.entries()) {
      const at = part === '' ? String(Object.keys(node).length) : part
      if (depth === path.length - 1) node[at] = value
      else {
        if (!isObject(node[at])) node[at] = {}
        node = node[at] as Tree
      }
    }
  }
  return lists(root)
}
