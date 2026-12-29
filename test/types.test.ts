// `types/` is what a project is given instead of our sources: it has to say what they say, name for name, type for type
// and comment for comment, and it has to fit that project's settings by itself.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { cp, mkdir, rm } from 'node:fs/promises'
import { join, relative } from 'node:path'

import {
  isInterfaceDeclaration,
  isParameterDeclaration,
  isTypeAliasDeclaration,
  isTypeReferenceNode,
} from 'typescript/ast'
import {
  API,
  type Checker,
  type Program,
  SignatureKind,
  SymbolFlags,
  type Symbol as TsSymbol,
  type Type,
  TypeFlags,
} from 'typescript/async'

const ROOT = join(import.meta.dir, '..')
const WORK = join(ROOT, '.tmp', `types-test-${process.pid}`)
const PACKAGE = '@mttzzz/amo'

interface Manifest {
  exports: Record<string, { types: string; default: string }>
}
const manifest = (await Bun.file(join(ROOT, 'package.json')).json()) as Manifest
const entries = Object.entries(manifest.exports).map(([name, target]) => ({
  name,
  specifier: `${PACKAGE}${name.slice(1)}`,
  source: join(ROOT, target.default),
  types: join(ROOT, target.types),
}))
/* Only the test server runs a server of Node's own: the rest must fit a project that has no types of Node. */
const needsNode = (name: string): boolean => name === './test'

const specifierOf = (from: string, file: string): string =>
  relative(from, file)
    .replace(/\.d\.ts$/u, '.js')
    .replace(/^(?!\.)/u, './')

let api: API
beforeAll(async () => {
  await rm(WORK, { recursive: true, force: true })
  await mkdir(WORK, { recursive: true })
  api = new API({ cwd: ROOT })
})
afterAll(async () => {
  await api.close()
  await rm(WORK, { recursive: true, force: true })
})

interface Exported {
  symbol: TsSymbol
  isValue: boolean
  isType: boolean
}

async function exportsOf(checker: Checker, file: string): Promise<Map<string, Exported>> {
  const module = await checker.getSymbolOfSourceFile(file)
  if (!module) throw new Error(`${relative(ROOT, file)} is no module`)
  const found = new Map<string, Exported>()
  for (const exported of await checker.getExportsOfModule(module)) {
    const symbol = exported.flags & SymbolFlags.Alias ? await checker.getAliasedSymbol(exported) : exported
    found.set(exported.name, {
      symbol,
      isValue: Boolean(symbol.flags & SymbolFlags.Value),
      isType: Boolean(symbol.flags & SymbolFlags.Type),
    })
  }
  return found
}

/** The sources and the declarations in one program, to be compared by one checker. */
async function bothSides(more: readonly string[] = []): Promise<Program> {
  const { options } = await api.parseConfigFile(join(ROOT, 'tsconfig.json'))
  const roots = [...entries.flatMap(({ source, types }) => [source, types]), ...more]
  return api.createProgram(roots, { ...options, exactOptionalPropertyTypes: true })
}

/** The type arguments both sides of a generic type are asked with. */
async function argumentsOf(symbol: TsSymbol, known: ReadonlySet<string>, of: string): Promise<string> {
  const declaration = await symbol.declarations[0]?.resolve()
  if (!declaration || !(isTypeAliasDeclaration(declaration) || isInterfaceDeclaration(declaration))) return ''
  const required = (declaration.typeParameters ?? []).filter((parameter) => !parameter.defaultType)
  if (required.length === 0) return ''
  const list = required.map(({ constraint }) => {
    if (!constraint) return 'unknown'
    if (!isTypeReferenceNode(constraint)) return constraint.getText()
    const name = constraint.typeName.getText()
    return known.has(name) ? `${of}.${name}` : 'never'
  })
  return `<${list.join(', ')}>`
}

test('each entry of the declarations has the names of its source, no more and no fewer', async () => {
  const { checker } = (await bothSides()).getProject()
  for (const { name, source, types } of entries) {
    const kinds = async (file: string) =>
      [...(await exportsOf(checker, file))]
        .map(([exported, { isValue, isType }]) => `${exported}${isValue ? ' value' : ''}${isType ? ' type' : ''}`)
        .toSorted((a, b) => a.localeCompare(b))
    expect({ entry: name, names: await kinds(types) }).toEqual({ entry: name, names: await kinds(source) })
  }
}, 60_000)

