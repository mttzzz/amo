// Writes `types/`: the declarations of every entry of package.json, with what zod infers written out as plain types that
// keep the documentation of their members. `--check` writes nothing and fails when `types/` is not what the sources give
// now. How and why: docs/design.md.
//
// Three passes over the compiler: the types zod infers are printed from the checker, each in place of the node that asked
// zod for it; the compiler then emits declarations of the rewritten sources; of those only what an entry reaches is kept.

import { mkdir, readdir, rm } from 'node:fs/promises'
import { dirname, join, posix, relative } from 'node:path'

import {
  getLeadingCommentRanges,
  isArrowFunction,
  isBlock,
  isClassDeclaration,
  isComputedPropertyName,
  isExportDeclaration,
  isExpressionWithTypeArguments,
  isFunctionExpression,
  isIdentifier,
  isImportDeclaration,
  isImportTypeNode,
  isIndexedAccessTypeNode,
  isInterfaceDeclaration,
  isLiteralTypeNode,
  isMappedTypeNode,
  isNamedExports,
  isNamedImports,
  isNamespaceImport,
  isNumericLiteral,
  isParenthesizedTypeNode,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isPropertySignatureDeclaration,
  isQualifiedName,
  isShorthandPropertyAssignment,
  isStringLiteral,
  isTypeAliasDeclaration,
  isTypeOperatorNode,
  isTypeQueryNode,
  isTypeReferenceNode,
  isVariableDeclaration,
  isVariableStatement,
  type Node,
  type SourceFile,
  type Statement,
  SyntaxKind,
  type TypeAliasDeclaration,
  type TypeNode,
} from 'typescript/ast'
import {
  API,
  type Checker,
  type CompilerOptions,
  ElementFlags,
  type Symbol as TsSymbol,
  SymbolFlags,
  type Type,
  TypeFlags,
} from 'typescript/async'
import { serverFS } from 'typescript/fs'

