/* A FORM AS PHP READS IT: `ID[]=1&ID[]=2`, `leads[status][0][id]=5`. amo writes its webhooks so. The keys come from
   outside: `__proto__` among them is a name like any other. */

import { AmoError } from './errors.ts'
import { storable } from './text.ts'

type Tree = Record<string, unknown>

/* A hook of amo is a dozen kilobytes, and a deal with every field filled a few hundred: far inside both. A body beyond them
   is not read at all, or one written to cost much would take seconds and a gigabyte. */
const DEEPEST = 16
const MOST = 20_000

const beyond = (code: 'too_deep' | 'too_many', max: number): AmoError =>
  new AmoError('invalid', { faults: [{ path: '', code, max }] })

const isTree = (value: unknown): value is Tree => typeof value === 'object' && value !== null && !Array.isArray(value)
const newTree = (): Tree => Object.create(null)

/** The tree as its readers take it: an array of PHP whose keys are 0, 1, 2… is a list, and every text is one a database
 *  keeps. What a framework has made of a body is held to the same limits as a raw one. */
function settled(root: Tree): unknown {
  let leaves = 0
  const walk = (value: unknown, depth: number): unknown => {
    if (depth > DEEPEST) throw beyond('too_deep', DEEPEST)
    if (typeof value === 'object' && value !== null) {
      const entries = Object.entries(value).map(([key, inside]) => [storable(key), walk(inside, depth + 1)] as const)
      if (entries.length > 0)
        return Array.isArray(value) || entries.every(([key], place) => key === String(place))
          ? entries.map(([, inside]) => inside)
          : Object.fromEntries(entries)
    }
    if (++leaves > MOST) throw beyond('too_many', MOST)
    return typeof value === 'string' ? storable(value) : value
  }
  return walk(root, 0)
}

function pathOf(key: string): string[] {
  const at = key.indexOf('[')
  if (at <= 0 || !key.endsWith(']')) return [key]
  /* No more parts than it takes to see that it is too deep: a key of a million would cost a million nodes. */
  return [key.slice(0, at), ...key.slice(at + 1, -1).split('][', DEEPEST)]
}

/** Throws `invalid` for a form of more than 20 000 pairs (`too_many`) or nested deeper than 16 (`too_deep`). */
export function parseForm(form: string | Iterable<readonly [string, unknown]>): unknown {
  if (typeof form === 'string') {
    /* Told before anything is made of it. */
    let separators = 0
    for (let at = form.indexOf('&'); at >= 0; at = form.indexOf('&', at + 1))
      if (++separators === MOST) throw beyond('too_many', MOST)
  }
  const root = newTree()
  /* Where `[]` puts the next: after the highest index there is, as in PHP. */
  const next = new Map<Tree, number>()
  let pairs = 0
  for (const [key, value] of typeof form === 'string' ? new URLSearchParams(form) : form) {
    if (++pairs > MOST) throw beyond('too_many', MOST)
    const path = pathOf(key)
    let node = root
    for (const [depth, part] of path.entries()) {
      const free = next.get(node) ?? 0
      const at = part === '' ? String(free) : part
      if (/^(?:0|[1-9]\d*)$/u.test(at) && Number(at) >= free) next.set(node, Number(at) + 1)
      if (depth === path.length - 1) node[at] = value
      else {
        const inside = node[at]
        const child = isTree(inside) ? inside : newTree()
        node[at] = child
        node = child
      }
    }
  }
  return settled(root)
}