/* THE TRUTH. Assignable both ways is the compiler's word on it, and not enough: an optional member may be gone, a type may
   have become `any`, and a comment is nothing to the compiler. So the two are also read side by side, member by member,
   wherever a member can be met. */

const written = async (checker: Checker, symbol: TsSymbol): Promise<string> =>
  (await checker.getDocumentationCommentOfSymbol(symbol)).replaceAll(/\s+/gu, ' ').trim()

/** What tells the members of a union apart: the names of their members and the literals among them. */
async function markOf(checker: Checker, type: Type): Promise<string> {
  if (!(type.flags & (TypeFlags.Object | TypeFlags.Intersection))) return checker.typeToString(type)
  if (await checker.isArrayType(type)) {
    const [element] = type.isTypeReference() ? await checker.getTypeArguments(type) : []
    return element ? `${await markOf(checker, element)}[]` : '[]'
  }
  const members: string[] = []
  for (const property of await checker.getPropertiesOfType(type)) {
    const value = await checker.getNonMissingTypeOfSymbol(property)
    const parts = value.isUnionType() ? await value.getTypes() : [value]
    const isLiteral = parts.every(({ flags }) => flags & (TypeFlags.StringLiteral | TypeFlags.NumberLiteral))
    members.push(isLiteral ? `${property.name}=${await checker.typeToString(value)}` : property.name)
  }
  return members.toSorted((a, b) => a.localeCompare(b)).join()
}

interface Walk {
  checker: Checker
  /** By the pair of types compared: whether something deferred was met in them; `false` while still being read. */
  seen: Map<string, boolean>
  found: string[]
}

/* The table of traps is a value whose types are inferred: what its functions answer is written out by the compiler, which
   gives no comments to the members of a spread. */
const UNDOCUMENTED = / TRAPS\.\w+\.answer\(\)\./u

/** What is not yet known: `T[K]`, a conditional type and the like. */
const DEFERRED = TypeFlags.TypeParameter | TypeFlags.IndexedAccess | TypeFlags.Conditional | TypeFlags.Index

/** An optional parameter is told with or without `undefined`, by how it was declared: it takes the same either way. */
async function parameterOf(checker: Checker, parameter: TsSymbol): Promise<{ type: Type; shape: string }> {
  const declaration = await parameter.declarations[0]?.resolve()
  const node = declaration && isParameterDeclaration(declaration) ? declaration : undefined
  const optional = node?.questionToken || node?.initializer ? '?' : ''
  const whole = await checker.getTypeOfSymbol(parameter)
  const parts = whole.isUnionType()
    ? (await whole.getTypes()).filter(({ flags }) => !(flags & TypeFlags.Undefined))
    : []
  const type = parts.length === 1 ? parts[0]! : whole
  return { type, shape: `${node?.dotDotDotToken ? '...' : ''}${optional}` }
}

async function argumentsOfType(checker: Checker, type: Type): Promise<readonly Type[]> {
  return type.isTypeReference() ? checker.getTypeArguments(type) : []
}

