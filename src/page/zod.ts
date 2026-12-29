import type { z as zod } from 'zod'

/* ZOD FOR A WEB PAGE. The checks of this library weigh 24 KB there with zod itself, and a widget may cost ten in all. This is the
   part of zod the library uses, with the same answers and the same codes of faults; the whole suite of tests runs over it too
   (`bun run test:page`). A bundler takes it by the condition `browser` of `#zod` in package.json; the types stay zod's own. */

interface Issue {
  code: string
  path: PropertyKey[]
  message: string
  keys?: string[]
}
/** Returns what comes out; a value that does not fit leaves an issue behind. */
type Run = (value: unknown, issues: Issue[]) => unknown
type Fields = Record<string, Shape>
type Keys = Record<string, true>

const wrong = (issues: Issue[], code: string, more?: Partial<Issue>): void =>
  void issues.push({ code, path: [], message: code, ...more })

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Runs the shape of a part; its issues get the place of the part in front. */
function runAt(shape: Shape, value: unknown, key: PropertyKey, issues: Issue[]): unknown {
  const inner: Issue[] = []
  const result = shape.run(value, inner)
  for (const issue of inner) issues.push({ ...issue, path: [key, ...issue.path] })
  return result
}

/** What `min` and `max` measure. */
const sizeOf = (value: unknown): number =>
  typeof value === 'string' || Array.isArray(value) ? value.length : Number(value)

class Shape {
  readonly run: Run
  /** How the value looks inside a `templateLiteral`. */
  readonly source: string

  constructor(run: Run, source = '.*') {
    this.run = run
    this.source = source
  }

  safeParse(value: unknown) {
    const issues: Issue[] = []
    const data = this.run(value, issues)
    return issues.length === 0 ? { success: true, data } : { success: false, data: undefined, error: { issues } }
  }

  parse(value: unknown): unknown {
    const { data, error } = this.safeParse(value)
    if (error) throw new TypeError(JSON.stringify(error.issues))
    return data
  }

