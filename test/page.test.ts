import { afterEach, expect, test } from 'bun:test'
import { join } from 'node:path'

import { AmoError, type Cached, createAmo } from '../src/index.ts'
import { createOAuth } from '../src/oauth/index.ts'
import * as page from '../src/page/index.ts'
import { type AccountOptions, type AmoHandler, createAmoHandler } from '../src/test/index.ts'
import type { Pair } from './zod-twin.ts'

/* THE CLIENT IN AMO'S OWN PAGE: no key, no Node, and little weight. */

const ORIGIN = 'https://example.amocrm.ru'
const refused = async (work: Promise<unknown>): Promise<AmoError> => {
  const error: unknown = await work.then(
    () => new Error('it was not refused'),
    (reason: unknown) => reason,
  )
  if (!(error instanceof AmoError)) throw error
  return error
}

interface Sent {
  url: string
  headers: Headers
}
const sent: Sent[] = []
afterEach(() => void (sent.length = 0))

function open(seed: AccountOptions = {}, options: page.PageOptions = {}): { amo: page.PageAmo; server: AmoHandler } {
  const server = createAmoHandler({ page: true, ...seed })
  const amo = page.createPage({
    origin: ORIGIN,
    async fetch(url, init) {
      sent.push({ url, headers: new Headers(init.headers) })
      const answer = await server.handle(new Request(url, init))
      if (!answer) throw new Error(`no such address: ${url}`)
      return answer
    },
    ...options,
  })
  return { amo, server }
}

test('the employee asks with his cookies: no key is sent, and amo sees its own page', async () => {
  const { amo } = open({ leads: [{ id: 1001, name: 'Deal' }], users: [{ id: 7, name: 'Employee' }] })
  expect(await page.leads(amo).get(1001)).toMatchObject({ name: 'Deal' })
  expect(await page.directory(amo).person(7)).toMatchObject({ name: 'Employee' })
  for (const { headers } of sent) {
    expect(headers.get('authorization')).toBeNull()
    expect(headers.get('x-requested-with')).toBe('XMLHttpRequest')
  }
  expect(sent).toHaveLength(2)
})

test('sections of one page share one memory and one queue, whatever the manners', async () => {
  const { amo } = open()
  await Promise.all([page.directory(amo).pipelines(), page.directory(amo.with({ attempts: 1 })).pipelines()])
  expect(sent).toHaveLength(1)
})

test('one deadline ends the questions of a client, and not those the others wait for', async () => {
  const { amo, server } = open()
  server.trap('hang', { times: 1 })
  const hurried = amo.with({ signal: AbortSignal.timeout(30) })
  expect(
    await page
      .leads(hurried)
      .get(1)
      .catch((error: Error) => error.name),
  ).toBe('TimeoutError')
  expect(await page.leads(amo).get(1)).toBeNull()
})

test('nothing is written until writes are on, and an ended session is unauthorized', async () => {
  const { amo } = open({ leads: [{ id: 1001 }] })
  expect((await refused(page.leads(amo).update(1001, { price: 1 }))).kind).toBe('writes_off')
  const { amo: writing, server } = open({ leads: [{ id: 1001 }] }, { writes: 'on' })
  await page.leads(writing).update(1001, { price: 5 })
  expect(server.world.leads.get(1001)?.price).toBe(5)
  const { amo: ended } = open({ page: false })
  expect((await refused(page.leads(ended).get(1001))).kind).toBe('unauthorized')
})

test('a fresh token of the page proves itself to the server of the integration; a key is given none', async () => {
  const { amo, server } = open()
  const { clientId, clientSecret, redirectUri } = server.signIn
  const token = await page.disposableToken(amo, clientId)
  const claims = await createOAuth({ clientId, clientSecret, redirectUri }).readPageToken(token)
  expect(claims).toMatchObject({ client_uuid: clientId, account_id: server.world.account.id })
  expect((await refused(page.disposableToken(amo, 'another'))).faults).toMatchObject([{ path: 'client_uuid' }])
  const keyed = createAmo({
    origin: ORIGIN,
    tokens: { get: () => 'key' },
    fetch: async (url, init) => (await server.handle(new Request(url, init))) ?? new Response('', { status: 599 }),
  })
  const asked = keyed.transport.send('GET /ajax/v2/integrations/{uuid}/disposable_token', { path: { uuid: clientId } })
  expect((await refused(asked)).faults).toMatchObject([{ path: 'headers' }])
})

