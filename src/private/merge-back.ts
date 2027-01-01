import { AmoError } from '../errors.ts'
import { cardFiles } from '../files/cards.ts'
import { chunksOf } from '../pages.ts'
import { sorted } from '../sorted.ts'
import type { Transport } from '../transport.ts'
import { type CardSnapshot, type Mergeable, snapshots } from './merge-card.ts'

/* WRITES BACK WHAT AMO'S MERGE HAS DROPPED, by the official API: only what the kept card lacks, holds cut, or still holds
   as before the merge. A value somebody has set meanwhile is none of these, and stays; nothing is ever taken off. */

/* amo takes so many ties in one request. */
const TIES_AT_ONCE = 250
const MINUTE = 60
/* amo's merge keeps one value of several of these. */
const SEVERAL = new Set(['multitext', 'multiselect'])

/* The same however its keys stand. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_, inner: unknown) =>
    typeof inner === 'object' && inner !== null && !Array.isArray(inner)
      ? Object.fromEntries(sorted(Object.entries(inner), ([a], [b]) => a.localeCompare(b)))
      : inner,
  )
const isSame = (a: unknown, b: unknown): boolean => canonical(a) === canonical(b)
const isEmpty = (value: unknown): boolean =>
  value === undefined || value === null || value === '' || value === 0 || (Array.isArray(value) && value.length === 0)

/** Is `now` what amo's merge has left in the place of `wanted`: nothing, or what stood there before it? */
const isDropped = (now: unknown, wanted: unknown, was: unknown): boolean =>
  wanted !== undefined && wanted !== null && !isSame(now, wanted) && (isEmpty(now) || isSame(now, was))

interface Tie {
  to_entity_id: number
  to_entity_type: string
  metadata?: Record<string, unknown>
}

/** What has to be written for the card to hold what amo's merge has dropped. */
interface Missing {
  /** The `PATCH` of the card; no keys: none. */
  body: Record<string, unknown>
  ties: Tie[]
  /** Products whose quantity is 0, which the official link refuses. */
  zeros: CardSnapshot['elements']
  files: string[]
  /** Where the card lacks it. */
  paths: string[]
}

const without = <T>(list: readonly T[], others: readonly T[]): T[] => list.filter((item) => !others.includes(item))
const fieldOf = (card: CardSnapshot, id: number) => card.fields.find((field) => field.field_id === id)

/* The parts of a contact's name, and the name made of them. */
const partsOf = (card: CardSnapshot): string[] => [card.first_name ?? '', card.last_name ?? '']
const nameOf = (card: CardSnapshot): string => partsOf(card).filter(Boolean).join(' ')
const stageOf = (card: CardSnapshot) => [card.status_id, card.pipeline_id]

function ownMissing({ body, paths }: Missing, now: CardSnapshot, wanted: CardSnapshot, was: CardSnapshot): void {
  const put = (key: string, value: unknown): void => {
    body[key] = value
    paths.push(key)
  }
  if (isDropped(now.name, wanted.name, was.name)) put('name', wanted.name)
  /* A written name empties the parts, and beside parts a name is passed over: they are written where the name is made of
     them, and where nobody has given the card another. */
  const isUnnamed = isSame(now.name, wanted.name) || isDropped(now.name, wanted.name, was.name)
  const arePartsDropped = isSame(partsOf(now), partsOf(was)) || nameOf(now) === ''
  if (nameOf(wanted) === wanted.name && isUnnamed && arePartsDropped) {
    if (!isSame(partsOf(now), partsOf(wanted)) || body.name !== undefined) {
      put('first_name', wanted.first_name ?? '')
      put('last_name', wanted.last_name ?? '')
    }
  }
  if (isDropped(now.price ?? 0, wanted.price, was.price ?? 0)) put('price', wanted.price)
  const { responsible_user_id: person } = wanted
  if (person !== 0 && isDropped(now.responsible_user_id, person, was.responsible_user_id)) {
    put('responsible_user_id', person)
  }
  const isMoved = wanted.status_id !== undefined && isDropped(stageOf(now), stageOf(wanted), stageOf(was))
  const isReasonLost =
    Boolean(wanted.loss_reason_id) && isEmpty(now.loss_reason_id) && isSame(stageOf(now), stageOf(wanted))
  if (isMoved || isReasonLost) {
    put('status_id', wanted.status_id)
    body.pipeline_id = wanted.pipeline_id
    if (wanted.loss_reason_id) body.loss_reason_id = wanted.loss_reason_id
  }
}

/* Is `now` the moment `wanted` cut to its minute, as amo's form writes moments? */
const isCut = (now: unknown, wanted: unknown): boolean =>
  typeof now === 'number' && typeof wanted === 'number' && now === wanted - (wanted % MINUTE)