  /** Goes on with what came out, unless something was wrong. */
  #then(next: Run): Shape {
    return new Shape((value, issues) => {
      const before = issues.length
      const result = this.run(value, issues)
      return issues.length > before ? undefined : next(result, issues)
    }, this.source)
  }

  /** Checks a value of the right kind: every one of them is told, not only the first. */
  #check(isGood: (value: unknown) => boolean, code: string): Shape {
    return new Shape((value, issues) => {
      const before = issues.length
      const result = this.run(value, issues)
      const isRightKind = !issues
        .slice(before)
        .some((issue) => issue.path.length === 0 && issue.code === 'invalid_type')
      if (isRightKind && !isGood(result)) wrong(issues, code)
      return result
    }, this.source)
  }

  optional(): Shape {
    return new Shape((value, issues) => (value === undefined ? undefined : this.run(value, issues)))
  }
  nullable(): Shape {
    return new Shape((value, issues) => (value === null ? null : this.run(value, issues)))
  }
  nullish(): Shape {
    return this.nullable().optional()
  }
  default(given: unknown): Shape {
    return new Shape((value, issues) => (value === undefined ? given : this.run(value, issues)))
  }
  catch(given: unknown): Shape {
    return new Shape((value) => {
      const issues: Issue[] = []
      const result = this.run(value, issues)
      return issues.length > 0 ? given : result
    })
  }
  readonly(): this {
    return this
  }
  transform(change: (value: unknown, context: { addIssue: (issue: Issue) => void }) => unknown): Shape {
    return this.#then((value, issues) => change(value, { addIssue: (issue) => void issues.push({ ...issue }) }))
  }
  pipe(next: Shape): Shape {
    return this.#then(next.run)
  }
  refine(isGood: (value: unknown) => unknown): Shape {
    return this.#check((value) => Boolean(isGood(value)), 'custom')
  }

  min(least: number): Shape {
    return this.#check((value) => sizeOf(value) >= least, 'too_small')
  }
  max(most: number): Shape {
    return this.#check((value) => sizeOf(value) <= most, 'too_big')
  }
  length(size: number): Shape {
    return this.min(size).max(size)
  }
  lt(most: number): Shape {
    return this.#check((value) => Number(value) < most, 'too_big')
  }
  positive(): Shape {
    return this.#check((value) => Number(value) > 0, 'too_small')
  }
  nonnegative(): Shape {
    return this.min(0)
  }
  int(): Shape {
    return this.#check((value) => Number.isSafeInteger(value), 'invalid_type')
  }
  regex(form: RegExp): Shape {
    return this.#check((value) => typeof value === 'string' && form.test(value), 'invalid_format')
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
      for (const [key, field] of Object.entries(shape)) {
        const part = runAt(field, value[key], key, issues)
        if (part !== undefined || key in value) result[key] = part
      }
      if (mode === 'strict') {
        const keys = Object.keys(value).filter((key) => !Object.hasOwn(shape, key))
        if (keys.length > 0) wrong(issues, 'unrecognized_keys', { keys })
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

/** One of several kinds of objects, told apart by one key. */
class Kinds extends Shape {
  constructor(key: string, kinds: readonly (ObjectShape | Kinds)[]) {
    super((value, issues) => {
      if (!isRecord(value)) return wrong(issues, 'invalid_type')
      const kind = kinds.find((one) => one instanceof Kinds || one.shape[key]?.safeParse(value[key]).success)
      return kind ? kind.run(value, issues) : wrong(issues, 'invalid_union', { path: [key] })
    })
  }
}

const kind = (isRight: (value: unknown) => boolean, source?: string): Shape =>
  new Shape((value, issues) => (isRight(value) ? value : wrong(issues, 'invalid_type')), source)

const escaped = (text: string): string => text.replaceAll(/[$()*+.?[\\\]^{|}]/gu, String.raw`\$&`)

const oneOf = (values: readonly unknown[]): Shape =>
  new Shape(
    (value, issues) => (values.includes(value) ? value : wrong(issues, 'invalid_value')),
    `(?:${values.map((value) => escaped(String(value))).join('|')})`,
  )

const isFinite = (value: unknown): boolean => typeof value === 'number' && Number.isFinite(value)
const string = (): Shape => kind((value) => typeof value === 'string')
const number = (): Shape => kind(isFinite, String.raw`-?\d+(?:\.\d+)?`)
const formatted = (form: RegExp) => (): Shape => string().regex(form)

function isUrl(value: unknown): boolean {
  try {
    return typeof value === 'string' && Boolean(new URL(value))
  } catch {
    return false
  }
}

const elements =
  (shape: Shape): Run =>
  (value, issues) =>
    Array.isArray(value)
      ? value.map((element, place) => runAt(shape, element, place, issues))
      : wrong(issues, 'invalid_type')

const NEVER = Symbol('never')

const page = {
  NEVER,
  string,
  number,
  int: () => new Shape(kind(Number.isSafeInteger).run, String.raw`-?\d+`),
  boolean: () => kind((value) => typeof value === 'boolean'),
  undefined: () => kind((value) => value === undefined),
  unknown: () => kind(() => true),
  custom: (isRight: (value: unknown) => boolean) =>
    new Shape((value, issues) => (isRight(value) ? value : wrong(issues, 'custom'))),
  literal: (value: unknown) => oneOf([value].flat()),
  enum: (values: readonly string[]) => oneOf(values),
  url: () => string().refine(isUrl),
  guid: formatted(/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu),
  uuid: formatted(/^(?:[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}|0{8}-(?:0{4}-){3}0{12})$/iu),
  templateLiteral: (parts: readonly (string | Shape)[]) => {
    const form = parts.map((part) => (typeof part === 'string' ? escaped(part) : part.source)).join('')
    return string().regex(new RegExp(`^${form}$`, 'u'))
  },
  object: (shape: Fields) => new ObjectShape(shape, 'strip'),
  looseObject: (shape: Fields) => new ObjectShape(shape, 'loose'),
  strictObject: (shape: Fields) => new ObjectShape(shape, 'strict'),
  array: (shape: Shape) => new Shape(elements(shape)),
  tuple: (shapes: readonly Shape[]) =>
    new Shape((value, issues) => {
      if (!Array.isArray(value)) return wrong(issues, 'invalid_type')
      if (value.length !== shapes.length) return wrong(issues, value.length < shapes.length ? 'too_small' : 'too_big')
      return shapes.map((shape, place) => runAt(shape, value[place], place, issues))
    }),
  record: (names: Shape, shape: Shape) =>
    new Shape((value, issues) => {
      if (!isRecord(value)) return wrong(issues, 'invalid_type')
      return Object.fromEntries(
        Object.entries(value).map(([key, part]) => {
          if (!names.safeParse(key).success) wrong(issues, 'invalid_key', { path: [key] })
          return [key, runAt(shape, part, key, issues)]
        }),
      )
    }),
  union: (shapes: readonly Shape[]) =>
    new Shape((value, issues) => {
      for (const shape of shapes) {
        const { success, data } = shape.safeParse(value)
        if (success) return data
      }
      return wrong(issues, 'invalid_union')
    }),
  discriminatedUnion: (key: string, kinds: readonly (ObjectShape | Kinds)[]) => new Kinds(key, kinds),
  preprocess: (change: (value: unknown) => unknown, shape: Shape) =>
    new Shape((value, issues) => shape.run(change(value), issues)),
  coerce: {
    string: () => new Shape((value) => String(value)),
    number: () => new Shape((value, issues) => number().run(Number(value), issues)),
  },
}

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the same functions, less of them; the suite proves it
export const z = page as unknown as typeof zod
