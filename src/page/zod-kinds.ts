/* The schemas of `zod.ts`, one export a kind, so that a bundler leaves out those a page never makes. */

interface Issue {
  code: string
  path: PropertyKey[]
  keys?: string[]
  /** zod's: `true` after a check of a value of the right kind, the next one is still made; `false`, none is. */
  continue?: boolean
}
/** The issues of one value. `isAborted`: a `pipe` has stopped at it, and no check is made any more. */
type Issues = Issue[] & { isAborted?: boolean }
/** Returns what comes out; a value that does not fit leaves an issue behind. */
type Run = (value: unknown, issues: Issues) => unknown
type Fields = Record<string, Shape>
type Keys = Record<string, true>

interface Traits {
  /** How the value looks inside a `templateLiteral`. */
  source?: string
  /** `min` and `max` measure its length. Of a list zod reads no element once there are too many. */
  size?: 'text' | 'list'
  /** zod's: a key that is not there is left be (`optional`) or filled (`defaulted`), and may stay away from what comes out. */
  optin?: 'optional' | 'defaulted'
  isOptionalOut?: boolean
}

const wrong = (issues: Issues, code: string, more?: Partial<Issue>): void =>
  void issues.push({ code, path: [], ...more })

const isAborted = (issues: Issues): boolean =>
  issues.isAborted === true || issues.some((issue) => issue.continue !== true)

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** What `record` takes: no `Map`, no instance of a class. */
const isPlain = (value: unknown): value is Record<string, unknown> =>
  isRecord(value) &&
  (typeof value.constructor !== 'function' || Object.hasOwn(value.constructor.prototype ?? {}, 'isPrototypeOf'))

/** Runs the shape of a part; its issues get the place of the part in front. */
function runAt(shape: Shape, value: unknown, key: PropertyKey, issues: Issues): unknown {
  const inner: Issues = []
  const result = shape.run(value, inner)
  for (const issue of inner) issues.push({ ...issue, path: [key, ...issue.path] })
  return result
}

class Shape {
  readonly run: Run
  readonly traits: Traits

  constructor(run: Run, traits: Traits = {}) {
    this.run = run
    this.traits = traits
  }

  safeParse(value: unknown) {
    const issues: Issues = []
    const data = this.run(value, issues)
    return issues.length === 0 ? { success: true, data } : { success: false, data: undefined, error: { issues } }
  }

  parse(value: unknown): unknown {
    const { data, error } = this.safeParse(value)
    if (error) throw new TypeError(JSON.stringify(error.issues))
    return data
  }