async function compare(walk: Walk, source: Type, types: Type, at: string): Promise<boolean> {
  const { checker, seen, found } = walk
  const key = `${source.id} ${types.id}`
  if (source.id === types.id) return Boolean(source.flags & DEFERRED)
  const known = seen.get(key)
  if (known !== undefined) return known
  seen.set(key, false)
  const deferred = await sideBySide(walk, source, types, at)
  seen.set(key, deferred)
  return deferred

  async function same(ours: Type, theirs: Type, where: string): Promise<void> {
    const [mine, other] = [await checker.typeToString(ours), await checker.typeToString(theirs)]
    if (mine !== other) found.push(`${where}: \`${mine}\` became \`${other}\``)
  }

  async function sideBySide(inner: Walk, ours: Type, theirs: Type, where: string): Promise<boolean> {
    let met = false
    const into = async (a: Type, b: Type, path: string) => {
      if (await compare(inner, a, b, path)) met = true
    }
    if (ours.isUnionType() || theirs.isUnionType()) {
      const marked = async (type: Type) => {
        const all = type.isUnionType() ? await type.getTypes() : [type]
        /* `undefined` comes and goes with how an optional parameter was declared; the compiler's check knows better. */
        const parts = all.filter(({ flags }) => !(flags & TypeFlags.Undefined))
        const marks = await Promise.all(parts.map(async (part) => ({ part, mark: await markOf(checker, part) })))
        return marks.toSorted((a, b) => a.mark.localeCompare(b.mark))
      }
      const [mine, other] = [await marked(ours), await marked(theirs)]
      if (mine.map(({ mark }) => mark).join(' | ') !== other.map(({ mark }) => mark).join(' | ')) {
        found.push(`${where}: the union has other members`)
        return met
      }
      for (const [place, { part }] of mine.entries()) await into(part, other[place]!.part, where)
      return met
    }
    /* What is deferred has no members of its own: the two have to be written alike. */
    if (ours.flags & DEFERRED) {
      await same(ours, theirs, where)
      return true
    }
    if (await checker.isArrayType(ours)) {
      const [element] = await argumentsOfType(checker, ours)
      const [other] = await argumentsOfType(checker, theirs)
      if ((await ours.getSymbol())?.name !== (await theirs.getSymbol())?.name) {
        found.push(`${where}: readonly on one side`)
      }
      if (element && other) await into(element, other, `${where}[]`)
      else found.push(`${where}: not an array`)
      return met
    }
    if (!(ours.flags & (TypeFlags.Object | TypeFlags.Intersection))) {
      await same(ours, theirs, where)
      return met
    }

    /* Of the language's own types, a promise or a map, only what they are made of is ours. */
    const symbol = await ours.getSymbol()
    const file = (await symbol?.declarations[0]?.resolve())?.getSourceFile().fileName
    if (ours.isTypeReference() && file !== undefined && (file.includes('/node_modules/') || file.includes('/lib.'))) {
      const other = await argumentsOfType(checker, theirs)
      for (const [place, part] of (await argumentsOfType(checker, ours)).entries()) {
        if (other[place]) await into(part, other[place], `${where}<${place}>`)
      }
      return met
    }

    const others = new Map((await checker.getPropertiesOfType(theirs)).map((property) => [property.name, property]))
    for (const property of await checker.getPropertiesOfType(ours)) {
      const other = others.get(property.name)
      const path = `${where}.${property.name}`
      if (!other) {
        found.push(`${path}: missing`)
        continue
      }
      others.delete(property.name)
      if ((property.flags & SymbolFlags.Optional) !== (other.flags & SymbolFlags.Optional)) {
        found.push(`${path}: optional on one side only`)
      }
      if ((await checker.isReadonlySymbol(property)) !== (await checker.isReadonlySymbol(other))) {
        found.push(`${path}: readonly on one side only`)
      }
      const [doc, otherDoc] = [await written(checker, property), await written(checker, other)]
      if (doc !== otherDoc && !UNDOCUMENTED.test(path)) {
        found.push(`${path}: comment ${JSON.stringify(doc)} became ${JSON.stringify(otherDoc)}`)
      }
      await into(
        await checker.getNonMissingTypeOfSymbol(property),
        await checker.getNonMissingTypeOfSymbol(other),
        path,
      )
    }
    for (const name of others.keys()) found.push(`${where}.${name}: added`)

    const indexes = await checker.getIndexInfosOfType(ours)
    const otherIndexes = await checker.getIndexInfosOfType(theirs)
    if (indexes.length !== otherIndexes.length) found.push(`${where}: another number of index signatures`)
    for (const [place, { valueType }] of indexes.entries()) {
      if (otherIndexes[place]) await into(valueType, otherIndexes[place].valueType, `${where}[key]`)
    }

    for (const kind of [SignatureKind.Call, SignatureKind.Construct]) {
      const signatures = await checker.getSignaturesOfType(ours, kind)
      const otherSignatures = await checker.getSignaturesOfType(theirs, kind)
      if (signatures.length !== otherSignatures.length) found.push(`${where}: another number of signatures`)
      for (const [place, signature] of signatures.entries()) {
        const other = otherSignatures[place]
        if (!other) continue
        const generics = async (of: typeof signature) =>
          Promise.all(
            (await of.getTypeParameters()).map(async (parameter) => {
              const constraint = await checker.getConstraintOfTypeParameter(parameter)
              const name = await checker.typeToString(parameter)
              return constraint ? `${name} extends ${await checker.typeToString(constraint)}` : name
            }),
          )
        if ((await generics(signature)).length !== (await generics(other)).length) {
          found.push(`${where}: other type parameters`)
        }
        const parameters = await signature.getParameters()
        const otherParameters = await other.getParameters()
        if (parameters.length !== otherParameters.length) found.push(`${where}: another number of parameters`)
        for (const [position, parameter] of parameters.entries()) {
          const theirParameter = otherParameters[position]
          if (!theirParameter) continue
          const mine = await parameterOf(checker, parameter)
          const yours = await parameterOf(checker, theirParameter)
          const path = `${where}(${parameter.name})`
          if (mine.shape !== yours.shape) found.push(`${path}: optional or rest on one side only`)
          await into(mine.type, yours.type, path)
        }
        await into(await signature.getReturnType(), await other.getReturnType(), `${where}()`)
      }
    }
    return met
  }
}