/* DRIVE FROM THE PAGE: another host, which takes a token the page is given, in a header of its own. */

const DRIVE: AccountOptions = { account: { drive_url: 'https://drive.amocrm.ru' } }
const DEAL: AccountOptions = { ...DRIVE, leads: [{ id: 1001 }], drive: { max_part_size: 4 } }
const ten = () => new TextEncoder().encode('0123456789')
const asked = (path: string) => sent.filter(({ url }) => new URL(url).pathname.startsWith(path))

test('Drive takes the token the page was given: one for the page, never with a part or a link of a file', async () => {
  const { amo, server } = open(DEAL, { writes: 'on' })
  const file = await page.files(amo).upload(ten(), { file_name: 'a.txt' })
  await page.files(amo).of('leads', 1001).attach([file.uuid])
  const again = page.files(amo.with({ attempts: 1 }))
  expect(await again.get(file.uuid)).toMatchObject({ name: 'a' })
  expect(await (await again.download(file))?.text()).toBe('0123456789')
  expect(await again.count()).toBe(1)

  expect(asked('/ajax/v4/files/issue_token')).toHaveLength(1)
  const tokens = new Set(asked('/v1.0/').map(({ headers }) => headers.get('x-auth-token')))
  expect([...tokens]).toEqual([...server.world.drive.pageTokens.keys()])
  for (const { headers } of asked('/v1.0/')) {
    /* A browser lets a request to Drive carry no such header. */
    expect(headers.get('x-requested-with')).toBeNull()
    expect(headers.get('authorization')).toBeNull()
  }
  for (const { headers } of [...asked('/upload/'), ...asked('/download/')]) {
    expect([headers.get('x-auth-token'), headers.get('x-requested-with')]).toEqual([null, null])
  }
  /* A part that calls itself text goes without a question of the browser before it. */
  expect(new Set(asked('/upload/').map(({ headers }) => headers.get('content-type')))).toEqual(new Set(['text/plain']))
  /* The card files are the API: cookies, and what amo sees of its own page. */
  for (const { headers } of asked('/api/v4/leads/1001/files')) {
    expect([headers.get('x-requested-with'), headers.get('x-auth-token')]).toEqual(['XMLHttpRequest', null])
  }
})

test('a token that has died is asked anew, once for all who met it, and the request goes again', async () => {
  const { amo, server } = open({ ...DRIVE, drive: { files: [{ name: 'a.txt' }] } })
  expect(await page.files(amo).count()).toBe(1)
  server.world.drive.pageTokens.clear()
  const counts = await Promise.all([1, 2, 3].map(() => page.files(amo).count()))
  expect(counts).toEqual([1, 1, 1])
  expect(asked('/ajax/v4/files/issue_token')).toHaveLength(2)
})

test('a new token refused as well is unauthorized: it is not asked for again and again', async () => {
  const { amo, server } = open({ ...DRIVE, drive: { files: [{ name: 'a.txt' }] } })
  /* Every token is dead the moment it is given. */
  server.world.drive.pageTokens.set = () => server.world.drive.pageTokens
  const refusal = await refused(page.files(amo).count())
  expect(refusal.kind).toBe('unauthorized')
  expect(asked('/ajax/v4/files/issue_token')).toHaveLength(2)
  expect(asked('/v1.0/files/count')).toHaveLength(2)
})

test('a token that could not be had is not remembered', async () => {
  const { amo, server } = open({ ...DRIVE, drive: { files: [{ name: 'a.txt' }] } })
  server.trap('invalid_scope', { on: 'POST /ajax/v4/files/issue_token', times: 1 })
  expect((await refused(page.files(amo).count())).kind).toBe('forbidden')
  expect(await page.files(amo).count()).toBe(1)
})

