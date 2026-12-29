// `amo fields` run as a project runs it, against the test server: what stands in the written file, that a compiler and the
// client take it as it is, what `--check` says of each kind of change, and that a failure leaves the file alone.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdir, readdir, readlink, rm, symlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import type { WrittenField } from '../src/cli/file.ts'
import type { Amo } from '../src/index.ts'
import { type AmoServer, type Seed, type SeedField, type SeedPipeline, startAmo } from '../src/test/index.ts'
import { clientOf } from './support.ts'

const ROOT = join(import.meta.dir, '..')
/* Inside the package, so that a written file finds `@mttzzz/amo` as a project's file does. */
const WORK = join(ROOT, '.tmp', `cli-test-${process.pid}`)
const KEY = 'key-that-is-never-told'
const LONG = 'A name far too long for one line of any formatter, '.repeat(3)

interface Setup extends Seed {
  fields: { leads: SeedField[] }
  otherFields: Record<string, SeedField[]>
  pipelines: SeedPipeline[]
}

const options = (...values: [number, string][]) => values.map(([id, value]) => ({ id, value }))

/** A new copy for every test to change. Every id is given: nothing shifts when something is taken out. */
function setup(): Setup {
  const plain = (
    'text numeric checkbox date date_time birthday url textarea streetaddress smart_address legal_entity file monetary ' +
    'tracking_data chained_list price linked_entity items payer supplier multitext'
  ).split(' ')
  return {
    users: [{ id: 1, name: 'Somebody Personal', email: 'somebody@example.com' }],
    fields: {
      leads: [
        { id: 501, type: 'select', name: 'Source', enums: options([2, 'Call'], [1, 'Site']) },
        { id: 502, type: 'numeric', name: 'Budget', code: 'BUDGET' },
        { id: 503, type: 'multiselect', name: 'Tags', enums: options([11, 'Hot'], [12, "Won't \\ wait"]) },
        { id: 504, type: 'radiobutton', name: 'Size', enums: options([21, 'S'], [22, 'S']) },
        {
          id: 505,
          type: 'category',
          name: 'Kind',
          nested: [
            { id: 31, parent_id: null, value: 'Shoes', sort: 1 },
            { id: 32, parent_id: null, value: 'Bags', sort: 2 },
            { id: 33, parent_id: 32, value: 'Shoes', sort: 1 },
          ],
        },
        ...plain.map((type, place) => ({ id: 510 + place, type, name: `Of ${type}` })),
        { id: 540, type: 'text', name: 'Источник «лида» 🔥' },
        { id: 541, type: 'text', name: `Say "it's"` },
        { id: 542, type: 'text', name: '' },
        { id: 543, type: 'text', name: '__proto__' },
        { id: 544, type: 'text', name: 'Twin' },
        { id: 545, type: 'checkbox', name: 'Twin' },
        { id: 546, type: 'text', name: 'Twin #544' },
        { id: 547, type: 'text', name: 'Two\nlines' },
        { id: 548, type: 'select', name: LONG, enums: options([41, LONG]) },
      ],
    },
    catalogs: [
      { id: 7001, name: 'Goods' },
      { id: 7002, name: 'Stores' },
      { id: 7003, name: 'Stores' },
    ],
    /* Every list is given its fields: the ids amo would make up shift with whatever else is in the seed. */
    otherFields: {
      'catalog:7001': [{ id: 601, type: 'text', name: 'Colour' }],
      'catalog:7002': [],
      'catalog:7003': [],
    },
    pipelines: [
      {
        id: 100,
        name: 'Sales',
        _embedded: {
          statuses: [
            { id: 110, name: 'Incoming', type: 1 },
            { id: 111, name: 'New' },
            { id: 112, name: 'Talk' },
          ],
        },
      },
      {
        id: 200,
        name: 'Service',
        _embedded: {
          statuses: [
            { id: 210, name: 'Incoming', type: 1 },
            { id: 211, name: 'New' },
            { id: 212, name: 'New' },
          ],
        },
      },
    ],
    leads: [{ id: 10, pipeline_id: 100, status_id: 111 }],
  }
}

/** The same account with buyers switched on. */
function withBuyers(seed: Setup): Setup {
  seed.account = { customers_mode: 'segments' }
  seed.otherFields['customers'] = [{ id: 801, type: 'text', name: 'Tier' }]
  return seed
}