const ROOT = join(import.meta.dir, '..')
const SRC = join(ROOT, 'src')
const OUT = join(ROOT, 'types')
const ZOD = /^(?:#zod|zod(?:\/.*)?)$/u

const moduleOf = (file: string): string => relative(SRC, file).replace(/\.ts$/u, '')
const inSources = (file: string): boolean => file.startsWith(`${SRC}/`)

const children = (node: Node): Node[] => {
  const found: Node[] = []
  node.forEachChild((child) => {
    found.push(child)
  })
  return found
}

const isExported = (node: Node): boolean =>
  node.getModifiers()?.some((modifier) => modifier.kind === SyntaxKind.ExportKeyword) ?? false

/** The documentation comment above a node, its lines brought back to no indent; `''` when there is none. */
function docOf(node: Node): string {
  const { text } = node.getSourceFile()
  const range = getLeadingCommentRanges(text, node.pos)?.findLast(({ pos }) => text.startsWith('/**', pos))
  if (!range) return ''
  const [first = '', ...rest] = text.slice(range.pos, range.end).split('\n')
  return `${[first, ...rest.map((line) => line.trim().replace(/^(?=\*)/u, ' '))].join('\n')}\n`
}

/* WHAT HAS A NAME. A type written out keeps the names the source has used in it, so that a lead has `FilledField[]` and
   not a wall of members. */

type Side = 'input' | 'output'

interface Named {
  name: string
  module: string
  exported: boolean
  type: Type
  /** Set when it is what zod infers from a schema: which of the two sides of the schema. */
  side?: Side
}

interface Names {
  /** By the schema or the constant the type is derived from. */
  bySource: Map<number, Named[]>
  /** By the symbol of the type itself. */
  bySymbol: Map<number, Named>
  /** By the id of an object type. */
  byType: Map<number, Named>
}

/** `z.infer<…>`, `z.input<…>`, `z.output<…>`: the side asked for. */
function zodSide(node: Node): Side | undefined {
  if (!isTypeReferenceNode(node)) return undefined
  const { typeName } = node
  if (!isQualifiedName(typeName) || !isIdentifier(typeName.left) || typeName.left.text !== 'z') return undefined
  const asked = typeName.right.text
  if (asked === 'input') return 'input'
  return asked === 'infer' || asked === 'output' ? 'output' : undefined
}

const bare = (node: TypeNode): TypeNode => (isParenthesizedTypeNode(node) ? bare(node.type) : node)

/** `z.infer<typeof x>`, `(typeof x)[number]`, `keyof typeof x`: what the type is derived from. */
function derivedFrom(node: TypeNode): { name: Node; side?: Side } | undefined {
  const type = bare(node)
  const side = zodSide(type)
  const queried = (inner: TypeNode | undefined) => {
    const query = inner && bare(inner)
    return query && isTypeQueryNode(query) ? { name: query.exprName, side } : undefined
  }
  if (side && isTypeReferenceNode(type)) return queried(type.typeArguments?.[0])
  if (isIndexedAccessTypeNode(type) && type.indexType.kind === SyntaxKind.NumberKeyword) return queried(type.objectType)
  if (isTypeOperatorNode(type) && type.operator === SyntaxKind.KeyOfKeyword) return queried(type.type)
  return undefined
}

async function followed(checker: Checker, symbol: TsSymbol | undefined): Promise<TsSymbol | undefined> {
  return symbol && symbol.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol
}

async function namesOf(checker: Checker, files: readonly SourceFile[]): Promise<Names> {
  const names: Names = { bySource: new Map(), bySymbol: new Map(), byType: new Map() }
  for (const file of files) {
    for (const statement of file.statements) {
      if (!isTypeAliasDeclaration(statement) && !isInterfaceDeclaration(statement)) continue
      if (statement.typeParameters) continue
      const symbol = await checker.getSymbolOfDeclaration(statement)
      const origin = isTypeAliasDeclaration(statement) ? derivedFrom(statement.type) : undefined
      const named: Named = {
        name: statement.name.text,
        module: moduleOf(file.fileName),
        exported: isExported(statement),
        type: await checker.getDeclaredTypeOfSymbol(symbol),
        side: origin?.side,
      }
      names.bySymbol.set(symbol.id, named)
      if (named.type.flags & TypeFlags.Object && !names.byType.has(named.type.id))
        names.byType.set(named.type.id, named)
      const source = origin && (await followed(checker, await checker.getSymbolAtLocation(origin.name)))
      if (source) names.bySource.set(source.id, [...(names.bySource.get(source.id) ?? []), named])
    }
  }
  return names
}

/* WHAT A MEMBER WAS WRITTEN WITH: the named types its schema mentions, and the order it mentions things in. */

interface Hints {
  names: Named[]
  /** Literals and `z.string()` and the like, as they come in the source: the order of a union. */
  order: string[]
}

/** In `Hints.order`: a kind of values, apart from a literal text. */
const kind = (name: 'string' | 'number' | 'boolean'): string => `\u0000${name}`
const KINDS: Readonly<Record<string, string>> = {
  string: kind('string'),
  number: kind('number'),
  int: kind('number'),
  boolean: kind('boolean'),
}

async function hintsOf(checker: Checker, names: Names, roots: readonly Node[]): Promise<Hints> {
  const found: Hints = { names: [], order: [] }
  const seen = new Set<number>()

  async function symbolHints(symbol: TsSymbol | undefined): Promise<void> {
    const target = await followed(checker, symbol)
    if (!target || seen.has(target.id)) return
    seen.add(target.id)
    const linked = names.bySource.get(target.id)
    const itself = names.bySymbol.get(target.id)
    if (linked) found.names.push(...linked)
    if (itself) found.names.push(itself)
    const declaration = await target.valueDeclaration?.resolve()
    if (!declaration || !isVariableDeclaration(declaration) || !inSources(declaration.getSourceFile().fileName)) return
    if (declaration.type) await visit(declaration.type)
    if (declaration.initializer) await visit(declaration.initializer)
  }

  async function visit(node: Node): Promise<void> {
    if (isStringLiteral(node) || isNumericLiteral(node)) {
      found.order.push(node.text)
    } else if (isIdentifier(node)) {
      await symbolHints(await checker.getSymbolAtLocation(node))
    } else if (isShorthandPropertyAssignment(node)) {
      await symbolHints(await checker.getShorthandAssignmentValueSymbol(node))
    } else if (isPropertyAssignment(node) || isPropertySignatureDeclaration(node)) {
      const value = isPropertyAssignment(node) ? node.initializer : node.type
      if (value) await visit(value)
    } else if (isPropertyAccessExpression(node)) {
      const asked = isIdentifier(node.expression) && node.expression.text === 'z' ? KINDS[node.name.text] : undefined
      if (asked) found.order.push(asked)
      else await visit(node.expression)
    } else {
      for (const child of children(node)) await visit(child)
    }
  }

  for (const root of roots) await visit(root)
  return found
}

/* A TYPE, WRITTEN OUT. */

interface Writing {
  /** Of the source the text goes into. */
  module: string
  side: Side
  hints: Hints
  /** Named types the text mentions, each written as `placeholder(named)`. */
  uses: Named[]
  /** Types being written, against a type that contains itself. */
  open: Set<number>
}

function createWriter(checker: Checker, names: Names) {
  /* Written between NULs, and named once every import of the module is known: a name may be taken there. */
  const use = (writing: Writing, named: Named): string => {
    const at = writing.uses.indexOf(named)
    return `\u0000${at === -1 ? writing.uses.push(named) - 1 : at}\u0000`
  }
  const reachable = (writing: Writing, named: Named): boolean => named.exported || named.module === writing.module

  /* The names of the members, against comparing by the checker every type with every other. */
  const keys = new Map<number, string>()
  async function keyOf(type: Type): Promise<string> {
    const known = keys.get(type.id)
    if (known !== undefined) return known
    const members = (await checker.getPropertiesOfType(type))
      .map((property) => `${property.name}${property.flags & SymbolFlags.Optional ? '?' : ''}`)
      .toSorted()
    const key = `${members.join()}|${(await checker.getIndexInfosOfType(type)).length}`
    keys.set(type.id, key)
    return key
  }

  /** Whether the two are one type, not merely assignable one way: names never change what a type means. */
  async function isSame(type: Type, other: Type): Promise<boolean> {
    if (type.id === other.id) return true
    if (!(type.flags & TypeFlags.Object) || !(other.flags & TypeFlags.Object)) return false
    if ((await checker.isArrayType(type)) || (await checker.isArrayType(other))) return false
    if ((await keyOf(type)) !== (await keyOf(other))) return false
    return (await checker.isTypeAssignableTo(type, other)) && (await checker.isTypeAssignableTo(other, type))
  }

  async function nameOf(type: Type, writing: Writing): Promise<Named | undefined> {
    const hinted = writing.hints.names.filter((named) => reachable(writing, named))
    for (const named of hinted.toSorted((a, b) => Number(b.side === writing.side) - Number(a.side === writing.side))) {
      if (await isSame(type, named.type)) return named
    }
    const alias = await type.getAliasSymbol()
    const known = names.byType.get(type.id) ?? (alias && names.bySymbol.get(alias.id))
    if (known && reachable(writing, known) && (await type.getAliasTypeArguments()).length === 0) return known
    return undefined
  }

  async function write(type: Type, writing: Writing): Promise<string> {
    const named = await nameOf(type, writing)
    return named ? use(writing, named) : expand(type, writing)
  }

  /** A member of a union or of an intersection, or the element of an array, in brackets where the place needs them. */
  async function grouped(type: Type, writing: Writing, place: 'union' | 'intersection' | 'element'): Promise<string> {
    if (await nameOf(type, writing)) return write(type, writing)
    const text = await write(type, writing)
    const binds =
      (await type.getCallSignatures()).length > 0 ||
      (place !== 'union' && type.isUnionType() && text !== 'boolean') ||
      (place === 'element' && (type.isIntersectionType() || text.startsWith('readonly ')))
    return binds ? `(${text})` : text
  }

  async function union(types: readonly Type[], writing: Writing): Promise<string> {
    const isNullish = ({ flags }: Type) => Boolean(flags & (TypeFlags.Null | TypeFlags.Undefined))
    const rest = types.filter((type) => !isNullish(type))
    const nullish = [TypeFlags.Null, TypeFlags.Undefined]
      .filter((flag) => types.some(({ flags }) => flags & flag))
      .map((flag) => (flag === TypeFlags.Null ? 'null' : 'undefined'))

    /* `TagColor | null`: the union without the nothing has a name of its own. */
    const ids = rest
      .map(({ id }) => id)
      .toSorted((a, b) => a - b)
      .join()
    for (const named of writing.hints.names) {
      if (rest.length < 2 || !reachable(writing, named) || !named.type.isUnionType()) continue
      const members = await named.type.getTypes()
      if (
        members
          .map(({ id }) => id)
          .toSorted((a, b) => a - b)
          .join() === ids
      ) {
        return [use(writing, named), ...nullish].join(' | ')
      }
    }

    const isBoolean = ({ flags }: Type) => Boolean(flags & TypeFlags.BooleanLiteral)
    const hasBoolean = rest.filter(isBoolean).length === 2
    const members = hasBoolean ? rest.filter((type) => !isBoolean(type)) : rest
    const marks = await marksOf(members)
    const ranked = members.map((type, at) => {
      const found = writing.hints.order.indexOf(marks[at]!)
      return { type, rank: found === -1 ? writing.hints.order.length : found }
    })
    const texts: string[] = hasBoolean ? ['boolean'] : []
    for (const { type } of ranked.toSorted((a, b) => a.rank - b.rank)) {
      texts.push(await grouped(type, writing, 'union'))
    }
    return [...texts, ...nullish].join(' | ')
  }

  const literalOf = (type: Type): string | undefined =>
    type.isStringLiteralType() || type.isNumberLiteralType() ? String(type.value) : undefined

  /** What each member of a union is told apart by in the source: its literal, its kind, or the literal that tells it
   *  apart from the other objects. */
  async function marksOf(members: readonly Type[]): Promise<string[]> {
    const literals = members.map(literalOf)
    if (members.length > 1 && members.every(({ flags }) => flags & TypeFlags.Object)) {
      for (const { name } of await checker.getPropertiesOfType(members[0]!)) {
        const values: (string | undefined)[] = []
        for (const member of members) {
          const value = await checker.getTypeOfPropertyOfType(member, name)
          values.push(value && literalOf(value))
        }
        const distinct = new Set(values)
        if (!distinct.has(undefined) && distinct.size === values.length) return values as string[]
      }
    }
    return members.map((type, at) => {
      if (type.flags & TypeFlags.String) return kind('string')
      if (type.flags & TypeFlags.Number) return kind('number')
      return literals[at] ?? ''
    })
  }

  const INTRINSIC: readonly [TypeFlags, string][] = [
    [TypeFlags.Any, 'any'],
    [TypeFlags.Unknown, 'unknown'],
    [TypeFlags.String, 'string'],
    [TypeFlags.Number, 'number'],
    [TypeFlags.BigInt, 'bigint'],
    [TypeFlags.ESSymbol, 'symbol'],
    [TypeFlags.Void, 'void'],
    [TypeFlags.Undefined, 'undefined'],
    [TypeFlags.Null, 'null'],
    [TypeFlags.Never, 'never'],
    [TypeFlags.NonPrimitive, 'object'],
  ]

  async function generic(name: string, types: readonly Type[], writing: Writing): Promise<string> {
    const written: string[] = []
    for (const type of types) written.push(await write(type, writing))
    return written.length === 0 ? name : `${name}<${written.join(', ')}>`
  }

  const isForeign = async (symbol: TsSymbol): Promise<boolean> => {
    const declaration = await symbol.declarations[0]?.resolve()
    const file = declaration?.getSourceFile().fileName
    return file !== undefined && !inSources(file) && !file.includes('/node_modules/zod/')
  }

  async function tuple(type: Type, writing: Writing): Promise<string | undefined> {
    if (!type.isTupleType()) return undefined
    const { elementFlags, readonly } = await type.getTarget()
    const elements: string[] = []
    for (const [at, element] of (await checker.getTypeArguments(type)).entries()) {
      const flags = elementFlags[at] ?? ElementFlags.Required
      if (flags & ElementFlags.Rest) elements.push(`...${await grouped(element, writing, 'element')}[]`)
      else if (flags & ElementFlags.Variadic) elements.push(`...${await write(element, writing)}`)
      else elements.push(`${await write(element, writing)}${flags & ElementFlags.Optional ? '?' : ''}`)
    }
    return `${readonly ? 'readonly ' : ''}[${elements.join(', ')}]`
  }

  async function object(type: Type, writing: Writing): Promise<string> {
    /* `Record`, `Partial` of the language itself keep their names. */
    const alias = await type.getAliasSymbol()
    if (alias && (await isForeign(alias))) return generic(alias.name, await type.getAliasTypeArguments(), writing)

    const listed = await tuple(type, writing)
    if (listed) return listed
    const symbol = await type.getSymbol()
    if (type.isTypeReference() && (await checker.isArrayType(type))) {
      const [element] = await checker.getTypeArguments(type)
      const text = await grouped(element!, writing, 'element')
      return `${symbol?.name === 'ReadonlyArray' ? 'readonly ' : ''}${text}[]`
    }
    if (symbol && symbol.flags & (SymbolFlags.Class | SymbolFlags.Interface) && (await isForeign(symbol))) {
      return generic(symbol.name, type.isTypeReference() ? await checker.getTypeArguments(type) : [], writing)
    }
    if ((await type.getCallSignatures()).length > 0) {
      return checker.typeToString(type, undefined, 1 /* NoTruncation */)
    }
    return literal(type, writing)
  }

  /** The members of an object, each with its documentation. */
  async function literal(type: Type, writing: Writing): Promise<string> {
    const members: string[] = []
    for (const property of await checker.getPropertiesOfType(type)) {
      const declarations: Node[] = []
      for (const handle of property.declarations) {
        const declaration = await handle.resolve()
        if (declaration) declarations.push(declaration)
      }
      const hints = await hintsOf(checker, names, declarations)
      const value = await write(await checker.getNonMissingTypeOfSymbol(property), { ...writing, hints })
      const doc = declarations.map(docOf).find((text) => text !== '') ?? ''
      const readonly = (await checker.isReadonlySymbol(property)) ? 'readonly ' : ''
      const key = /^[$_\p{ID_Start}][$\p{ID_Continue}]*$/u.test(property.name)
        ? property.name
        : JSON.stringify(property.name)
      members.push(`${doc}${readonly}${key}${property.flags & SymbolFlags.Optional ? '?' : ''}: ${value}`)
    }
    for (const info of await checker.getIndexInfosOfType(type)) {
      const readonly = info.isReadonly ? 'readonly ' : ''
      const value = await write(info.valueType, writing)
      members.push(`${readonly}[key: ${await write(info.keyType, writing)}]: ${value}`)
    }
    return members.length === 0 ? '{}' : `{\n${members.join('\n')}\n}`
  }

  async function expand(type: Type, writing: Writing): Promise<string> {
    const { flags } = type
    if (type.isStringLiteralType()) return JSON.stringify(type.value)
    if (flags & (TypeFlags.NumberLiteral | TypeFlags.BooleanLiteral | TypeFlags.BigIntLiteral)) {
      return checker.typeToString(type)
    }
    if (flags & TypeFlags.TemplateLiteral) return checker.typeToString(type, undefined, 1 /* NoTruncation */)
    const intrinsic = INTRINSIC.find(([flag]) => flags & flag)
    if (intrinsic) return intrinsic[1]
    if (writing.open.has(type.id)) {
      throw new Error('a type without a name contains itself')
    }
    writing.open.add(type.id)
    try {
      if (type.isUnionType()) return await union(await type.getTypes(), writing)
      if (type.isIntersectionType()) {
        const parts: string[] = []
        for (const part of await type.getTypes()) parts.push(await grouped(part, writing, 'intersection'))
        return parts.join(' & ')
      }
      if (flags & TypeFlags.Object) return await object(type, writing)
      throw new Error(`cannot write out ${await checker.typeToString(type)}`)
    } finally {
      writing.open.delete(type.id)
    }
  }

  /** `expand`, not `write`: the type being declared must not be written as its own name. */
  return { expand }
}

/* THE SOURCES WITHOUT ZOD IN THEIR TYPES. */

/** A node zod's types are asked in, and the alias it is the whole of, if it is. */
interface Asked {
  node: TypeNode
  alias?: TypeAliasDeclaration
  side: Side
}

/** Whether `typeof name` asks for a schema, or for a table of them: `keyof typeof SCHEMAS` names no schema, yet its
 *  declaration would drag the table, and zod with it, into the types. */
async function isSchema(checker: Checker, name: Node): Promise<boolean> {
  const symbol = await followed(checker, await checker.getSymbolAtLocation(name))
  if (!symbol) return false
  const text = await checker.typeToString(await checker.getTypeOfSymbol(symbol), undefined, 1 /* NoTruncation */)
  return /\bZod[A-Z]/u.test(text)
}

/** Every `z.infer` and the like in a place that reaches declarations: not in bodies, not in values. */
async function askedOf(checker: Checker, file: SourceFile): Promise<Asked[]> {
  const found: Asked[] = []

  async function visit(node: Node, above: readonly Node[]): Promise<void> {
    if (isBlock(node)) return
    const path = [...above, node]
    if (isVariableDeclaration(node)) {
      if (node.type) await visit(node.type, path)
      const value = node.initializer
      if (value && (isArrowFunction(value) || isFunctionExpression(value))) await visit(value, path)
      return
    }
    if (isArrowFunction(node)) {
      for (const parameter of node.parameters) await visit(parameter, path)
      if (node.type) await visit(node.type, path)
      return
    }
    if (isTypeQueryNode(node) && (await isSchema(checker, node.exprName))) {
      const alias = above.findLast(isTypeAliasDeclaration)
      if (alias) found.push({ node: alias.type, alias, side: 'output' })
      return
    }
    const side = zodSide(node)
    if (!side) {
      for (const child of children(node)) await visit(child, path)
      return
    }
    /* `z.infer<typeof x>['a']['b']` is asked as a whole. */
    let at = above.length
    let whole: Node = node
    while (at > 0) {
      const parent = above[at - 1]!
      const inside = isParenthesizedTypeNode(parent) || (isIndexedAccessTypeNode(parent) && parent.objectType === whole)
      if (!inside) break
      whole = parent
      at -= 1
    }
    /* In a mapped type the question depends on the key: only the alias as a whole has an answer. */
    const outer = above.slice(0, at)
    const alias = outer.findLast(isTypeAliasDeclaration)
    const isWhole = alias !== undefined && (outer.at(-1) === alias || outer.some(isMappedTypeNode))
    /* A type node and what indexes it are type nodes. */
    found.push(isWhole ? { node: alias.type, alias, side } : { node: whole as TypeNode, side })
  }

  for (const statement of file.statements) await visit(statement, [])
  return found
}

interface Edit {
  start: number
  end: number
  text: string
}

/** The names a module binds at its top, imports included, with where each comes from. */
function boundIn(file: SourceFile): Map<string, string> {
  const bound = new Map<string, string>()
  const module = moduleOf(file.fileName)
  for (const statement of file.statements) {
    if (isImportDeclaration(statement) && isStringLiteral(statement.moduleSpecifier)) {
      const from = posix.join(posix.dirname(module), statement.moduleSpecifier.text).replace(/\.ts$/u, '')
      const { name, namedBindings } = statement.importClause ?? {}
      if (name) bound.set(name.text, `${from}#default`)
      if (namedBindings && isNamespaceImport(namedBindings)) bound.set(namedBindings.name.text, `${from}#*`)
      if (namedBindings && isNamedImports(namedBindings)) {
        for (const spec of namedBindings.elements) {
          bound.set(spec.name.text, `${from}#${(spec.propertyName ?? spec.name).getText()}`)
        }
      }
    } else if (isVariableStatement(statement)) {
      for (const { name } of statement.declarationList.declarations) bound.set(name.getText(), `${module}#here`)
    } else if ('name' in statement && statement.name) {
      bound.set((statement.name as Node).getText(), `${module}#${(statement.name as Node).getText()}`)
    }
  }
  return bound
}

/** The source of one module with its zod types written out, or `undefined` when it asks zod for none. */
async function rewrite(checker: Checker, names: Names, file: SourceFile): Promise<string | undefined> {
  const writer = createWriter(checker, names)
  const module = moduleOf(file.fileName)
  const uses: Named[] = []
  const edits: Edit[] = []

  for (const { node, alias, side } of await askedOf(checker, file)) {
    const start = node.getStart(file)
    if (edits.some((edit) => edit.start <= (alias?.getStart(file) ?? start) && node.end <= edit.end)) continue
    const type = await checker.getTypeFromTypeNode(node)
    const origin = alias && derivedFrom(alias.type)
    const source = origin && (await followed(checker, await checker.getSymbolAtLocation(origin.name)))
    const schema = await source?.valueDeclaration?.resolve()
    const hints = await hintsOf(checker, names, schema && isVariableDeclaration(schema) ? [schema] : [])
    /* The alias being written is derived from this schema too: it must not be written as its own name. */
    hints.names = hints.names.filter((named) => named.module !== module || named.name !== alias?.name.text)
    /* `keyof typeof x`: the keys in the order they are written, not in the checker's. */
    if (source && alias && isTypeOperatorNode(bare(alias.type))) {
      const properties = await checker.getPropertiesOfType(await checker.getTypeOfSymbol(source))
      hints.order.push(...properties.map((property) => property.name))
    }
    let text: string
    try {
      text = await writer.expand(type, { module, side, hints, uses, open: new Set() })
    } catch (error) {
      /* Left as it is: should an entry reach it, the check for zod names the place. */
      console.warn(`${module}.ts: ${node.getText(file)}: ${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    if (!alias) {
      edits.push({ start, end: node.end, text })
      continue
    }
    /* An interface where it can be one without meaning less: an alias of an object fits `Record<string, unknown>`, an
       interface only with an index signature of its own. An array has such signatures too and is none. */
    const isInterface =
      type.isObjectType() &&
      !(await checker.isArrayType(type)) &&
      text.startsWith('{') &&
      (await checker.getIndexInfosOfType(type)).length > 0
    const statementDoc = docOf(alias)
    const schemaDoc = statementDoc === '' && schema ? docOf(schema.parent.parent) : ''
    const modifiers = isExported(alias) ? 'export ' : ''
    const declaration = isInterface
      ? `${modifiers}interface ${alias.name.text} ${text}`
      : `${modifiers}type ${alias.name.text} = ${text}`
    edits.push({ start: alias.getStart(file), end: alias.end, text: `${schemaDoc}${declaration}` })
  }
  if (edits.length === 0) return undefined

  const bound = boundIn(file)
  const imports: string[] = []
  const written = uses.map((named) => {
    if (named.module === module) return named.name
    const origin = `${named.module}#${named.name}`
    const existing = [...bound].find(([, from]) => from === origin)
    if (existing) return existing[0]
    let name = named.name
    for (let at = 1; bound.has(name); at += 1) name = `${named.name}_${at}`
    bound.set(name, origin)
    const path = posix.relative(posix.dirname(module), named.module)
    const alias = name === named.name ? name : `${named.name} as ${name}`
    imports.push(`import type { ${alias} } from '${path.startsWith('.') ? path : `./${path}`}.ts'\n`)
    return name
  })

  let { text } = file
  const lastImport = file.statements.findLast(isImportDeclaration)
  edits.push({ start: lastImport?.end ?? 0, end: lastImport?.end ?? 0, text: `\n${imports.join('')}` })
  for (const edit of edits.toSorted((a, b) => b.start - a.start)) {
    // oxlint-disable-next-line no-control-regex -- the placeholders of names are written between NULs.
    const filled = edit.text.replaceAll(/\u0000(?<at>\d+)\u0000/gu, (_, at: string) => written[Number(at)]!)
    text = `${text.slice(0, edit.start)}${filled}${text.slice(edit.end)}`
  }
  return text
}

/* WHAT THE ENTRIES REACH OF THE EMITTED DECLARATIONS. */

interface Binding {
  /** The statement, and in it the one specifier that binds the name. */
  statement: Statement
  specifier?: Node
  /** A module of ours; `undefined` for a local name. */
  from?: string
  name: string
}

interface Declarations {
  file: SourceFile
  declared: Map<string, Statement[]>
  imported: Map<string, Binding & { isPackage?: string }>
  exported: Map<string, Binding>
  stars: { statement: Statement; from: string }[]
  kept: Set<Node>
}

const joined = (module: string, specifier: string): string =>
  posix.join(posix.dirname(module), specifier).replace(/\.(?:ts|js)$/u, '')

function indexed(module: string, file: SourceFile): Declarations {
  const found: Declarations = {
    file,
    declared: new Map(),
    imported: new Map(),
    exported: new Map(),
    stars: [],
    kept: new Set(),
  }
  const declare = (name: string, statement: Statement) => {
    found.declared.set(name, [...(found.declared.get(name) ?? []), statement])
    if (isExported(statement)) found.exported.set(name, { statement, name })
  }
  for (const statement of file.statements) {
    if (isImportDeclaration(statement) && isStringLiteral(statement.moduleSpecifier)) {
      const specifier = statement.moduleSpecifier.text
      const bind = (local: string, name: string, node?: Node) =>
        found.imported.set(local, {
          statement,
          specifier: node,
          name,
          ...(specifier.startsWith('.') ? { from: joined(module, specifier) } : { isPackage: specifier }),
        })
      const { name, namedBindings } = statement.importClause ?? {}
      if (name) bind(name.text, 'default')
      if (namedBindings && isNamespaceImport(namedBindings)) bind(namedBindings.name.text, '*')
      if (namedBindings && isNamedImports(namedBindings)) {
        for (const spec of namedBindings.elements) {
          bind(spec.name.text, (spec.propertyName ?? spec.name).getText(file), spec)
        }
      }
    } else if (isExportDeclaration(statement)) {
      const specifier = statement.moduleSpecifier
      const from = specifier && isStringLiteral(specifier) ? joined(module, specifier.text) : undefined
      const clause = statement.exportClause
      if (!clause) found.stars.push({ statement, from: from! })
      else if (isNamedExports(clause)) {
        for (const spec of clause.elements) {
          const name = (spec.propertyName ?? spec.name).getText(file)
          found.exported.set(spec.name.getText(file), { statement, specifier: spec, from, name })
        }
      }
    } else if (isVariableStatement(statement)) {
      for (const { name } of statement.declarationList.declarations) declare(name.getText(file), statement)
    } else if ('name' in statement && statement.name) {
      declare((statement.name as Node).getText(file), statement)
    }
  }
  return found
}

const leftmost = (name: Node): Node =>
  isQualifiedName(name) ? leftmost(name.left) : isPropertyAccessExpression(name) ? leftmost(name.expression) : name

/** The names a declaration leans on; `import('./x.ts').Y` as a module and a name. */
function referencesOf(statement: Node): { name: string; from?: string }[] {
  const found: { name: string; from?: string }[] = []
  function visit(node: Node): void {
    let name: Node | undefined
    if (isTypeReferenceNode(node)) name = node.typeName
    else if (isTypeQueryNode(node)) name = node.exprName
    else if (isExpressionWithTypeArguments(node) || isComputedPropertyName(node)) name = node.expression
    else if (isImportTypeNode(node) && node.qualifier && isLiteralTypeNode(node.argument)) {
      const { literal } = node.argument
      if (isStringLiteral(literal)) found.push({ name: leftmost(node.qualifier).getText(), from: literal.text })
    }
    if (name) found.push({ name: leftmost(name).getText() })
    for (const child of children(node)) visit(child)
  }
  visit(statement)
  return found
}

/** Marks in `kept` what the exports of the entries need. */
function reach(modules: Map<string, Declarations>, entries: readonly string[]): void {
  const seen = new Set<string>()

  const zodReached = (module: string, name: string): Error =>
    new Error(
      `src/${module}.ts: an entry reaches zod through \`${name}\`: is a schema exported, or a type not written out?`,
    )

  const at = (module: string): Declarations => {
    const found = modules.get(module)
    if (!found) throw new Error(`no declarations of ${module}`)
    return found
  }

  function exportOf(module: string, name: string): void {
    const { exported, stars, kept } = at(module)
    const binding = exported.get(name)
    if (binding) {
      kept.add(binding.statement)
      if (binding.specifier) {
        kept.add(binding.specifier)
        if (binding.from === undefined) need(module, binding.name)
        else exportOf(binding.from, binding.name)
      } else {
        need(module, binding.name)
      }
      return
    }
    for (const star of stars) {
      if (hasExport(star.from, name)) {
        kept.add(star.statement)
        exportOf(star.from, name)
      }
    }
  }

  function hasExport(module: string, name: string): boolean {
    const { exported, stars } = at(module)
    return exported.has(name) || stars.some((star) => hasExport(star.from, name))
  }

  function need(module: string, name: string): void {
    const key = `${module}#${name}`
    if (seen.has(key)) return
    seen.add(key)
    const { declared, imported, kept } = at(module)
    for (const statement of declared.get(name) ?? []) {
      kept.add(statement)
      for (const reference of referencesOf(statement)) {
        if (reference.from === undefined) need(module, reference.name)
        else if (reference.from.startsWith('.')) exportOf(joined(module, reference.from), reference.name)
        else if (ZOD.test(reference.from)) throw zodReached(module, name)
      }
    }
    const binding = imported.get(name)
    if (!binding || declared.has(name)) return
    if (binding.isPackage !== undefined && ZOD.test(binding.isPackage)) throw zodReached(module, name)
    kept.add(binding.statement)
    if (binding.specifier) kept.add(binding.specifier)
    if (binding.from !== undefined) exportOf(binding.from, binding.name)
  }

  function everyExport(module: string): void {
    const { exported, stars, kept } = at(module)
    for (const name of exported.keys()) exportOf(module, name)
    for (const star of stars) {
      kept.add(star.statement)
      everyExport(star.from)
    }
  }

  for (const entry of entries) everyExport(entry)
}

/** The names a module needs as values, not only as types: what its classes extend and what it exports by itself. */
function valuesOf({ file, kept }: Declarations): Set<string> {
  const values = new Set<string>()
  for (const statement of file.statements) {
    if (!kept.has(statement)) continue
    if (isClassDeclaration(statement)) {
      for (const clause of statement.heritageClauses ?? []) {
        if (clause.token !== SyntaxKind.ExtendsKeyword) continue
        for (const type of clause.types) {
          if (isExpressionWithTypeArguments(type)) values.add(leftmost(type.expression).getText(file))
        }
      }
    } else if (isExportDeclaration(statement) && !statement.moduleSpecifier && !statement.isTypeOnly) {
      if (!statement.exportClause || !isNamedExports(statement.exportClause)) continue
      for (const spec of statement.exportClause.elements) {
        if (!spec.isTypeOnly) values.add((spec.propertyName ?? spec.name).getText(file))
      }
    }
  }
  return values
}

/** A declaration file of what is kept, or `undefined` when nothing is. */
function printed(module: string, found: Declarations): string | undefined {
  const { file, kept } = found
  const values = valuesOf(found)
  const parts: string[] = []
  let isModule = false
  let hasPrivate = false
  for (const statement of file.statements) {
    if (!kept.has(statement)) continue
    if (isImportDeclaration(statement)) {
      const { name, namedBindings } = statement.importClause ?? {}
      const named =
        namedBindings && isNamedImports(namedBindings) ? namedBindings.elements.filter((spec) => kept.has(spec)) : []
      const locals = [
        name?.text,
        namedBindings && isNamespaceImport(namedBindings) ? namedBindings.name.text : undefined,
        ...named.map((spec) => spec.name.text),
      ]
      const listed = named.map((spec) => {
        const imported = spec.propertyName?.getText(file)
        return imported ? `${imported} as ${spec.name.text}` : spec.name.text
      })
      const bindings = [
        name?.text,
        namedBindings && isNamespaceImport(namedBindings) ? `* as ${namedBindings.name.text}` : undefined,
        listed.length > 0 ? `{ ${listed.join(', ')} }` : undefined,
      ].filter(Boolean)
      const type = locals.some((local) => local !== undefined && values.has(local)) ? '' : 'type '
      parts.push(`import ${type}${bindings.join(', ')} from ${statement.moduleSpecifier.getText(file)}`)
    } else if (isExportDeclaration(statement) && statement.exportClause && isNamedExports(statement.exportClause)) {
      const listed = statement.exportClause.elements.filter((spec) => kept.has(spec)).map((spec) => spec.getText(file))
      if (listed.length === 0) continue
      const from = statement.moduleSpecifier ? ` from ${statement.moduleSpecifier.getText(file)}` : ''
      parts.push(`export ${statement.isTypeOnly ? 'type ' : ''}{ ${listed.join(', ')} }${from}`)
    } else {
      parts.push(file.text.slice(statement.pos, statement.end).replace(/^\n+/u, ''))
      if (!isExportDeclaration(statement)) hasPrivate ||= !isExported(statement)
    }
    isModule ||= isImportDeclaration(statement) || isExportDeclaration(statement) || isExported(statement)
  }
  if (parts.length === 0) return undefined
  if (hasPrivate || !isModule) {
    parts.push(
      '// oxlint-disable-next-line unicorn/require-module-specifiers -- else a declaration file exports all it declares.',
      'export {}',
    )
  }
  /* `.js` is what every way of resolving reads as the declaration beside it. */
  const body = parts
    .join('\n')
    .replaceAll(/(?<lead>\bfrom\s+|\bimport\()(?<quote>['"])(?<path>\.\.?\/[^'"]+)\.ts\k<quote>/gu, '$1$2$3.js$2')
  return `// Generated by \`bun run types\` from src/${module}.ts: do not edit.\n${body}\n`
}

/* THE WHOLE. */

interface Entry {
  name: string
  module: string
}

async function entriesOf(): Promise<Entry[]> {
  const { exports } = (await Bun.file(join(ROOT, 'package.json')).json()) as {
    exports: Record<string, string | { types?: string; default: string }>
  }
  return Object.entries(exports).map(([name, target]) => {
    const source = typeof target === 'string' ? target : target.default
    const module = moduleOf(join(ROOT, source))
    const types = `./types/${module}.d.ts`
    if (typeof target === 'string' || target.types !== types) {
      throw new Error(`package.json: exports['${name}'] has to be { "types": "${types}", "default": "${source}" }`)
    }
    return { name, module }
  })
}

const refuse = (diagnostics: readonly { fileName?: string; text: string }[]): string =>
  diagnostics
    .slice(0, 10)
    .map(({ fileName, text }) => `  ${fileName ? relative(ROOT, fileName) : ''}: ${text}`)
    .join('\n')

async function formatted(path: string, text: string): Promise<string> {
  const formatter = Bun.spawn([process.execPath, 'fmt', '--no-script', '--stdin-filepath', path], {
    cwd: ROOT,
    stdin: new Response(text),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, error, code] = await Promise.all([
    new Response(formatter.stdout).text(),
    new Response(formatter.stderr).text(),
    formatter.exited,
  ])
  if (code !== 0) throw new Error(`bun fmt of ${relative(ROOT, path)}: ${error}`)
  return out
}

/** `types/` as the sources give it now: the text of each file by its path under the folder. */
async function generate(): Promise<Map<string, string>> {
  const entries = await entriesOf()
  const roots = entries.map(({ module }) => join(SRC, `${module}.ts`))
  const rewritten = new Map<string, string>()
  let options: CompilerOptions
  let sources: string[]

  {
    await using api = new API({ cwd: ROOT })
    ;({ options } = await api.parseConfigFile(join(ROOT, 'tsconfig.json')))
    /* With it `a?: string` and `a?: string | undefined` are two types, and each is written as it is. */
    const program = await api.createProgram(roots, { ...options, exactOptionalPropertyTypes: true })
    const { checker } = program.getProject()
    sources = (await program.getSourceFileNames()).filter(inSources)
    const files: SourceFile[] = []
    for (const source of sources) files.push((await program.getSourceFile(source))!)
    const names = await namesOf(checker, files)
    for (const file of files) {
      const text = await rewrite(checker, names, file)
      if (text !== undefined) rewritten.set(file.fileName, text)
    }
  }

  await using api = new API({
    cwd: ROOT,
    fs: {
      readFile: (path) => rewritten.get(path) ?? serverFS.useOS,
      directoryExists: serverFS.useOS,
      fileExists: serverFS.useOS,
      getAccessibleEntries: serverFS.useOS,
      realpath: serverFS.useOS,
      stat: serverFS.useOS,
      writeFile: serverFS.useOS,
      removeFile: serverFS.useOS,
    },
  })
  const program = await api.createProgram(roots, {
    ...options,
    noEmit: false,
    declaration: true,
    emitDeclarationOnly: true,
    rootDir: SRC,
    outDir: OUT,
  })
  const wrong = [...(await program.getSyntacticDiagnostics()), ...(await program.getSemanticDiagnostics())]
  if (wrong.length > 0) {
    await using original = new API({ cwd: ROOT })
    const before = await (await original.createProgram(roots, options)).getSemanticDiagnostics()
    if (before.length > 0) throw new Error(`src does not compile, types/ is left as it is:\n${refuse(before)}`)
    throw new Error(`the types written out do not fit the sources:\n${refuse(wrong)}`)
  }
  const { outputFiles, diagnostics } = await program.getDeclarationEmit(sources)
  if (diagnostics.length > 0) throw new Error(`declarations cannot be written:\n${refuse(diagnostics)}`)

  const modules = new Map<string, Declarations>()
  const leases: AsyncDisposable[] = []
  for (const [path, { text }] of outputFiles) {
    const module = relative(OUT, path).replace(/\.d\.ts$/u, '')
    const parsed = await api.createSourceFile(path, text)
    leases.push(parsed)
    modules.set(module, indexed(module, parsed.sourceFile))
  }
  reach(
    modules,
    entries.map(({ module }) => module),
  )

  const files = [...modules]
    .toSorted(([a], [b]) => (a < b ? -1 : 1))
    .flatMap(([module, found]) => {
      const text = printed(module, found)
      return text === undefined ? [] : [{ path: `${module}.d.ts`, text }]
    })
  for (const lease of leases) await lease[Symbol.asyncDispose]()

  /* A process of the formatter to a file: as many at once as there are processors, not all of them. */
  const done = new Map<string, string>()
  for (let at = 0; at < files.length; at += navigator.hardwareConcurrency) {
    const batch = files.slice(at, at + navigator.hardwareConcurrency)
    const texts = await Promise.all(batch.map(({ path, text }) => formatted(join(OUT, path), text)))
    for (const [place, { path }] of batch.entries()) done.set(path, texts[place]!)
  }
  return done
}

async function onDisk(): Promise<Map<string, string>> {
  const found = new Map<string, string>()
  const names = await readdir(OUT, { recursive: true }).catch(() => [])
  for (const name of names.toSorted((a, b) => a.localeCompare(b))) {
    if (name.endsWith('.d.ts')) found.set(name, await Bun.file(join(OUT, name)).text())
  }
  return found
}

async function main(isCheck: boolean): Promise<void> {
  const started = performance.now()
  const fresh = await generate()
  const old = await onDisk()
  const changed = [...fresh].filter(([path, text]) => old.get(path) !== text).map(([path]) => path)
  const gone = [...old.keys()].filter((path) => !fresh.has(path))
  const bytes = [...fresh.values()].reduce((sum, text) => sum + Buffer.byteLength(text), 0)
  const seconds = ((performance.now() - started) / 1000).toFixed(1)
  const told = `${fresh.size} files, ${Math.round(bytes / 1024)} kB, ${seconds} s`

  if (isCheck) {
    if (changed.length + gone.length === 0) {
      console.log(`types/ is up to date: ${told}`)
      return
    }
    const stale = [...changed, ...gone].toSorted().map((path) => `  types/${path}`)
    console.error(`types/ is stale, run \`bun run types\`:\n${stale.join('\n')}`)
    process.exitCode = 1
    return
  }
  for (const path of changed) {
    await mkdir(dirname(join(OUT, path)), { recursive: true })
    await Bun.write(join(OUT, path), fresh.get(path)!)
  }
  for (const path of gone) await rm(join(OUT, path))
  console.log(`types/ written: ${told}; ${changed.length} changed, ${gone.length} removed`)
}

if (import.meta.main) await main(process.argv.includes('--check'))