test('what the page shares is asked with its own manners, not with those of whoever came first', async () => {
  const { amo, server } = open({ ...DRIVE, drive: { files: [{ name: 'a.txt' }] } })
  /* A background job, which gives up at once, is the first to need the dictionaries and the token of Drive. */
  const job = amo.with({ attempts: 1, priority: 'low' })
  await page.directory(job).account()
  await page.files(job).count()
  server.trap('unavailable', { on: 'GET /api/v4/leads/pipelines', times: 1 })
  expect(await page.directory(amo).pipelines()).not.toEqual([])
  server.world.drive.pageTokens.clear()
  server.trap('unavailable', { on: 'POST /ajax/v4/files/issue_token', times: 1 })
  expect(await page.files(amo).count()).toBe(1)
})

test('what a page remembers is kept where it is told, for the next page to find', async () => {
  const remembered = new Map<string, Cached>()
  const cache = {
    get: (key: string) => remembered.get(key),
    set: (key: string, entry: Cached) => void remembered.set(key, entry),
  }
  await page.directory(open({}, { cache }).amo).pipelines()
  await page.directory(open({}, { cache }).amo).pipelines()
  expect(sent).toHaveLength(1)
})

test('two additions to one field of a card wait for each other, whoever makes them', async () => {
  const marks = { id: 501, name: 'Marks', type: 'multiselect', enums: [1, 2].map((id) => ({ id, value: `${id}` })) }
  const { amo, server } = open({ fields: { leads: [marks] }, leads: [{ id: 1001 }] }, { writes: 'on' })
  await Promise.all([
    page.leads(amo).addValues(1001, { 501: [{ enum_id: 1 }] }),
    page.leads(amo.with({ attempts: 2 })).addValues(1001, { 501: [{ enum_id: 2 }] }),
  ])
  expect(server.world.leads.get(1001)?.custom_fields_values?.[0]?.values).toHaveLength(2)
})

test('while buyers are off their tags and notes are switched off, not empty', async () => {
  const { amo } = open()
  for (const pages of [page.tags(amo, 'customers').pages(), page.notes(amo, 'customers').pages()])
    expect((await refused(Array.fromAsync<unknown>(pages))).kind).toBe('switched_off')
})

/* The share of all of the page, what amo's own requests take included. */
test('a page without a budget of its own sends no more than seven requests a second', async () => {
  const { amo } = open()
  const started = performance.now()
  await Promise.all(Array.from({ length: 8 }, () => page.account(amo).get()))
  expect(performance.now() - started).toBeGreaterThan(900)
})

test('an employee needs no right of an integration, reads with writes off, and stops at the quota', async () => {
  const full: AccountOptions = {
    ...DRIVE,
    leads: [{ id: 1001 }],
    drive: { limit: 3, files: [{ name: 'a.txt', content: 'abcd' }] },
  }
  const { amo } = open(full)
  expect(await page.files(amo).of('leads', 1001).all()).toEqual([])
  expect(await page.files(amo).quota()).toEqual({ limit: 3, used: 4 })
  expect((await refused(page.files(amo).upload(ten(), { file_name: 'b.txt' }))).kind).toBe('writes_off')
  const { amo: writing } = open(full, { writes: 'on' })
  expect((await refused(page.files(writing).upload(ten(), { file_name: 'b.txt' }))).kind).toBe('over_plan')
})

