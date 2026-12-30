import { type Amo, createAmo, createBudget } from '../src/index.ts'
import { createPrivate } from '../src/private/index.ts'
import { startAmo } from '../src/test/index.ts'
import { comparable, differences, type Section, type Side, sideOf } from './reality/side.ts'

/* THE CONTRACT WITH REALITY: the same questions to a technical account and to the test server, and what they answer otherwise.

     AMO_ORIGIN=https://example.amocrm.ru AMO_KEY=… bun scripts/reality.ts [section … | --account 1 | --account 2]

   Account 1 has the key of an integration without a widget, account 2 of one with it: only that one may make sources.
   `REALITY_REPORT=<file>` gets the outcome as JSON, written anew after every section. Told to end (SIGINT, SIGTERM), it
   asks nothing more, takes away what it has made and ends.

   It writes only into that account, which has to be empty of deals, contacts and companies, and takes away what it has made.
   `AMO_ORIGIN=-` asks the test server alone: a slip in the conversation shows before amo is asked. */

/* Loaded one by one: a section somebody is working on does not stop the others. */
const SECTIONS: Readonly<Record<string, () => Promise<Section>>> = {
  basics: async () => (await import('./reality/basics.ts')).basics,
  activity: async () => (await import('./reality/activity.ts')).activity,
  files: async () => (await import('./reality/files.ts')).driveFiles,
  channels: async () => (await import('./reality/channels.ts')).channels,
  cards: async () => (await import('./reality/cards.ts')).cards,
  setup: async () => (await import('./reality/setup.ts')).setup,
  catalogs: async () => (await import('./reality/catalogs.ts')).catalogs,
  customers: async () => (await import('./reality/customers.ts')).customers,
  walk: async () => (await import('./reality/walk.ts')).walking,
  private: async () => (await import('./reality/private.ts')).privateMethods,
}
/* Every section that is not of the second account can be asked in the first. */
const SECOND = new Set(['channels', 'walk', 'private'])

const { AMO_ORIGIN: origin, AMO_KEY: key = '' } = process.env
if (!origin || (origin !== '-' && !key)) throw new Error('AMO_ORIGIN and AMO_KEY of a technical account are needed')

/* amo lets seven a second through; there may be others in the account. */
const PAUSE_MS = 200
const CARDS = ['leads', 'contacts', 'companies'] as const

const amoOf = (at: string, bearer: string, perSecond: number) =>
  createAmo({ origin: at, tokens: { get: () => bearer }, budget: createBudget({ perSecond }), writes: 'on' })

async function collect(side: Side, { talk, work }: Section, amo: ReturnType<typeof amoOf>): Promise<Map<string, any>> {
  const answers = new Map<string, any>()
  await talk?.(side, (what, { status, type, body }) => {
    answers.set(what, comparable(side, { status, type, body }))
  })
  for (const [what, value] of Object.entries((await work?.(amo)) ?? {})) answers.set(`library: ${what}`, value)
  return answers
}

async function cardsIn(real: Side): Promise<Record<(typeof CARDS)[number], number[]>> {
  const found = { leads: [], contacts: [], companies: [] }
  for (const what of CARDS) {
    const page = (await real.ask('GET', `/api/v4/${what}?limit=250`)).body?._embedded?.[what] ?? []
    Object.assign(found, { [what]: page.map(({ id }: { id: number }) => id) })
  }
  return found
}

/** The deals among the incoming requests, which no list of deals names. */
async function incomingIn(amo: Amo): Promise<number[]> {
  const found: number[] = []
  for await (const { items } of amo.unsorted.pages())
    found.push(...items.flatMap(({ _embedded }) => (_embedded.leads ?? []).map(({ id }) => id)))
  return found
}

const told = new AbortController()
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => told.abort(new Error(`${signal}: told to end`)))
}

async function askAmo(at: string, section: Section): Promise<Map<string, any>> {
  let isCleaning = false
  const real = sideOf(at, key, PAUSE_MS, () => {
    if (!isCleaning) told.signal.throwIfAborted()
  })
  const amo = amoOf(at, key, 5)
  for (const [what, ids] of Object.entries(await cardsIn(real))) {
    if (ids.length > 0) throw new Error(`the account already holds ${what}: this script is for an empty one`)
  }
  /* Somebody else's may stay among them. */
  const before = new Set(await incomingIn(amo))
  try {
    await section.prepare?.(real)
    return await collect(real, section, amo.with({ signal: told.signal }))
  } finally {
    isCleaning = true
    const { remove } = createPrivate(amo)
    for (const [what, ids] of Object.entries(await cardsIn(real))) {
      await remove(what as (typeof CARDS)[number], ids)
    }
    const incoming = (await incomingIn(amo)).filter((id) => !before.has(id))
    if (incoming.length > 0) await remove('leads', incoming)
    await section.cleanUp?.(real, amo)
  }
}

interface Outcome {
  name: string
  compared: number
  /** Why the section broke off. */
  stopped: string | null
  differ: { what: string; lines: string[] }[]
}

async function compare(name: string): Promise<Outcome> {
  const load = SECTIONS[name]
  if (!load) throw new Error(`no section ${name}; there are ${Object.keys(SECTIONS).join(', ')}`)
  const section = await load()
  /* The cheap side first. */
  const server = await startAmo(section.seed)
  const ours = await collect(sideOf(server.origin, 'key', 0), section, amoOf(server.origin, 'key', 1000))
  await server.close()
  if (origin === '-') {
    console.log(`${name}: ${ours.size} answers of the test server`)
    if (process.env.SHOW) console.log(JSON.stringify([...ours], null, 1))
    return { name, compared: 0, stopped: null, differ: [] }
  }
  const reality = await askAmo(origin!, section)
  const differ = [...reality].flatMap(([what, answer]) => {
    const lines = [...differences(answer, ours.get(what))]
    return lines.length === 0 ? [] : [{ what, lines }]
  })
  for (const { what, lines } of differ) console.log(`${name}: ${what}\n${lines.join('\n')}`)
  console.log(`${name}: ${reality.size} answers compared, ${differ.length} differ`)
  return { name, compared: reality.size, stopped: null, differ }
}

function wantedOf(args: string[]): string[] {
  const all = Object.keys(SECTIONS)
  if (args[0] !== '--account') return args.length > 0 ? args : all
  if (args[1] !== '1' && args[1] !== '2') throw new Error('--account 1 or --account 2')
  return all.filter((name) => SECOND.has(name) === (args[1] === '2'))
}

const outcomes: Outcome[] = []
for (const name of wantedOf(process.argv.slice(2))) {
  if (told.signal.aborted) break
  try {
    outcomes.push(await compare(name))
  } catch (error) {
    const stopped = error instanceof Error ? error.message : String(error)
    outcomes.push({ name, compared: 0, stopped, differ: [] })
    console.log(`${name}: stopped. ${stopped}`)
    console.error(error)
  }
  const report = process.env.REALITY_REPORT
  if (report) await Bun.write(report, JSON.stringify({ sections: outcomes }, null, 1))
}
const isSame = !told.signal.aborted && outcomes.every(({ stopped, differ }) => stopped === null && differ.length === 0)
process.exit(isSame ? 0 : 1)