test('every exported type and value of the declarations is that of the source', async () => {
  const lines = ['type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false']
  const { checker } = (await bothSides()).getProject()
  const walk: Walk = { checker, seen: new Map(), found: [] }
  /* Exports that hang on a deferred type: the compiler may not relate two copies of one, and the walk is what vouches. */
  const deferred = new Set<string>()
  for (const [at, { specifier, source, types }] of entries.entries()) {
    lines.push(
      `import type * as s${at} from '${specifierOf(WORK, source)}'`,
      `import type * as t${at} from '${specifierOf(WORK, types)}'`,
    )
    const exported = await exportsOf(checker, source)
    const others = await exportsOf(checker, types)
    const values: string[] = []
    for (const [name, { symbol, isValue, isType }] of exported) {
      const told = `${specifier} ${name}`
      const other = others.get(name)?.symbol
      if (!other) {
        walk.found.push(`${told}: missing`)
        continue
      }
      const doc = await written(checker, symbol)
      /* A type of a schema may gain the comment of the schema; it must not lose its own. */
      if (doc !== '' && doc !== (await written(checker, other))) walk.found.push(`${told}: its comment is not there`)
      if (isValue) {
        values.push(name)
        lines.push(
          `export const same${lines.length}: Mutual<typeof s${at}.${name}, typeof t${at}.${name}> = true // ${told}`,
        )
        const [ours, theirs] = [await checker.getTypeOfSymbol(symbol), await checker.getTypeOfSymbol(other)]
        if (await compare(walk, ours, theirs, told)) deferred.add(told)
      }
      if (isType) {
        const list = await argumentsOf(symbol, new Set(exported.keys()), `s${at}`)
        lines.push(
          `export const same${lines.length}: Mutual<s${at}.${name}${list}, t${at}.${name}${list}> = true // ${told}`,
        )
        const [ours, theirs] = [
          await checker.getDeclaredTypeOfSymbol(symbol),
          await checker.getDeclaredTypeOfSymbol(other),
        ]
        if (await compare(walk, ours, theirs, told)) deferred.add(told)
      }
    }
    /* A value that is declared only as a type would be refused here. */
    if (values.length > 0) {
      lines.push(
        `import { ${values.map((name) => `${name} as w${at}_${name}`).join(', ')} } from '${specifierOf(WORK, types)}'`,
        `export const w${at} = [${values.map((name) => `w${at}_${name}`).join(', ')}]`,
      )
    }
  }
  expect(walk.found).toEqual([])

  const probe = join(WORK, 'same.ts')
  await Bun.write(probe, `${lines.join('\n')}\n`)
  const program = await bothSides([probe])
  const refused = (await program.getSemanticDiagnostics(probe))
    .map(({ startPosition, text }) => ({ line: lines[startPosition?.line ?? 0]!, text }))
    .filter(({ line }) => !deferred.has(line.split('// ')[1] ?? ''))
  expect(refused.map(({ line, text }) => `${line}: ${text}`)).toEqual([])
}, 180_000)