  /** Goes on with what came out, unless something was wrong. An unknown key alone says nothing against the value. */
  #then(next: Run, isOptionalOut?: boolean): Shape {
    return new Shape(
      (value, issues) => {
        const result = this.run(value, issues)
        if (issues.every(({ code }) => code === 'unrecognized_keys')) return next(result, issues)
        issues.isAborted = true
        return result
      },
      { optin: this.traits.optin, isOptionalOut },
    )
  }

  /** A check of a value of the right kind: every one of them is told, not only the first. */
  #check(isGood: (value: unknown) => boolean, code: string, path: PropertyKey[] = []): Shape {
    return new Shape((value, issues) => {
      const result = this.run(value, issues)
      if (!isAborted(issues) && !isGood(result)) wrong(issues, code, { continue: true, path })
      return result
    }, this.traits)
  }

  /** `min` and `max`: of a length, which zod measures in a value of a wrong kind too, else of the number. */
  #bound(isGood: (size: number) => boolean, code: string): Shape {
    if (!this.traits.size) return this.#check((value) => isGood(Number(value)), code)
    return new Shape((value, issues) => {
      const result = this.run(value, issues)
      /* As zod does: of whatever has a length. */
      const size: unknown = Object(result).length
      const isDead = issues.isAborted === true || issues.some((issue) => issue.continue === false)
      if (typeof size === 'number' && !isDead && !isGood(size)) wrong(issues, code, { continue: true })
      return result
    }, this.traits)
  }

  optional(): Shape {
    const { optin } = this.traits
    return new Shape(
      (value, issues) => (value === undefined && optin !== 'defaulted' ? undefined : this.run(value, issues)),
      { ...this.traits, optin: optin ?? 'optional', isOptionalOut: true },
    )
  }
  nullable(): Shape {
    return new Shape((value, issues) => (value === null ? null : this.run(value, issues)), this.traits)
  }
  nullish(): Shape {
    return this.nullable().optional()
  }
  default(given: unknown): Shape {
    return new Shape((value, issues) => (value === undefined ? given : this.run(value, issues)), {
      ...this.traits,
      optin: 'defaulted',
    })
  }
  catch(given: unknown): Shape {
    return new Shape(
      (value) => {
        const issues: Issues = []
        const result = this.run(value, issues)
        return issues.length > 0 ? given : result
      },
      { ...this.traits, optin: this.traits.optin ?? 'optional' },
    )
  }
  readonly(): this {
    return this
  }
  transform(change: (value: unknown, context: { addIssue: (issue: Issue) => void }) => unknown): Shape {
    return this.#then((value, issues) =>
      change(value, { addIssue: (issue) => void issues.push({ ...issue, path: issue.path ?? [] }) }),
    )
  }
  pipe(next: Shape): Shape {
    return this.#then(next.run, next.traits.isOptionalOut)
  }
  refine(isGood: (value: unknown) => unknown, { path }: { path?: PropertyKey[] } = {}): Shape {
    return this.#check((value) => Boolean(isGood(value)), 'custom', path)
  }

  min(least: number): Shape {
    return this.#bound((size) => size >= least, 'too_small')
  }
  max(most: number): Shape {
    const bound = this.#bound((size) => size <= most, 'too_big')
    if (this.traits.size !== 'list') return bound
    return new Shape((value, issues) => {
      if (!Array.isArray(value) || value.length <= most) return bound.run(value, issues)
      wrong(issues, 'too_big', { continue: false })
      return value
    }, this.traits)
  }
  length(size: number): Shape {
    return this.min(size).max(size)
  }
  /** A fraction is no number of this kind at all, a whole one past 2^53 is a wrong one. */
  int(): Shape {
    return new Shape(
      (value, issues) => {
        const result = this.run(value, issues)
        if (!isAborted(issues) && !Number.isSafeInteger(result)) {
          if (!Number.isInteger(result)) wrong(issues, 'invalid_type', { continue: false })
          else wrong(issues, Number(result) > 0 ? 'too_big' : 'too_small', { continue: true })
        }
        return result
      },
      { ...this.traits, source: String.raw`-?\d+` },
    )
  }
  lt(most: number): Shape {
    return this.#check((value) => Number(value) < most, 'too_big')
  }
  gte(least: number): Shape {
    return this.min(least)
  }
  positive(): Shape {
    return this.#check((value) => Number(value) > 0, 'too_small')
  }
  nonnegative(): Shape {
    return this.min(0)
  }
  format(isGood: (value: unknown) => boolean): Shape {
    return this.#check(isGood, 'invalid_format')
  }
  regex(form: RegExp): Shape {
    return this.format((value) => form.test(String(value)))
  }
}

type Mode = 'strip' | 'loose' | 'strict'

class ObjectShape extends Shape {
  readonly shape: Fields
  readonly mode: Mode

  constructor(shape: Fields, mode: Mode) {
    super((value, issues) => {
      if (!isRecord(value)) return wrong(issues, 'invalid_type')
      const result: Record<string, unknown> = mode === 'loose' ? { ...value } : {}
      /* A `__proto__` from outside is left out: written into another object it would become its prototype. */
      if (mode === 'loose') delete result['__proto__']
      for (const [key, field] of Object.entries(shape)) {
        const { optin, isOptionalOut } = field.traits
        const isThere = key in value
        if (!isThere && isOptionalOut && optin === 'optional') continue
        const inner: Issues = []
        const part = field.run(value[key], inner)
        if (!isThere && isOptionalOut && optin && inner.length > 0) continue
        for (const issue of inner) issues.push({ ...issue, path: [key, ...issue.path] })
        if (!isThere && !optin) {
          if (inner.length === 0) wrong(issues, 'invalid_type', { path: [key] })
        } else if (part !== undefined || isThere || (optin === 'defaulted' && !isOptionalOut)) result[key] = part
      }
      if (mode === 'strict') {
        const keys = Object.keys(value).filter((key) => !Object.hasOwn(shape, key))
        if (keys.length > 0) wrong(issues, 'unrecognized_keys', { keys, continue: true })
      }
      return result
    })
    this.shape = shape
    this.mode = mode
  }

