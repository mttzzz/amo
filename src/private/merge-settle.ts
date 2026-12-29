import { AmoError } from '../errors.ts'
import { sorted } from '../sorted.ts'
import type { Transport } from '../transport.ts'
import { type CardSnapshot, type Mergeable, snapshots } from './merge-card.ts'

/* MAKES A CARD HOLD WHAT IT SHOULD, by the official API: what amo's merge has lost, or what its undoing leaves behind. */

/* The same however its keys stand. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_, inner: unknown) =>
    typeof inner === 'object' && inner !== null && !Array.isArray(inner)
      ? Object.fromEntries(sorted(Object.entries(inner), ([a], [b]) => a.localeCompare(b)))
      : inner,
  )

interface Changes {
  /** The `PATCH` of the card; no keys: none. */
  body: Record<string, unknown>
  link: object[]
  unlink: object[]
  attach: { file_uuid: string }[]
  detach: { file_uuid: string }[]
  /** Where the card differs. */
  paths: string[]
}

const without = <T>(list: readonly T[], others: readonly T[]): T[] => list.filter((item) => !others.includes(item))
const tagIds = (card: CardSnapshot): number[] => card.tags.map((tag) => tag.id)
const elementOf = (card: CardSnapshot, id: number) => card.elements.find((element) => element.id === id)

function changeOwn(changes: Changes, current: CardSnapshot, wanted: CardSnapshot): void {
  const { body, paths } = changes
  const put = (key: string, value: unknown): void => {
    body[key] = value
    paths.push(key)
  }
  if (wanted.name && current.name !== wanted.name) put('name', wanted.name)
  /* A written name empties the parts, and beside parts a name is passed over: they are written where the name is made of
     them. amo's own merge leaves other pairs, which the API cannot write: those are told as not kept. */
  const whole = [wanted.first_name, wanted.last_name].filter(Boolean).join(' ')
  const isSplit =
    (current.first_name ?? '') !== (wanted.first_name ?? '') || (current.last_name ?? '') !== (wanted.last_name ?? '')
  if (whole !== '' && (isSplit || body.name !== undefined)) {
    if (whole === wanted.name) {
      put('first_name', wanted.first_name ?? '')
      put('last_name', wanted.last_name ?? '')
    } else if (isSplit) paths.push('first_name')
  }
  if (wanted.price !== undefined && (current.price ?? 0) !== (wanted.price ?? 0)) put('price', wanted.price ?? 0)
  if (wanted.responsible_user_id !== 0 && current.responsible_user_id !== wanted.responsible_user_id) {
    put('responsible_user_id', wanted.responsible_user_id)
  }
  const isMoved = current.status_id !== wanted.status_id || current.pipeline_id !== wanted.pipeline_id
  const isReasonLost = Boolean(wanted.loss_reason_id) && current.loss_reason_id !== wanted.loss_reason_id
  if (wanted.status_id !== undefined && (isMoved || isReasonLost)) {
    put('status_id', wanted.status_id)
    body.pipeline_id = wanted.pipeline_id
    if (wanted.loss_reason_id) body.loss_reason_id = wanted.loss_reason_id
  }
}

function changeFields(changes: Changes, current: CardSnapshot, wanted: CardSnapshot, isExact: boolean): void {
  const written: { field_id: number; values: unknown }[] = []
  for (const { field_id, values } of wanted.fields) {
    const have = current.fields.find((field) => field.field_id === field_id)?.values.map(canonical) ?? []
    const want = values.map(canonical)
    const holds = want.every((value) => have.includes(value)) && (!isExact || have.length === want.length)
    if (!holds) written.push({ field_id, values })
  }
  if (isExact) {
    for (const { field_id } of current.fields) {
      if (!wanted.fields.some((field) => field.field_id === field_id)) written.push({ field_id, values: null })
    }
  }
  if (written.length === 0) return
  changes.body.custom_fields_values = written
  changes.paths.push(...written.map(({ field_id }) => `fields.${field_id}`))
}

function changeTies(changes: Changes, current: CardSnapshot, wanted: CardSnapshot, isExact: boolean): void {
  const { body, link, unlink, attach, detach, paths } = changes
  const lost = without(tagIds(wanted), tagIds(current))
  const extra = isExact ? without(tagIds(current), tagIds(wanted)) : []
  if (lost.length + extra.length > 0) {
    /* The whole list replaces the tags; `tags_to_add` leaves the others. */
    if (isExact) body._embedded = { tags: wanted.tags.length > 0 ? wanted.tags.map(({ id }) => ({ id })) : null }
    else body.tags_to_add = lost.map((id) => ({ id }))
    paths.push('tags')
  }
  for (const kind of ['contacts', 'companies', 'leads', 'customers'] as const) {
    const missing = without(wanted[kind], current[kind])
    const more = isExact ? without(current[kind], wanted[kind]) : []
    link.push(...missing.map((id) => ({ to_entity_id: id, to_entity_type: kind })))
    unlink.push(...more.map((id) => ({ to_entity_id: id, to_entity_type: kind })))
    if (missing.length + more.length > 0) paths.push(kind)
  }
  const main = wanted.main_contact
  if (main !== undefined && current.main_contact !== main) {
    link.push({ to_entity_id: main, to_entity_type: 'contacts', metadata: { is_main: true } })
    paths.push('main_contact')
  }
  for (const { id, catalog_id, quantity, price_id } of wanted.elements) {
    const have = elementOf(current, id)
    if (have && (!isExact || have.quantity === quantity)) continue
    const metadata = { catalog_id, quantity, ...(price_id !== undefined && price_id !== 0 && { price_id }) }
    link.push({ to_entity_id: id, to_entity_type: 'catalog_elements', metadata })
    paths.push('catalog_elements')
  }
  for (const { id, catalog_id } of isExact ? current.elements : []) {
    if (elementOf(wanted, id)) continue
    unlink.push({ to_entity_id: id, to_entity_type: 'catalog_elements', metadata: { catalog_id } })
    paths.push('catalog_elements')
  }
  if (wanted.files === null || current.files === null) return
  attach.push(...without(wanted.files, current.files).map((file_uuid) => ({ file_uuid })))
  if (isExact) detach.push(...without(current.files, wanted.files).map((file_uuid) => ({ file_uuid })))
  if (attach.length + detach.length > 0) paths.push('files')
}