/* A PROJECT OF ITS OWN, with `types/` installed and nothing else of ours, and its own settings. */

interface Settings {
  moduleResolution: 'bundler' | 'nodenext'
  strict: boolean
  exactOptionalPropertyTypes?: boolean
  noPropertyAccessFromIndexSignature?: boolean
}

async function consumer(name: string, settings: Settings, isNode: boolean): Promise<string[]> {
  const home = join(WORK, 'projects', name)
  const asked = entries.filter((entry) => needsNode(entry.name) === isNode)
  const used = asked.map(({ specifier }, at) => `export type * as e${at} from '${specifier}'`)
  const fixture = isNode ? 'server.ts' : 'widget.ts'
  await mkdir(home, { recursive: true })
  await cp(join(ROOT, 'test', 'types', fixture), join(home, fixture))
  await Bun.write(join(home, 'entries.ts'), `${used.join('\n')}\n`)
  const tsconfig = {
    compilerOptions: {
      ...settings,
      module: settings.moduleResolution === 'bundler' ? 'preserve' : 'nodenext',
      target: 'ES2022',
      lib: ['ES2022', 'DOM'],
      types: isNode ? ['node'] : [],
      skipLibCheck: false,
      noEmit: true,
    },
    files: ['entries.ts', fixture],
  }
  await Bun.write(join(home, 'tsconfig.json'), JSON.stringify(tsconfig))
  const { options, fileNames } = await api.parseConfigFile(join(home, 'tsconfig.json'))
  const program = await api.createProgram(fileNames, options)
  const diagnostics = [
    ...(await program.getProgramDiagnostics()),
    ...(await program.getGlobalDiagnostics()),
    ...(await program.getSyntacticDiagnostics()),
    ...(await program.getSemanticDiagnostics()),
  ]
  const files = await program.getSourceFileNames()
  const installed = join(WORK, 'projects', 'node_modules', PACKAGE)
  /* Neither our sources nor zod may come along: the folder has to stand alone. */
  const strayed = files.filter(
    (file) => file.startsWith(join(ROOT, 'src/')) || file.startsWith(join(ROOT, 'types/')) || file.includes('/zod/'),
  )
  expect(strayed).toEqual([])
  expect(files.filter((file) => file.startsWith(installed)).length).toBeGreaterThan(asked.length - 1)
  return diagnostics.map(({ fileName, startPosition, text }) =>
    fileName ? `${relative(WORK, fileName)}:${(startPosition?.line ?? 0) + 1} ${text}` : text,
  )
}

describe('a project takes the declarations alone', () => {
  beforeAll(async () => {
    const projects = join(WORK, 'projects')
    const installed = join(projects, 'node_modules', PACKAGE)
    await cp(join(ROOT, 'types'), join(installed, 'types'), { recursive: true })
    await cp(join(ROOT, 'package.json'), join(installed, 'package.json'))
    await Bun.write(join(projects, 'package.json'), '{ "name": "consumer", "private": true, "type": "module" }')
  })

  const settings: Settings[] = [
    { moduleResolution: 'bundler', strict: true },
    { moduleResolution: 'nodenext', strict: true },
    { moduleResolution: 'bundler', strict: false },
    { moduleResolution: 'nodenext', strict: false },
    { moduleResolution: 'bundler', strict: true, exactOptionalPropertyTypes: true },
    { moduleResolution: 'nodenext', strict: true, noPropertyAccessFromIndexSignature: true },
  ]

  for (const [at, chosen] of settings.entries()) {
    const told = Object.entries(chosen)
      .map(([option, value]) => `${option}: ${String(value)}`)
      .join(', ')
    test(`without types of Node, ${told}`, async () => {
      expect(await consumer(`web-${at}`, chosen, false)).toEqual([])
    }, 60_000)
    test(`the test server with types of Node, ${told}`, async () => {
      expect(await consumer(`node-${at}`, chosen, true)).toEqual([])
    }, 60_000)
  }
})