let server: AmoServer
beforeAll(async () => {
  await rm(WORK, { recursive: true, force: true })
  await mkdir(WORK, { recursive: true })
  server = await startAmo(setup())
})
afterAll(async () => {
  await server.close()
  await rm(WORK, { recursive: true, force: true })
})
beforeEach(() => server.reset(setup()))

async function run(
  command: readonly string[],
  env: Record<string, string> = {},
  input = '',
  shell: readonly string[] = [],
) {
  const child = Bun.spawn([...shell, process.execPath, ...command], {
    env: { ...process.env, AMO_ORIGIN: server.origin, AMO_KEY: KEY, ...env },
    stdin: new Blob([input]),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  return { code, out, err }
}

const CLI = join(ROOT, 'src/cli/index.ts')
const fields = (args: readonly string[], env?: Record<string, string>) => run([CLI, 'fields', ...args], env)

/** Writes the file of the account as it is now. Each has its own path: a module is loaded once. */
async function written(name: string): Promise<{ path: string; text: string }> {
  const path = join(WORK, name, 'fields.ts')
  await mkdir(join(WORK, name), { recursive: true })
  expect(await fields([path])).toEqual({ code: 0, out: `${path} is written\n`, err: '' })
  return { path, text: await Bun.file(path).text() }
}

/* What a project's code does with the file. */
const USAGE = `import type { Amo } from '@mttzzz/amo'

import { CATALOGS, FIELDS, PIPELINES } from './fields.ts'

export async function use(amo: Amo, id: number) {
  await amo.leads.update(id, {
    pipeline_id: PIPELINES['Sales'].id,
    status_id: PIPELINES['Sales'].stages['Talk'],
    fields: {
      [FIELDS.leads['Source'].id]: FIELDS.leads['Source'].options['Site'],
      [FIELDS.leads['Tags'].id]: [FIELDS.leads['Tags'].options['Hot'], FIELDS.leads['Tags'].options['Won\\'t \\\\ wait']],
      [FIELDS.leads['Kind'].id]: FIELDS.leads['Kind'].options['Shoes #33'],
      [FIELDS.leads['Twin #545'].id]: true,
    },
  })
  await amo.catalogs.elements(CATALOGS['Goods'].id).create({
    name: 'Boot',
    fields: { [CATALOGS['Goods'].fields['Colour'].id]: 'red' },
  })
  // @ts-expect-error a misspelt name
  return FIELDS.leads['Sourse']
}
`

describe('the written file', () => {
  test('compiles, and what it holds is written by the client, also after an option is renamed', async () => {
    const { path } = await written('used')
    const home = join(WORK, 'used')
    await Bun.write(join(home, 'usage.ts'), USAGE)
    await Bun.write(
      join(home, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          target: 'esnext',
          module: 'nodenext',
          allowImportingTsExtensions: true,
          types: [],
          skipLibCheck: true,
        },
        files: ['usage.ts', path],
      }),
    )
    expect(await run([join(ROOT, 'node_modules/typescript/bin/tsc'), '-p', home])).toMatchObject({ code: 0, out: '' })

    const { use }: { use: (amo: Amo, id: number) => Promise<unknown> } = await import(join(home, 'usage.ts'))
    const amo = clientOf({ origin: server.origin, tokens: { get: () => KEY } })
    await use(amo, 10)
    await amo.fields('leads').update(501, {
      enums: [
        { id: 1, value: 'Web' },
        { id: 2, value: 'Call' },
      ],
    })
    await use(amo, 10)
    const lead = server.world.leads.get(10)
    expect(lead?.status_id).toBe(112)
    expect(lead?.custom_fields_values?.find(({ field_id }) => field_id === 501)?.values).toMatchObject([{ enum_id: 1 }])
  }, 30_000)

  test('holds every type of field and every name as it was typed', async () => {
    const { path, text } = await written('names')
    const { FIELDS, CATALOGS, PIPELINES } = await import(path)
    const leads: Record<string, WrittenField> = FIELDS.leads
    const seeded = setup().fields.leads
    const own = Object.entries(leads).filter(([, field]) => field.id >= 500)
    expect(own.map(([, field]) => [field.id, field.type])).toEqual(seeded.map((field) => [field.id!, field.type!]))
    expect(own.map(([name]) => name).filter((name) => !name.startsWith('Of '))).toEqual([
      'Source',
      'Budget',
      'Tags',
      'Size',
      'Kind',
      'Источник «лида» 🔥',
      `Say "it's"`,
      '',
      '__proto__',
      'Twin #544 #544',
      'Twin #545',
      'Twin #544',
      'Two\nlines',
      LONG,
    ])
    expect(leads['Source']).toStrictEqual({
      id: 501,
      type: 'select',
      options: { Site: { enum_id: 1 }, Call: { enum_id: 2 } },
    })
    expect(Object.keys(leads['Source']!.options!)).toEqual(['Site', 'Call'])
    expect(leads['Budget']).toStrictEqual({ id: 502, type: 'numeric', code: 'BUDGET' })
    expect(Object.keys(leads['Size']!.options!)).toEqual(['S #21', 'S #22'])
    expect(Object.keys(leads['Kind']!.options!)).toEqual(['Shoes #31', 'Bags', 'Shoes #33'])
    expect(leads['Of multitext']).not.toHaveProperty('options')
    expect(FIELDS.contacts['Phone']).toStrictEqual({ id: 91, type: 'multitext', code: 'PHONE' })
    expect(Object.keys(CATALOGS)).toEqual(['Goods', 'Stores #7002', 'Stores #7003'])
    expect(CATALOGS['Goods']).toStrictEqual({ id: 7001, fields: { Colour: { id: 601, type: 'text' } } })
    expect(PIPELINES['Sales']).toStrictEqual({
      id: 100,
      stages: { Incoming: 110, New: 111, Talk: 112, 'Closed - won': 142, 'Closed - lost': 143 },
    })
    expect(Object.keys(PIPELINES['Service'].stages)).toContain('New #212')
    expect(FIELDS).not.toHaveProperty('customers')
    expect(text).not.toContain('Somebody')
    expect(server.requests.filter(({ method, path: at }) => method !== 'GET' || at.includes('/users'))).toEqual([])
  })

  test('holds the fields of buyers when buyers are on', async () => {
    server.reset(withBuyers(setup()))
    const { path } = await written('buyers')
    expect((await import(path)).FIELDS.customers).toStrictEqual({ Tier: { id: 801, type: 'text' } })
  })

  test('of an account that cannot have buyers has none, and they are not asked about', async () => {
    const seed = setup()
    seed.account = { customers_mode: 'unavailable' }
    server.reset(seed)
    const { path } = await written('unavailable')
    expect((await import(path)).FIELDS).not.toHaveProperty('customers')
    expect(server.requests.filter(({ path: at }) => at.includes('/customers'))).toEqual([])
  })

  test('that is a link stays one, and what it names is written', async () => {
    const home = join(WORK, 'linked')
    await mkdir(home, { recursive: true })
    await Bun.write(join(home, 'shared.ts'), '')
    await symlink('shared.ts', join(home, 'fields.ts'))
    expect((await fields([join(home, 'fields.ts')])).code).toBe(0)
    expect(await readlink(join(home, 'fields.ts'))).toBe('shared.ts')
    expect(await Bun.file(join(home, 'shared.ts')).text()).toContain('export const FIELDS')
  })

  test('is the same after a second run, and the formatter of a project leaves it so', async () => {
    const first = await written('twice')
    const second = await written('twice')
    expect(second.text).toBe(first.text)
    const formatted = await run(['fmt', '--no-script', '--stdin-filepath', first.path], {}, first.text)
    expect(formatted.out).toBe(first.text)
  })
})