function changesOf(current: CardSnapshot, wanted: CardSnapshot, isExact: boolean): Changes {
  const changes: Changes = { body: {}, link: [], unlink: [], attach: [], detach: [], paths: [] }
  changeOwn(changes, current, wanted)
  changeFields(changes, current, wanted, isExact)
  changeTies(changes, current, wanted, isExact)
  return changes
}

const valuesOf = (card: CardSnapshot, id: number) => card.fields.find((field) => field.field_id === id)
const same = (id: number): number => id

/**
 * `base` with what somebody has written over it since: a part of `now` that is neither as in `base` nor as in any state
 * of `known` (what the merge made, what was to be) stays, and is named in `changed`.
 */
export function since(
  base: CardSnapshot,
  known: readonly CardSnapshot[],
  now: CardSnapshot,
): { target: CardSnapshot; changed: string[] } {
  const changed: string[] = []
  const keeps = (path: string, part: (card: CardSnapshot) => unknown): boolean => {
    const is = canonical(part(now))
    if ([base, ...known].some((card) => canonical(part(card)) === is)) return false
    changed.push(path)
    return true
  }
  const list = <T>(path: string, part: (card: CardSnapshot) => T[], key: (item: T) => unknown): T[] => {
    const has = (card: CardSnapshot, item: T): boolean => part(card).some((one) => key(one) === key(item))
    const added = part(now).filter((item) => [base, ...known].every((card) => !has(card, item)))
    const removed = part(base).filter((item) => !has(now, item) && known.every((card) => has(card, item)))
    if (added.length + removed.length > 0) changed.push(path)
    return [...part(base).filter((item) => !removed.includes(item)), ...added]
  }
  const target: CardSnapshot = { ...base }
  if (keeps('name', (card) => card.name)) {
    Object.assign(target, { name: now.name, first_name: now.first_name, last_name: now.last_name })
  }
  if (keeps('price', (card) => card.price ?? 0)) target.price = now.price
  if (keeps('responsible_user_id', (card) => card.responsible_user_id)) {
    target.responsible_user_id = now.responsible_user_id
  }
  if (keeps('status_id', (card) => [card.status_id, card.pipeline_id, card.loss_reason_id ?? null])) {
    const { status_id, pipeline_id, loss_reason_id } = now
    Object.assign(target, { status_id, pipeline_id, loss_reason_id })
  }
  const ids = new Set([base, ...known, now].flatMap((card) => card.fields.map((field) => field.field_id)))
  target.fields = [...ids].flatMap((id) => {
    const isLater = keeps(`fields.${id}`, (card) => sorted(valuesOf(card, id)?.values.map(canonical) ?? []))
    return valuesOf(isLater ? now : base, id) ?? []
  })
  target.tags = list(
    'tags',
    (card) => card.tags,
    (tag) => tag.id,
  )
  target.contacts = list('contacts', (card) => card.contacts, same)
  target.companies = list('companies', (card) => card.companies, same)
  target.leads = list('leads', (card) => card.leads, same)
  target.customers = list('customers', (card) => card.customers, same)
  target.elements = list(
    'catalog_elements',
    (card) => card.elements,
    (element) => element.id,
  )
  if (base.files && now.files)
    target.files = list(
      'files',
      (card) => card.files ?? [],
      (uuid) => uuid,
    )
  return { target, changed }
}

/**
 * Writes what the card lacks of `wanted` and reads it again. `isExact`: what it holds beyond that goes too. What amo still
 * does not keep is `unknown_outcome`, told by its places.
 */
export async function settle(
  transport: Transport,
  what: Mergeable,
  wanted: CardSnapshot,
  isExact: boolean,
): Promise<void> {
  const read = async (): Promise<CardSnapshot> => (await snapshots(transport, what, [wanted.id]))[0]!
  const { body, link, unlink, attach, detach, paths } = changesOf(await read(), wanted, isExact)
  if (paths.length === 0) return
  const path = { id: wanted.id }
  if (unlink.length > 0) await transport.send(`POST /api/v4/${what}/{id}/unlink`, { path, body: unlink })
  if (link.length > 0) await transport.send(`POST /api/v4/${what}/{id}/link`, { path, body: link })
  if (Object.keys(body).length > 0) await transport.send(`PATCH /api/v4/${what}/{id}`, { path, body })
  if (attach.length > 0) await transport.send(`PUT /api/v4/${what}/{id}/files`, { path, body: attach })
  if (detach.length > 0) await transport.send(`DELETE /api/v4/${what}/{id}/files`, { path, body: detach })
  const left = changesOf(await read(), wanted, isExact).paths
  if (left.length === 0) return
  const faults = [...new Set(left)].map((place) => ({ path: place, code: 'not_kept' }))
  throw new AmoError('unknown_outcome', { operation: `PATCH /api/v4/${what}/{id}`, faults })
}
