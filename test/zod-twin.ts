/* BOTH ZODS AT ONCE, for `page.test.ts`: the library is bundled with this module in the place of `#zod`, so that every schema
   it makes is made twice, by zod and by the substitute of a web page, and the two can be asked the same. */

import { z as real } from 'zod'

import { z as light } from '../src/page/zod.ts'

export interface Pair {
  real: { safeParse: (value: unknown) => Parsed; def: { type: string } }
  light: { safeParse: (value: unknown) => Parsed }
}
export interface Parsed {
  success: boolean
  data?: unknown
  error?: { issues: { path: PropertyKey[]; code: string; keys?: string[] }[] }
}

/** zod, the substitute, or a namespace or schema of one of them. */
type Members = Record<string, unknown>
interface Held {
  real: Members
  light: Members
}

export const pairs: Pair[] = []
const PAIR = Symbol('pair')

/** An argument of a schema as one of the two takes it. */
function side(value: unknown, which: keyof Held): unknown {
  const held = (value as { [PAIR]?: Held } | null | undefined)?.[PAIR]
  if (held) return held[which]
  if (Array.isArray(value)) return value.map((one) => side(one, which))
  if (value === null || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return value
  return Object.fromEntries(Object.entries(value).map(([key, one]) => [key, side(one, which)]))
}

const call = (of: Members, name: string, args: unknown[]): Members =>
  (of[name] as (...given: unknown[]) => Members).apply(of, args)

function make(of: Members, other: Members, name: string, args: unknown[]): unknown {
  if (typeof other[name] !== 'function') throw new Error(`the substitute of a page has no ${name}`)
  return pair(
    call(
      of,
      name,
      args.map((one) => side(one, 'real')),
    ),
    call(
      other,
      name,
      args.map((one) => side(one, 'light')),
    ),
  )
}

/** zod's schema to whoever uses it, with its twin beside it. */
function pair(one: Members, other: Members): unknown {
  const held = { real: one, light: other }
  pairs.push(held as unknown as Pair)
  return new Proxy(one, {
    get(target, key) {
      if (key === PAIR) return held
      if (key === 'shape') {
        const [shape, twin] = [target['shape'] as Record<string, Members>, other['shape'] as Record<string, Members>]
        return Object.fromEntries(Object.keys(shape).map((at) => [at, pair(shape[at]!, twin[at]!)]))
      }
      const got = target[key as string]
      if (typeof got !== 'function' || typeof key === 'symbol' || key.startsWith('_')) return got
      if (key === 'safeParse' || key === 'parse') return got.bind(target)
      return (...args: unknown[]) => make(target, other, key, args)
    },
  })
}

const namespace = (of: Members, other: Members): unknown =>
  new Proxy(
    {},
    {
      get:
        (_, name: string) =>
        (...args: unknown[]) =>
          make(of, other, name, args),
    },
  )

export const z = new Proxy(
  {},
  {
    get(_, name: string) {
      if (name === 'NEVER') return real.NEVER
      const zod = real as unknown as Record<string, Members>
      const twin = light as unknown as Record<string, Members>
      if (name === 'coerce' || name === 'iso') return namespace(zod[name]!, twin[name]!)
      return (...args: unknown[]) => make(zod, twin, name, args)
    },
  },
)