const field = (seed: Setup, id: number): SeedField => seed.fields.leads.find((one) => one.id === id)!
const without = (seed: Setup, id: number): void => {
  seed.fields.leads = seed.fields.leads.filter((one) => one.id !== id)
}
const stages = (seed: Setup, at: number) => seed.pipelines[at]!._embedded!.statuses!

type Change = [what: string, change: (seed: Setup) => void, broken: string[], told: string[]]

const CHANGES: Change[] = [
  ['a field is gone', (seed) => without(seed, 502), ['deals: field "Budget" (502) is gone'], []],
  [
    'a field has another type',
    (seed) => void (field(seed, 502).type = 'text'),
    ['deals: field "Budget" (502) is of the type text now, it was numeric'],
    [],
  ],
  [
    'a field of another type has lost an option and its code with it',
    (seed) => {
      field(seed, 503).type = 'select'
      field(seed, 503).enums = options([11, 'Hot'])
      field(seed, 502).type = 'text'
      field(seed, 502).code = null
    },
    [
      'deals: field "Budget" (502) is of the type text now, it was numeric',
      'deals: field "Budget" (502) has no code BUDGET any more',
      'deals: field "Tags" (503) is of the type select now, it was multiselect',
      'deals: field "Tags" (503): option "Won\'t \\\\ wait" (12) is gone',
    ],
    [],
  ],
  [
    'an option is gone',
    (seed) => void (field(seed, 501).enums = options([1, 'Site'])),
    ['deals: field "Source" (501): option "Call" (2) is gone'],
    [],
  ],
  [
    'a code is gone',
    (seed) => void (field(seed, 502).code = null),
    ['deals: field "Budget" (502) has no code BUDGET any more'],
    [],
  ],
  ['a stage is gone', (seed) => void stages(seed, 0).pop(), ['pipeline "Sales" (100): stage "Talk" (112) is gone'], []],
  ['a pipeline is gone', (seed) => void seed.pipelines.pop(), ['pipeline "Service" (200) is gone'], []],
  ['a list is gone', (seed) => void seed.catalogs!.splice(0, 1), ['list "Goods" (7001) is gone'], []],
  [
    'a field of a list is gone',
    (seed) => void (seed.otherFields['catalog:7001'] = []),
    ['list "Goods" (7001): field "Colour" (601) is gone'],
    [],
  ],
  [
    'a field, an option and a stage are renamed',
    (seed) => {
      field(seed, 501).name = 'Channel'
      field(seed, 501).enums = options([1, 'Web'], [2, 'Call'])
      stages(seed, 0)[2]!.name = 'Talking'
    },
    [],
    [
      'deals: field "Source" (501) is renamed "Channel"',
      'deals: field "Channel" (501): option "Site" (1) is renamed "Web"',
      'pipeline "Sales" (100): stage "Talk" (112) is renamed "Talking"',
    ],
  ],
  [
    'a pipeline and a list are renamed',
    (seed) => {
      seed.pipelines[0]!.name = 'Selling'
      seed.catalogs![0]!.name = 'Wares'
    },
    [],
    ['list "Goods" (7001) is renamed "Wares"', 'pipeline "Sales" (100) is renamed "Selling"'],
  ],
  [
    'a field of a name that is taken, an option, a stage and a code are new',
    (seed) => {
      seed.fields.leads.push({ id: 590, type: 'text', name: 'Budget' })
      field(seed, 501).enums!.push({ id: 3, value: 'Mail' })
      field(seed, 503).code = 'TAGS'
      stages(seed, 0).push({ id: 113, name: 'Offer' })
    },
    [],
    [
      'deals: field "Budget" (590) is new',
      'deals: field "Source" (501): option "Mail" (3) is new',
      'deals: field "Tags" (503) has got the code TAGS',
      'pipeline "Sales" (100): stage "Offer" (113) is new',
    ],
  ],
  [
    'a pipeline is new',
    (seed) =>
      void seed.pipelines.push({ id: 300, name: 'Spare', _embedded: { statuses: [{ id: 311, name: 'Only' }] } }),
    [],
    ['pipeline "Spare" (300) is new'],
  ],
  [
    'buyers are switched on',
    (seed) => void withBuyers(seed),
    [],
    ['buyers are on now', 'buyers: field "Tier" (801) is new'],
  ],
  [
    'fields, options and stages have only moved',
    (seed) => {
      field(seed, 501).sort = 900
      field(seed, 501).enums!.reverse()
      seed.fields.leads.reverse()
      stages(seed, 0).reverse()
    },
    [],
    [],
  ],
]