  #with(entries: [string, Shape][]): ObjectShape {
    return new ObjectShape(Object.fromEntries(entries), this.mode)
  }
  extend(more: Fields): ObjectShape {
    return new ObjectShape({ ...this.shape, ...more }, this.mode)
  }
  pick(keys: Keys): ObjectShape {
    return this.#with(Object.entries(this.shape).filter(([key]) => key in keys))
  }
  omit(keys: Keys): ObjectShape {
    return this.#with(Object.entries(this.shape).filter(([key]) => !(key in keys)))
  }
  partial(): ObjectShape {
    return this.#with(Object.entries(this.shape).map(([key, field]) => [key, field.optional()]))
  }
  required(keys: Keys): ObjectShape {
    return this.#with(
      Object.entries(this.shape).map(([key, field]) => [
        key,
        key in keys
          ? new Shape((value, issues) =>
              value === undefined ? wrong(issues, 'invalid_type') : field.run(value, issues),
            )
          : field,
      ]),
    )
  }
}

/* A value of a wrong kind goes on as it came: `min` and `max` still measure it. */
const kind = (isRight: (value: unknown) => boolean, traits?: Traits): Shape =>
  new Shape((value, issues) => {
    if (!isRight(value)) wrong(issues, 'invalid_type')
    return value
  }, traits)

const escaped = (text: string): string => text.replaceAll(/[$()*+.?[\\\]^{|}]/gu, String.raw`\$&`)

const oneOf = (values: readonly unknown[]): Shape =>
  new Shape((value, issues) => (values.includes(value) ? value : wrong(issues, 'invalid_value')), {
    source: `(?:${values.map((value) => escaped(String(value))).join('|')})`,
  })

const string = (): Shape => kind((value) => typeof value === 'string', { size: 'text' })
const number = (): Shape => kind(Number.isFinite, { source: String.raw`-?\d+(?:\.\d+)?` })
const formatted = (form: RegExp) => (): Shape => string().regex(form)

/** `z.coerce`: what cannot be made one stays what it was, and is refused as such. */
const coerced = (make: (value: unknown) => unknown, shape: Shape): Shape =>
  new Shape((value, issues) => {
    let made = value
    try {
      made = make(value)
    } catch {
      /* An object without a text of its own, say. */
    }
    return shape.run(made, issues)
  }, shape.traits)

/** A day that is in the calendar: `Date` makes the 1st of March of the 30th of February. */
function isDay(value: unknown): boolean {
  const text = String(value)
  if (!/^\d{4}-\d\d-\d\d$/u.test(text)) return false
  const moment = new Date(text)
  return !Number.isNaN(moment.getTime()) && moment.toISOString().startsWith(text)
}