/** What a widget pays for a section, everything it stands on included. */
async function weigh(code: string): Promise<{ text: string; kb: number }> {
  const names = [...new Set(code.match(/[a-z]\w+(?=\()/gu))].join(', ')
  const entry = `${import.meta.dir}/page-of-${Bun.hash(code)}.ts`
  const built = await Bun.build({
    entrypoints: [entry],
    files: { [entry]: `import { ${names} } from '../src/page/index.ts'\nglobalThis.asked = ${code}\n` },
    minify: true,
    target: 'browser',
    conditions: ['browser'],
  })
  const text = (await built.outputs[0]?.text()) ?? ''
  return { text, kb: Bun.gzipSync(text, { level: 9 }).length / 1024 }
}

test('a section weighs little, and the checks of answers come without zod', async () => {
  const stem = await weigh('createPage()')
  expect(stem.kb).toBeWithin(1, 8.5)
  expect((await weigh('directory(createPage())')).kb).toBeLessThan(13.5)
  expect((await weigh('tasks(createPage())')).kb).toBeLessThan(13)
  expect((await weigh('leads(createPage())')).kb).toBeLessThan(25.5)
  expect((await weigh('files(createPage())')).kb).toBeLessThan(18.5)
})

/* Newer than the oldest browsers amo's employees have (Chrome 109, Safari 16.4), or nothing of a browser at all. */
const MISSING = [
  'node:',
  'Buffer',
  'withResolvers',
  'toSorted',
  'toReversed',
  'toSpliced',
  'toWellFormed',
  'groupBy',
  'AbortSignal.any',
  'fromAsync',
  'URL.parse',
  'URL.canParse',
]

test('nothing in it is newer than the browsers of a widget', async () => {
  const sections = Object.entries(page)
    .filter(([name, value]) => typeof value === 'function' && !/^(?:createPage|AmoError|isAmoError)$/u.test(name))
    .map(([name]) => `${name}(createPage(), 'leads')`)
  const { text } = await weigh(`[${sections.join(', ')}]`)
  expect(text.length).toBeGreaterThan(50_000)
  /* A whole word: `ArrayBuffer` is of every browser, Node's `Buffer` of none. */
  const found = (name: string) => new RegExp(`(?<![A-Za-z])${name.replaceAll('.', String.raw`\.`)}`, 'u').test(text)
  expect(MISSING.filter(found)).toEqual([])
})

/* THE SUBSTITUTE OF ZOD AGAINST ZOD ITSELF, over every schema the library makes when it is loaded: the same results, the
   same codes of faults at the same places. The suite of a page asks what the library asks; this asks what nobody has yet. */

async function bothZods(): Promise<Pair[]> {
  const src = join(import.meta.dir, '../src')
  const sources = [...new Bun.Glob('**/*.ts').scanSync(src)]
    .filter((file) => file !== 'cli/index.ts' && !file.startsWith('page/zod'))
    .toSorted()
  const entry = join(import.meta.dir, 'both-zods.ts')
  const built = await Bun.build({
    entrypoints: [entry],
    files: {
      [entry]: [
        ...sources.map((file, place) => `import * as m${place} from '../src/${file}'`),
        `export const all = [${sources.map((_, place) => `m${place}`).join(', ')}]`,
        `export { pairs } from './zod-twin.ts'`,
      ].join('\n'),
    },
    target: 'bun',
    plugins: [
      {
        name: 'both zods',
        setup: (build) =>
          void build.onResolve({ filter: /^#zod$/u }, () => ({ path: join(import.meta.dir, 'zod-twin.ts') })),
      },
    ],
  })
  const address = URL.createObjectURL(new Blob([await built.outputs[0]!.text()], { type: 'text/javascript' }))
  const { pairs }: { pairs: Pair[] } = await import(address)
  URL.revokeObjectURL(address)
  /* The same schema is met more than once. */
  return [...new Map(pairs.map((one) => [one.real, one])).values()]
}

/* Odd wherever they are put. */
const ODD: readonly unknown[] = [
  undefined,
  null,
  '',
  ' ',
  'a',
  '5',
  'x'.repeat(300),
  0,
  -1,
  1,
  2.5,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  2 ** 53,
  true,
  false,
  [],
  {},
  [1],
  [''],
  [null],
  [[]],
  { a: 1 },
  { id: 5 },
  [{ status: 5 }],
  'https://example.com',
  ' https://example.com\n',
  'https:/example.com',
  'add_catalog_5',
  'ffffffff-ffff-ffff-ffff-ffffffffffff',
  '6F9619FF-8B86-D011-B42D-00CF4FC964FF',
  '2026-02-30',
  '2024-02-29',
  new Map([[1, 2]]),
  JSON.parse('{"__proto__":{"id":5},"id":5}'),
]

/** What zod says of its own schema, as far as values are made from it. */
interface Def {
  type: string
  values?: unknown[]
  entries?: Record<string, unknown>
  shape?: Record<string, Schema>
  element?: Schema
  items?: Schema[]
  options?: Schema[]
  innerType?: Schema
  in?: Schema
  out?: Schema
  keyType?: Schema
  valueType?: Schema
}
interface Schema {
  _zod: { def: Def; bag: { minimum?: number; maximum?: number } }
}

/** Values near the shape of a schema: mostly of it, with a part here and there that is odd, extra or missing. The same
 *  ones on every run. */
function generator() {
  let seed = 1
  const random = (): number => (seed = (seed * 1_664_525 + 1_013_904_223) >>> 0) / 4_294_967_296
  const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!

  function near(schema: Schema, depth = 0): unknown {
    const { def, bag } = schema._zod
    const inside = (one: Schema) => near(one, depth + 1)
    if (depth > 6 || random() < 0.06) return pick(ODD)
    switch (def.type) {
      case 'string':
        return random() < 0.5
          ? pick(ODD)
          : 'x'.repeat(pick([bag.minimum ?? 0, bag.maximum ?? 4, (bag.maximum ?? 4) + 1]))
      case 'number':
        return pick([bag.minimum ?? 0, bag.maximum ?? 9, 0, 1, 5, -1, 142, 2.5, 2 ** 53])
      case 'boolean':
        return random() < 0.5
      case 'literal':
        return pick(def.values!)
      case 'enum':
        return pick(Object.values(def.entries!))
      case 'optional':
      case 'nullable':
      case 'default':
      case 'catch':
      case 'readonly':
      case 'nonoptional':
        return random() < 0.2 ? pick([undefined, null]) : near(def.innerType!, depth)
      case 'pipe':
        return near(def.in!._zod.def.type === 'transform' ? def.out! : def.in!, depth)
      case 'array':
        return Array.from({ length: pick([0, 1, 1, 2, 3, 30]) }, () => inside(def.element!))
      case 'tuple':
        return def.items!.map(inside)
      case 'record':
        return Object.fromEntries(
          Array.from({ length: pick([0, 1, 2]) }, (_, at) => [`k${at}`, inside(def.valueType!)]),
        )
      case 'union':
        return near(pick(def.options!), depth)
      case 'object': {
        const made: Record<string, unknown> = {}
        for (const [key, field] of Object.entries(def.shape!)) if (random() < 0.85) made[key] = inside(field)
        if (random() < 0.1) made[pick(['zzz', 'extra', 'id'])] = pick(ODD)
        return made
      }
      default:
        return pick(ODD)
    }
  }
  return near
}

const COMPOSITE = new Set('object array tuple record union pipe optional nullable default catch readonly'.split(' '))

const answerOf = (schema: Pair['light'], value: unknown): unknown => {
  try {
    const { success, data, error } = schema.safeParse(value)
    return success
      ? { data }
      : { faults: error!.issues.map(({ path, code, keys = [] }) => `${path.join('.')} ${code} ${keys.join()}`) }
  } catch (thrown) {
    return { thrown: String(thrown) }
  }
}

test('the substitute of zod answers as zod does, over every schema of the library', async () => {
  const pairs = await bothZods()
  expect(pairs.length).toBeGreaterThan(2000)
  const near = generator()
  const different: unknown[] = []
  for (const { real, light } of pairs) {
    const values = COMPOSITE.has(real.def.type)
      ? [...ODD, ...Array.from({ length: 40 }, () => near(real as unknown as Schema))]
      : ODD
    for (const value of values) {
      const [zod, substitute] = [answerOf(real, value), answerOf(light, value)]
      if (!Bun.deepEquals(zod, substitute, true)) different.push({ schema: real.def.type, value, zod, substitute })
      if (different.length > 3) break
    }
    if (different.length > 3) break
  }
  expect(different).toEqual([])
}, 60_000)