describe('--check', () => {
  let file: { path: string; text: string }
  beforeAll(async () => {
    server.reset(setup())
    file = await written('checked')
  })

  const under = (title: string, lines: string[]) =>
    lines.length > 0 ? [title, ...lines.map((line) => `  ${line}`)] : []

  /* An account of its own for each: they are asked at once. */
  test.concurrent.each(CHANGES)('%s', async (_what, change, broken, told) => {
    const seed = setup()
    change(seed)
    await using account = await startAmo(seed)
    const report =
      broken.length + told.length === 0
        ? [`${file.path}: nothing differs`]
        : [
            ...under('Breaks code that uses the file:', broken),
            ...under('Changed, the written ids still work:', told),
            `To write it anew: amo fields ${file.path}`,
          ]
    expect(await fields([file.path, '--check'], { AMO_ORIGIN: account.origin })).toEqual({
      code: broken.length > 0 ? 1 : 0,
      out: `${report.join('\n')}\n`,
      err: '',
    })
    expect(await Bun.file(file.path).text()).toBe(file.text)
  })

  test('buyers that are switched off take their fields with them', async () => {
    server.reset(withBuyers(setup()))
    const { path } = await written('switched-off')
    server.reset(setup())
    const { code, out } = await fields([path, '--check'])
    expect(code).toBe(1)
    expect(out).toContain('  buyers: field "Tier" (801) is gone\n')
    expect(out).toContain('  buyers are off now\n')
  })
})