/** As zod reads an address: trimmed, and without the breaks of lines a browser would drop. */
const url = ({ protocol }: { protocol?: RegExp } = {}): Shape =>
  new Shape(
    (value, issues) => {
      if (typeof value !== 'string') return wrong(issues, 'invalid_type')
      const address = value.trim()
      try {
        const scheme = new URL(address).protocol.slice(0, -1)
        if (!protocol || (/^https?:\/\//iu.test(address) && protocol.test(scheme)))
          return address.replaceAll(/[\t\n\r]/gu, '')
      } catch {
        /* No address at all. */
      }
      wrong(issues, 'invalid_format', { continue: true })
      return value
    },
    { size: 'text' },
  )

export const NEVER = Symbol('never')
export { string, number, url }
export const int = (): Shape => number().int()
export const boolean = (): Shape => kind((value) => typeof value === 'boolean')
const nothing = (): Shape => kind((value) => value === undefined)
export { nothing as undefined }
export const unknown = (): Shape => new Shape((value) => value)
export const custom = (isRight: (value: unknown) => boolean): Shape =>
  new Shape((value, issues) => {
    if (!isRight(value)) wrong(issues, 'custom', { continue: false })
    return value
  })
export const literal = (value: unknown): Shape => oneOf([value].flat())
const choice = (values: readonly string[]): Shape => oneOf(values)
export { choice as enum }
export const iso = { date: (): Shape => string().format(isDay) }
export const guid = formatted(/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu)
/* The versions of RFC 9562, and its two marks of nothing and of all, written small. */
export const uuid = formatted(
  /^(?:[\dA-Fa-f]{8}-[\dA-Fa-f]{4}-[1-8][\dA-Fa-f]{3}-[89ABab][\dA-Fa-f]{3}-[\dA-Fa-f]{12}|(?<mark>[0f])\k<mark>{7}(?:-\k<mark>{4}){3}-\k<mark>{12})$/u,
)

export function templateLiteral(parts: readonly (string | Shape)[]): Shape {
  const form = new RegExp(
    `^${parts.map((part) => (typeof part === 'string' ? escaped(part) : part.traits.source)).join('')}$`,
    'u',
  )
  return new Shape((value, issues) => {
    if (typeof value !== 'string') return wrong(issues, 'invalid_type')
    return form.test(value) ? value : wrong(issues, 'invalid_format')
  })
}

export const object = (shape: Fields): ObjectShape => new ObjectShape(shape, 'strip')
export const looseObject = (shape: Fields): ObjectShape => new ObjectShape(shape, 'loose')
export const strictObject = (shape: Fields): ObjectShape => new ObjectShape(shape, 'strict')

export const array = (shape: Shape): Shape =>
  new Shape(
    (value, issues) => {
      if (Array.isArray(value)) return Array.from(value, (element, place) => runAt(shape, element, place, issues))
      wrong(issues, 'invalid_type')
      return value
    },
    { size: 'list' },
  )

export const tuple = (shapes: readonly Shape[]): Shape =>
  new Shape((value, issues) => {
    if (!Array.isArray(value)) return wrong(issues, 'invalid_type')
    if (value.length < shapes.length) return wrong(issues, 'too_small')
    if (value.length > shapes.length) wrong(issues, 'too_big')
    return shapes.map((shape, place) => runAt(shape, value[place], place, issues))
  })

export const record = (names: Shape, shape: Shape): Shape =>
  new Shape((value, issues) => {
    if (!isPlain(value)) return wrong(issues, 'invalid_type')
    const result: Record<string, unknown> = {}
    for (const key of Object.keys(value)) {
      if (key === '__proto__') continue
      if (names.safeParse(key).success) result[key] = runAt(shape, value[key], key, issues)
      else wrong(issues, 'invalid_key', { path: [key] })
    }
    return result
  })

/** The first that fits. Of the rest the one that was meant, when it is the only one of the right kind; else none. */
export const union = (shapes: readonly Shape[]): Shape =>
  new Shape((value, issues) => {
    const meant: [unknown, Issues][] = []
    for (const shape of shapes) {
      const inner: Issues = []
      const result = shape.run(value, inner)
      if (inner.length === 0) return result
      if (!isAborted(inner)) meant.push([result, inner])
    }
    const [only, ...others] = meant
    if (!only || others.length > 0) return wrong(issues, 'invalid_union')
    issues.push(...only[1])
    return only[0]
  })

/** One of several kinds of objects, told apart by one key. */
export const discriminatedUnion = (key: string, kinds: readonly ObjectShape[]): Shape =>
  new Shape((value, issues) => {
    if (!isRecord(value)) return wrong(issues, 'invalid_type')
    const meant = kinds.find((one) => one.shape[key]?.safeParse(value[key]).success)
    return meant ? meant.run(value, issues) : wrong(issues, 'invalid_union', { path: [key] })
  })

export const preprocess = (change: (value: unknown) => unknown, shape: Shape): Shape =>
  new Shape((value, issues) => shape.run(change(value), issues), {
    optin: 'optional',
    isOptionalOut: shape.traits.isOptionalOut,
  })

export const coerce = {
  string: (): Shape => coerced(String, string()),
  number: (): Shape => coerced(Number, number()),
}