function fieldsMissing({ body, paths }: Missing, now: CardSnapshot, wanted: CardSnapshot, was: CardSnapshot): void {
  const written: { field_id: number; values: unknown }[] = []
  for (const { field_id, field_type, values } of wanted.fields) {
    const here = fieldOf(now, field_id)?.values ?? []
    const have = new Set(here.map(canonical))
    const lacking = values.filter((value) => !have.has(canonical(value)))
    if (lacking.length === 0) continue
    if (SEVERAL.has(field_type)) written.push({ field_id, values: [...here, ...lacking] })
    else {
      const before = fieldOf(was, field_id)?.values ?? []
      const isLeft =
        isEmpty(here) || isSame(here, before) || (field_type === 'date_time' && isCut(here[0]?.value, values[0]?.value))
      if (isLeft) written.push({ field_id, values })
    }
  }
  if (written.length === 0) return
  body.custom_fields_values = written
  paths.push(...written.map(({ field_id }) => `fields.${field_id}`))
}

/* Buyers are not here: amo's merge moves their ties to the kept card itself. */
function tiesMissing(missing: Missing, now: CardSnapshot, wanted: CardSnapshot, was: CardSnapshot): void {
  const { body, ties, zeros, files, paths } = missing
  const lost = without(
    wanted.tags.map((tag) => tag.id),
    now.tags.map((tag) => tag.id),
  )
  if (lost.length > 0) {
    body.tags_to_add = lost.map((id) => ({ id }))
    paths.push('tags')
  }
  for (const kind of ['contacts', 'companies', 'leads'] as const) {
    let lacking = without(wanted[kind], now[kind])
    /* A card has one company: another one put on it meanwhile stays. */
    if (kind === 'companies' && !isEmpty(now.companies) && !isSame(now.companies, was.companies)) lacking = []
    ties.push(...lacking.map((id) => ({ to_entity_id: id, to_entity_type: kind })))
    if (lacking.length > 0) paths.push(kind)
  }
  const main = wanted.main_contact
  if (main !== undefined && isDropped(now.main_contact, main, was.main_contact)) {
    ties.push({ to_entity_id: main, to_entity_type: 'contacts', metadata: { is_main: true } })
    paths.push('main_contact')
  }
  const tied = new Set(now.elements.map((element) => element.id))
  /* A product both have keeps the quantity the kept card gave it. */
  for (const element of wanted.elements) {
    if (tied.has(element.id)) continue
    const { id, catalog_id, quantity, price_id } = element
    paths.push('catalog_elements')
    if (quantity === 0) zeros.push(element)
    else {
      const metadata = { catalog_id, quantity, ...(price_id !== undefined && price_id !== 0 && { price_id }) }
      ties.push({ to_entity_id: id, to_entity_type: 'catalog_elements', metadata })
    }
  }
  files.push(...without(wanted.files ?? [], now.files ?? wanted.files ?? []))
  if (files.length > 0) paths.push('files')
}

function missingOn(now: CardSnapshot, wanted: CardSnapshot, was: CardSnapshot): Missing {
  const missing: Missing = { body: {}, ties: [], zeros: [], files: [], paths: [] }
  ownMissing(missing, now, wanted, was)
  fieldsMissing(missing, now, wanted, was)
  tiesMissing(missing, now, wanted, was)
  return missing
}

/* Each step by itself: a tie that cannot be made must not keep the rest from being written. */
function stepsOf(transport: Transport, what: Mergeable, id: number, missing: Missing): (() => Promise<unknown>)[] {
  const { body, ties, zeros, files } = missing
  const path = { id }
  return [
    ...chunksOf(ties, TIES_AT_ONCE).map(
      (some) => () => transport.send(`POST /api/v4/${what}/{id}/link`, { path, body: some }),
    ),
    ...zeros.map(({ id: element, catalog_id }) => () => {
      const tie = 'request[links][link][0]'
      const form = {
        [`${tie}[from]`]: what,
        [`${tie}[from_id]`]: id,
        [`${tie}[to]`]: 'catalog_elements',
        [`${tie}[to_id]`]: element,
        [`${tie}[to_catalog_id]`]: catalog_id,
        [`${tie}[quantity]`]: 0,
      }
      return transport.send('POST /ajax/v1/links/set/', { form })
    }),
    ...(Object.keys(body).length > 0 ? [() => transport.send(`PATCH /api/v4/${what}/{id}`, { path, body })] : []),
    /* It waits until the files show: amo ties them a while after its answer. */
    ...(files.length > 0 ? [() => cardFiles(transport, what, id).attach(files)] : []),
  ]
}

/**
 * Writes to the kept card what amo's merge has dropped of `wanted` (`was`: the card before the merge) and reads it again.
 * Every step is tried; what the card still lacks is told by the first failure, or as `unknown_outcome` by its places.
 */
export async function writeBack(
  transport: Transport,
  what: Mergeable,
  wanted: CardSnapshot,
  was: CardSnapshot,
): Promise<void> {
  const read = async (): Promise<CardSnapshot> => (await snapshots(transport, what, [wanted.id]))[0]!
  const missing = missingOn(await read(), wanted, was)
  if (missing.paths.length === 0) return
  const failures: unknown[] = []
  for (const step of stepsOf(transport, what, wanted.id, missing)) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- one step after the other
      await step()
    } catch (error) {
      failures.push(error)
    }
  }
  const left = missingOn(await read(), wanted, was).paths
  if (left.length === 0) return
  if (failures.length > 0) throw failures[0]
  const faults = [...new Set(left)].map((place) => ({ path: place, code: 'not_kept' }))
  throw new AmoError('unknown_outcome', { operation: `PATCH /api/v4/${what}/{id}`, faults })
}
