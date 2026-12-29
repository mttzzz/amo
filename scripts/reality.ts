import { createAmo, createBudget } from '../src/index.ts'
import { createPrivate } from '../src/private/index.ts'
import { startAmo } from '../src/test/index.ts'
import { activity } from './reality/activity.ts'
import { basics } from './reality/basics.ts'
import { cards } from './reality/cards.ts'
import { catalogs } from './reality/catalogs.ts'
import { channels } from './reality/channels.ts'
import { customers } from './reality/customers.ts'
import { driveFiles } from './reality/files.ts'
import { setup } from './reality/setup.ts'
import { comparable, differences, type Section, type Side, sideOf } from './reality/side.ts'
import { walking } from './reality/walk.ts'

/* THE CONTRACT WITH REALITY: the same questions to a technical account and to the test server, and what they answer otherwise.

     AMO_ORIGIN=https://example.amocrm.ru AMO_KEY=… bun scripts/reality.ts [section …]

   It writes only into that account, which has to be empty of deals, contacts and companies, and takes away what it has made.
   `AMO_ORIGIN=-` asks the test server alone: a slip in the conversation shows before amo is asked. */

const SECTIONS: Readonly<Record<string, Section>> = {
  basics,
  activity,
  files: driveFiles,
  channels,
  cards,
  setup,
  catalogs,
  customers,
  walk: walking,
}

const { AMO_ORIGIN: origin, AMO_KEY: key = '' } = process.env
if (!origin || (origin !== '-' && !key)) throw new Error('AMO_ORIGIN and AMO_KEY of a technical account are needed')

/* amo lets seven a second through; there may be others in the account. */
const PAUSE_MS = 200
const CARDS = ['leads', 'contacts', 'companies'] as const

const amoOf = (at: string, bearer: string, perSecond: number) =>
  createAmo({ origin: at, tokens: { get: () => bearer }, budget: createBudget({ perSecond }), writes: 'on' })

async function collect(side: Side, { talk, work }: Section, amo: ReturnType<typeof amoOf>): Promise<Map<string, any>> {
  const told = new Map<string, any>()
  await talk?.(side, (what, { status, type, body }) => {
    told.set(what, comparable(side, { status, type, body }))
  })
  for (const [what, value] of Object.entries((await work?.(amo)) ?? {})) told.set(`library: ${what}`, value)
  return told
}

async function cardsIn(real: Side): Promise<Record<(typeof CARDS)[number], number[]>> {
  const found = { leads: [], contacts: [], companies: [] }
  for (const what of CARDS) {
    const page = (await real.ask('GET', `/api/v4/${what}?limit=250`)).body?._embedded?.[what] ?? []
    Object.assign(found, { [what]: page.map(({ id }: { id: number }) => id) })
  }
  return found
}

async function askAmo(at: string, section: Section): Promise<Map<string, any>> {
  const real = sideOf(at, key, PAUSE_MS)
  const amo = amoOf(at, key, 5)
  for (const [what, ids] of Object.entries(await cardsIn(real))) {
    if (ids.length > 0) throw new Error(`the account already holds ${what}: this script is for an empty one`)
  }
  try {
    await section.prepare?.(real)
    return await collect(real, section, amo)
  } finally {
    const { remove } = createPrivate(amo)
    for (const [what, ids] of Object.entries(await cardsIn(real))) {
      await remove(what as (typeof CARDS)[number], ids)
    }
    await section.cleanUp?.(real, amo)
  }
}

const wanted = process.argv.slice(2)
let different = 0
for (const name of wanted.length > 0 ? wanted : Object.keys(SECTIONS)) {
  const section = SECTIONS[name]
  if (!section) throw new Error(`no section ${name}; there are ${Object.keys(SECTIONS).join(', ')}`)
  /* The cheap side first. */
  const server = await startAmo(section.seed)
  const ours = await collect(sideOf(server.origin, 'key', 0), section, amoOf(server.origin, 'key', 1000))
  await server.close()
  if (origin === '-') {
    console.log(`${name}: ${ours.size} answers of the test server`)
    if (process.env.SHOW) console.log(JSON.stringify([...ours], null, 1))
    continue
  }
  const reality = await askAmo(origin, section)
  let differ = 0
  for (const [what, answer] of reality) {
    const lines = [...differences(answer, ours.get(what))]
    if (lines.length === 0) continue
    differ += 1
    console.log(`${name}: ${what}\n${lines.join('\n')}`)
  }
  console.log(`${name}: ${reality.size} answers compared, ${differ} differ`)
  different += differ
}
process.exit(different === 0 ? 0 : 1)
