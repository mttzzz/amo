import type { Amo } from '../../src/index.ts'
import type { Private } from '../../src/private/index.ts'

/* What the parts of the `private` section stand on. */

/** What ids are called in an answer. */
export interface Labels {
  put: (label: string, id: number) => number
  of: (id: number | null | undefined) => string
  all: (ids: readonly number[]) => string[]
}

export const labelsOf = (): Labels => {
  const names = new Map<number, string>()
  const of = (id: number | null | undefined): string => (id ? (names.get(id) ?? '<another>') : '<none>')
  return {
    put(label, id) {
      names.set(id, label)
      return id
    },
    of,
    all: (ids) => ids.map(of).toSorted(),
  }
}

export interface Stand {
  amo: Amo
  own: Private
  label: Labels
  pipeline: number
  first: number
  second: number
  me: number
  other: number
}

export const NOBODY = 999_999_999