describe('a failure', () => {
  let file: { path: string; text: string }
  beforeAll(async () => {
    server.reset(setup())
    file = await written('kept')
  })

  async function failed(env: Record<string, string>, ...args: string[]) {
    const result = await fields(args.length > 0 ? args : [file.path], env)
    expect(result.code).toBe(2)
    expect(result.out).toBe('')
    expect(result.err).not.toContain(KEY)
    expect(await Bun.file(file.path).text()).toBe(file.text)
    return result.err
  }

  test('a dead key', async () => {
    server.keys = ['another']
    expect(await failed({})).toBe('amo fields: amo GET /api/v4/account: unauthorized (401)\n')
    expect(await failed({}, file.path, '--check')).toContain('unauthorized')
  })

  /* The client asks a silent amo several times before it gives up. */
  test('a silent amo', async () => {
    server.trap('no_answer', { on: 'GET /api/v4/leads/pipelines' })
    expect(await failed({})).toContain('GET /api/v4/leads/pipelines: unavailable')
  }, 20_000)

  test('the key put in the place of the address', async () => {
    expect(await failed({ AMO_ORIGIN: KEY, AMO_KEY: server.origin })).toContain('AMO_ORIGIN must be')
  })

  /* A limit on the size of a file stands for a full disk: the write fails after its first kilobyte. */
  test('a write that fails half way', async () => {
    const full = ['bash', '-c', `ulimit -f 1; trap '' XFSZ; exec "$0" "$@"`]
    const { code, err } = await run([CLI, 'fields', file.path], {}, '', full)
    expect(code).toBe(2)
    expect(err).toContain('EFBIG')
    expect(await Bun.file(file.path).text()).toBe(file.text)
    expect(await readdir(dirname(file.path))).toEqual(['fields.ts'])
  })

  test('an address with a path', async () => {
    expect(await failed({ AMO_ORIGIN: `${server.origin}/leads` })).toContain('AMO_ORIGIN must be the bare address')
  })

  test('another command, or an argument too many', async () => {
    const usage = 'usage: amo fields'
    expect(await failed({}, file.path, 'more.ts')).toContain(usage)
    const other = await run([CLI, 'pipelines', file.path])
    expect([other.code, other.out]).toEqual([2, ''])
    expect(other.err).toContain(usage)
    expect(await Bun.file(file.path).text()).toBe(file.text)
  })

  /* One question is refused at once while another is never answered: the run does not wait for it. */
  test('a refusal beside a silence ends the run at once', async () => {
    server.trap('hang', { on: 'GET /api/v4/leads/pipelines' })
    server.trap('invalid_scope', { on: 'GET /api/v4/catalogs' })
    const started = performance.now()
    expect(await failed({})).toContain('GET /api/v4/catalogs: forbidden')
    expect(performance.now() - started).toBeLessThan(5000)
  }, 20_000)

  test('nothing in the environment, or a file that is not ours to check', async () => {
    expect(await failed({ AMO_KEY: '' })).toContain('usage: amo fields')
    const other = join(WORK, 'other.ts')
    await Bun.write(other, 'export const FIELDS = {}\n')
    expect(await failed({}, other, '--check')).toContain('was not written by amo fields')
  })
})
