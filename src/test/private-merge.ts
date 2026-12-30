// Duplicates as amo's page finds, merges and parts them. A merge keeps only what the form holds, and even then drops the
// reason of loss, the products of the cards that go, the seconds of a moment and chains of lists; its undoing leaves the
// merged name on the card that stayed, and takes the files off every one of them.

import { randomBytes } from 'node:crypto'

import { ONE } from './cards.ts'
import { started, startJob } from './private-jobs.ts'
import { answer, at, listOf } from './private-reply.ts'
import { htmlPage, type Ctx, type Reply } from './reply.ts'
import type { Card, CustomField, CustomFieldValue, EntityType, FieldValue, Lead, Note, World } from './types.ts'
import { zoneOffset } from './values.ts'
import { addLink, CLOSED_STATUSES, emit, exists, linksOf, nextId, type Ref } from './world.ts'

const live = (world: World, type: EntityType): Card[] => [...world[type].values()].filter((card) => !card.is_deleted)

const escaped = (text: string): string =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')

/* Contacts that share a phone or a mail, with those who share one with them. */
function groups(world: World): number[][] {
  const found: { keys: Set<string>; ids: number[] }[] = []
  for (const contact of live(world, 'contacts').toSorted((a, b) => a.id - b.id)) {
    const keys = new Set(
      (contact.custom_fields_values ?? [])
        .filter((field) => field.field_type === 'multitext')
        .flatMap((field) =>
          field.values.map(({ value }) =>
            String(value)
              .toLowerCase()
              .replaceAll(/[^\w@.]/g, ''),
          ),
        ),
    )
    const shared = found.filter((group) => [...keys].some((key) => group.keys.has(key)))
    const group = shared[0] ?? { keys, ids: [] }
    if (shared.length === 0) found.push(group)
    for (const key of keys) group.keys.add(key)
    group.ids.push(contact.id)
    for (const other of shared.slice(1)) {
      group.ids.push(...other.ids)
      found.splice(found.indexOf(other), 1)
    }
  }
  return found.filter((group) => group.ids.length > 1).map((group) => group.ids)
}

const uuid = (seed: number) => `00000000-0000-5000-8000-${String(seed).padStart(12, '0')}`
const hal = (json: unknown): Reply => ({ status: 200, type: 'application/hal+json', json })

export function contactDoubles({ world, query }: Ctx): Reply {
  const all = groups(world)
  const [first] = all
  if (!first) return { status: 204 }
  const double = { group_uuids: [uuid(first[0]!)], contacts: first }
  return hal({ double, ...(query.get('with') === 'count' && { total: all.length }) })
}

export function leadDoubles({ world, params }: Ctx): Reply {
  const id = Number(params[0])
  const own = linksOf(world, { type: 'leads', id }).filter((tie) => tie.type === 'contacts')
  /* A deal without a contact, like one that is not there, is a page of 404. */
  if (!exists(world, { type: 'leads', id }) || own.length === 0) return htmlPage(404)
  const group = groups(world).find((ids) => own.some((tie) => ids.includes(tie.id)))
  const doubles = [
    ...new Set(
      (group ?? []).flatMap((contact) =>
        linksOf(world, { type: 'contacts', id: contact })
          .filter((tie) => tie.type === 'leads' && tie.id !== id && exists(world, tie))
          .map((tie) => tie.id),
      ),
    ),
  ]
  if (!group || doubles.length === 0) return { status: 204 }
  return answer({ doubles, group_uuids: [uuid(group[0]!)] })
}

/** A moment in the account's clock, `31.12.2026 17:30`. */
export function written(world: World, seconds: number): { day: string; minute: string } {
  const zone = world.account.datetime_settings.timezone!
  const wall = new Date(seconds * 1000 + zoneOffset(seconds * 1000, zone)).toISOString()
  const day = `${wall.slice(8, 10)}.${wall.slice(5, 7)}.${wall.slice(0, 4)}`
  return { day, minute: `${day} ${wall.slice(11, 16)}` }
}

const UNITED = new Set(['multiselect', 'multitext'])
const IN_PARTS = new Set(['multiselect', 'multitext', 'smart_address', 'legal_entity'])

/* The values of a field as `info` tells them; `undefined`: it does not offer the field at all. */
function offered(world: World, { field_type, values }: CustomFieldValue): unknown {
  const [first] = values
  if (field_type === 'file') return undefined
  if (field_type === 'chained_list') return { 1: { ...first } }
  if (field_type === 'multiselect') return values.map(({ value }) => ({ value, text: value, checked: true }))
  if (field_type === 'multitext') {
    return values.map(({ value, enum_code }) => ({
      value: escaped(JSON.stringify({ DESCRIPTION: enum_code, VALUE: value })),
      checked: true,
    }))
  }
  if (field_type === 'smart_address') {
    const parts = Object.fromEntries(values.map(({ value, enum_code }) => [enum_code, { VALUE: value }]))
    return [{ value: escaped(JSON.stringify(parts)) }]
  }
  if (field_type === 'legal_entity') return [{ value: escaped(JSON.stringify(values.map(({ value }) => value))) }]
  if (field_type === 'checkbox') return [{ value: 1 }]
  if (field_type === 'date' || field_type === 'birthday') return [{ value: written(world, Number(first!.value)).day }]
  if (field_type === 'date_time') return [{ value: written(world, Number(first!.value)).minute }]
  return [{ value: String(first!.value) }]
}

/* A moment of creation as `info` writes it, `2026-12-31 17:30:00` of the account's clock, and back. */
function stamp(world: World, seconds: number): string {
  const zone = world.account.datetime_settings.timezone!
  const wall = new Date(seconds * 1000 + zoneOffset(seconds * 1000, zone)).toISOString()
  return `${wall.slice(0, 10)} ${wall.slice(11, 19)}`
}

function unstamp(world: World, text: string): number {
  const wall = Date.parse(`${text.replace(' ', 'T')}Z`)
  return (wall - zoneOffset(wall, world.account.datetime_settings.timezone!)) / 1000
}

interface Compared {
  controls: Record<string, { name: string; object: string }>
  compare_values: Record<string, Record<number, { values: unknown; settings: never[] }>>
}

function compared(world: World, type: EntityType, cards: Card[]): Compared {
  const result: Compared = { controls: {}, compare_values: {} }
  const put = (key: string, card: Card, object: string, name: string, values: unknown) => {
    if (values === undefined) return
    result.controls[key] = { name, object }
    ;(result.compare_values[key] ??= {})[card.id] = { values, settings: [] }
  }
  for (const card of cards) {
    const ties = linksOf(world, { type, id: card.id }).filter((tie) => exists(world, tie))
    const one = (key: string, object: string, value: unknown) =>
      put(key, card, object, `result_element[${key}]`, [{ value }])
    one('NAME', 'radio', escaped(card.name))
    one('MAIN_USER_ID', 'text', String(card.responsible_user_id))
    one('DATE_CREATE', type === 'leads' ? 'radio' : 'text', stamp(world, card.created_at))
    if (type === 'leads') {
      const lead = card as Lead
      one('PRICE', 'radio', `${lead.price} ₽`)
      one('STATUS', 'radio', String(lead.status_id))
    }
    if (card._embedded.tags.length > 0) {
      const tags = card._embedded.tags.map((tag) => ({ value: tag.id, text: tag.name, checked: true }))
      put('TAGS', card, 'checkbox', 'result_element[TAGS][]', tags)
    }
    for (const field of card.custom_fields_values ?? []) {
      const key = `cfv_${field.field_id}`
      const object =
        field.field_type === 'chained_list' ? 'chained_list' : UNITED.has(field.field_type) ? 'checkbox' : 'radio'
      const name = `result_element[cfv][${field.field_id}]${IN_PARTS.has(field.field_type) ? '[]' : ''}`
      put(key, card, object, name, offered(world, field))
    }
    const tied = (other: EntityType, key: string) => {
      const ids = ties.filter((tie) => tie.type === other).map((tie) => tie.id)
      if (ids.length > 0) {
        const values = [{ value: Object.fromEntries(ids.map((id) => [id, {}])), label: '' }]
        put(key, card, 'checkbox', `result_element[${key}][]`, values)
      }
    }
    if (type === 'leads') tied('contacts', 'CONTACTS')
    if (type === 'contacts') tied('leads', 'LEADS')
    const company = ties.find((tie) => tie.type === 'companies')
    if (company && type !== 'companies') one('COMPANY_UID', 'radio', company.id)
  }
  return result
}

const cardsNamed = (world: World, type: EntityType, ids: number[]) =>
  ids.flatMap((id) => live(world, type).find((card) => card.id === id) ?? [])

export function mergeInfo({ world, params, body }: Ctx): Reply {
  const type = params[0] as EntityType
  const cards = cardsNamed(world, type, listOf(at(body, 'id')).map(Number))
  const elements = cards.map((card) => card.id)
  return answer({ status: 'success', response: { elements, ...compared(world, type, cards) } })
}

/* What the form says of a field, back into the values of a card. */
function read(world: World, field: CustomField, given: unknown): FieldValue[] {
  const texts = listOf(given).map(String)
  const zone = world.account.datetime_settings.timezone!
  const option = (text: string): FieldValue[] => {
    const found = field.enums?.find((one) => one.value === text)
    return found ? [{ value: found.value, enum_id: found.id }] : []
  }
  return texts.flatMap((text): FieldValue[] => {
    switch (field.type) {
      case 'select':
      case 'radiobutton':
      case 'multiselect':
        return option(text)
      case 'multitext': {
        const { DESCRIPTION, VALUE } = JSON.parse(text) as { DESCRIPTION: string; VALUE: string }
        const kind = field.enums?.find((one) => one.value === DESCRIPTION)
        return [{ value: VALUE, enum_id: kind?.id, enum_code: DESCRIPTION }]
      }
      case 'smart_address':
        return Object.entries(JSON.parse(text) as Record<string, { VALUE: string }>).map(([code, part]) => ({
          value: part.VALUE,
          enum_id: field.enums?.find((one) => one.value === code)?.id,
          enum_code: code,
        }))
      case 'legal_entity':
        return (JSON.parse(text) as unknown[]).map((value) => ({ value }))
      case 'checkbox':
        return [{ value: true }]
      case 'date':
      case 'birthday':
      case 'date_time': {
        const parts = /^(?<d>\d\d)\.(?<m>\d\d)\.(?<y>\d{4})(?: (?<time>\d\d:\d\d))?$/u.exec(text)?.groups
        if (!parts) return []
        const wall = Date.parse(`${parts.y}-${parts.m}-${parts.d}T${parts.time ?? '00:00'}:00Z`)
        return [{ value: (wall - zoneOffset(wall, zone)) / 1000 }]
      }
      default:
        return [{ value: text }]
    }
  })
}

interface Before {
  type: EntityType
  survivor: number
  ids: number[]
  cards: Card[]
  links: World['links']
  elements: World['elementLinks']
  tasks: World['tasks'] extends Map<number, infer T> ? T[] : never
  /** Of the cards that go. */
  notes: Note[]
  made: number[]
  madeNotes: number[]
  undone?: boolean
}

const singular = (type: EntityType): string => ONE[type].toLowerCase()

/* A tie made or undone is told on both its sides. */
function tellTie(world: World, type: 'entity_linked' | 'entity_unlinked', link: World['links'][number], now: number) {
  const ends: [Ref, Ref] = [
    { type: link.entity_type, id: link.entity_id },
    { type: link.to_entity_type, id: link.to_entity_id },
  ]
  for (const [side, other] of [ends, [ends[1], ends[0]] as const]) {
    const values = [{ link: { entity: { type: singular(other.type), id: other.id } } }]
    emit(world, type, side, now, type === 'entity_linked' ? { after: values } : { before: values })
  }
}

const merges = new WeakMap<World, Map<string, Before>>()

function join(ctx: Ctx, type: EntityType, ids: number[], form: unknown): void {
  const { world, now } = ctx
  const survivor = Number(at(form, 'ID'))
  const cards = cardsNamed(world, type, ids)
  const card = cards.find((one) => one.id === survivor)!
  const mine = (ref: { entity_type: string; entity_id: number }) =>
    ref.entity_type === type && ids.includes(ref.entity_id)
  const touches = (link: World['links'][number]) =>
    mine(link) || (link.to_entity_type === type && ids.includes(link.to_entity_id))
  const before: Before = {
    type,
    survivor,
    ids,
    cards: structuredClone(cards),
    links: structuredClone(world.links.filter(touches)),
    elements: structuredClone(world.elementLinks.filter(mine)),
    tasks: structuredClone([...world.tasks.values()].filter(mine as never)),
    notes: structuredClone(
      [...world.notes.values()].filter((note) => mine(note as never) && note.entity_id !== survivor),
    ),
    made: [],
    madeNotes: [],
  }
  const hash = randomBytes(20).toString('hex')
  const known = merges.get(world) ?? new Map<string, Before>()
  merges.set(world, known.set(hash, before))

  const ties = (other: EntityType) =>
    ids.flatMap((id) =>
      linksOf(world, { type, id })
        .filter((tie) => tie.type === other)
        .map((tie) => tie.id),
    )
  const named = (key: string) => listOf(at(form, key)).map(Number)
  const linked: Ref[] = [
    ...(type === 'leads' ? named('CONTACTS').map((id): Ref => ({ type: 'contacts', id })) : []),
    ...(type === 'contacts' ? named('LEADS').map((id): Ref => ({ type: 'leads', id })) : []),
    ...(type !== 'companies' ? named('COMPANY_UID').map((id): Ref => ({ type: 'companies', id })) : []),
    ...(type === 'companies' ? ties('leads').map((id): Ref => ({ type: 'leads', id })) : []),
    ...(type === 'companies' ? ties('contacts').map((id): Ref => ({ type: 'contacts', id })) : []),
  ]
  const main = before.links.find((link) => link.entity_id === survivor && link.metadata?.main_contact)?.to_entity_id
  world.links = world.links.filter((link) => !touches(link))
  for (const other of linked.toSorted((a, b) => Number(b.id === main) - Number(a.id === main)))
    addLink(world, { type, id: survivor }, other)

  const title = at(form, 'NAME')
  card.name = typeof title === 'string' ? title : type === 'leads' ? `Сделка #${survivor}` : ''
  card.responsible_user_id = Number(at(form, 'MAIN_USER_ID') ?? world.account.current_user_id)
  card.updated_at = now
  const born = at(form, 'DATE_CREATE')
  if (typeof born === 'string') card.created_at = unstamp(world, born)
  const tags = named('TAGS')
  const everyTag = cards.flatMap((one) => one._embedded.tags)
  card._embedded.tags = tags.flatMap((id) => everyTag.find((tag) => tag.id === id) ?? [])
  if (type === 'leads') {
    const lead = card as Lead
    const price = at(form, 'PRICE')
    lead.price = typeof price === 'string' ? Number.parseInt(price, 10) : 0
    lead.status_id = Number(at(form, 'STATUS') ?? lead.status_id)
    lead.pipeline_id = Number(at(form, 'PIPELINE_ID') ?? lead.pipeline_id)
    lead.loss_reason_id = null
    /* A closed stage brings the moment of the card it is taken from. */
    const closed = cards.find((one) => (one as Lead).status_id === lead.status_id && (one as Lead).closed_at !== null)
    lead.closed_at = CLOSED_STATUSES.includes(lead.status_id) ? ((closed as Lead | undefined)?.closed_at ?? now) : null
  }
  const values = Object.entries((at(form, 'cfv') ?? {}) as Record<string, unknown>).flatMap(([id, given]) => {
    const field = world.fields[type].find((one) => one.id === Number(id))
    if (!field) return []
    const taken = read(world, field, given)
    const { name: field_name, code: field_code, type: field_type } = field
    return taken.length > 0
      ? [{ field_id: field.id, field_name, field_code, field_type, values: taken, is_masked: false }]
      : []
  })
  card.custom_fields_values = values.length > 0 ? values : null

  /* Products of the cards that go are lost, files move, tasks are made anew under other ids, and so are notes: copies
     with their old times, which no event names. */
  world.elementLinks = world.elementLinks.filter((tie) => !mine(tie) || tie.entity_id === survivor)
  for (const note of before.notes) {
    world.notes.delete(note.id)
    world.lastId += 1
    before.madeNotes.push(world.lastId)
    world.notes.set(world.lastId, { ...structuredClone(note), id: world.lastId, entity_id: survivor })
    if (note.note_type !== 'common') continue
    emit(world, 'common_note_deleted', { type, id: note.entity_id }, now, { after: [{ note: { id: note.id } }] })
  }
  for (const tie of world.drive.ties) if (tie.entity === type && ids.includes(tie.entity_id)) tie.entity_id = survivor
  /* The one who merges is named by the events of what goes; what is made anew has no author. A completed task keeps its old
     times, and no `task_completed` tells of the copy: only its result, by whoever completed the task.
     A copy of the list: the loop adds to the map it walks. */
  const by = world.account.current_user_id
  for (const task of Array.from(world.tasks.values())) {
    if (!mine(task as never) || task.entity_id === survivor) continue
    world.tasks.delete(task.id)
    world.lastId += 1
    before.made.push(world.lastId)
    const copy = { type: 'tasks', id: world.lastId } as const
    const updated_at = task.is_completed ? task.updated_at : now
    world.tasks.set(copy.id, { ...task, id: copy.id, entity_id: survivor, updated_at })
    emit(world, 'task_added', copy, now)
    if (!Array.isArray(task.result)) {
      const completed = world.events.findLast((one) => one.type === 'task_completed' && one.entity_id === task.id)
      const note = { id: nextId(world, world.notes), text: task.result.text }
      emit(world, 'task_result_added', copy, now, { after: [{ note }], by: completed?.created_by ?? task.updated_by })
    }
    emit(world, 'task_deleted', { type: 'tasks', id: task.id }, now, { by })
  }
  const keyOf = (link: World['links'][number]) =>
    `${link.entity_type}:${link.entity_id}:${link.to_entity_type}:${link.to_entity_id}`
  const had = new Set(before.links.map(keyOf))
  const has = world.links.filter(touches)
  const kept = new Set(has.map(keyOf))
  for (const link of before.links) if (!kept.has(keyOf(link))) tellTie(world, 'entity_unlinked', link, now)
  for (const link of has) if (!had.has(keyOf(link))) tellTie(world, 'entity_linked', link, now)
  /* A buyer's ties go to the card that stays by themselves. */
  for (const tie of world.customerLinks) {
    if (tie.to_entity_type === type && ids.includes(tie.to_entity_id)) tie.to_entity_id = survivor
  }
  for (const gone of cards) {
    if (gone.id === survivor) continue
    gone.is_deleted = true
    emit(world, `${singular(type)}_deleted`, { type, id: gone.id }, now)
  }
  emit(world, 'entity_merged', { type, id: survivor }, now, { by })
}

export function mergeSave(ctx: Ctx): Reply {
  const { world, params, body } = ctx
  const type = params[0] as EntityType
  const ids = listOf(at(body, 'id')).map(Number)
  const form = at(body, 'result_element')
  if (ids.length < 2) return started(ctx, { code: 298 }, 400)
  if (at(form, 'ID') === undefined) return started(ctx, { code: 285 }, 400)
  const run = () => {
    if (cardsNamed(world, type, ids).length !== ids.length || !ids.includes(Number(at(form, 'ID'))))
      return { status: 4 as const, total: 0, processed: 0 }
    join(ctx, type, ids, form)
    return { status: 3 as const, total: 5, processed: 5 }
  }
  return started(ctx, { job: startJob(world, run) }, 202)
}

function takeApart(ctx: Ctx, before: Before): void {
  const { world } = ctx
  const { type, survivor, ids } = before
  const mine = (ref: { entity_type: string; entity_id: number }) =>
    ref.entity_type === type && ids.includes(ref.entity_id)
  for (const saved of before.cards) {
    const now = world[type].get(saved.id)!
    const restored = structuredClone(saved)
    /* The card that stayed keeps the merged name; every value of its fields is as before. */
    if (saved.id === survivor) restored.name = now.name
    world[type].set(saved.id, restored as never)
  }
  world.links = [
    ...world.links.filter((link) => !(mine(link) || (link.to_entity_type === type && ids.includes(link.to_entity_id)))),
    ...structuredClone(before.links),
  ]
  /* What was tied to the card that stayed after the merge stays too. */
  const added = world.elementLinks.filter((tie) => mine(tie) && tie.entity_id === survivor)
  const restored = structuredClone(before.elements)
  const isNew = (tie: World['elementLinks'][number]) =>
    !restored.some((one) => one.entity_id === tie.entity_id && one.element_id === tie.element_id)
  world.elementLinks = [...world.elementLinks.filter((tie) => !mine(tie)), ...restored, ...added.filter(isNew)]
  for (const id of before.made) world.tasks.delete(id)
  for (const task of structuredClone(before.tasks)) world.tasks.set(task.id, task)
  for (const id of before.madeNotes) world.notes.delete(id)
  for (const note of structuredClone(before.notes)) world.notes.set(note.id, note)
  world.drive.ties = world.drive.ties.filter((tie) => !(tie.entity === type && ids.includes(tie.entity_id)))
}

export function unmerge(ctx: Ctx): Reply {
  const before = merges.get(ctx.world)?.get(String(at(ctx.body, 'hash')))
  if (!before || before.undone) return started(ctx, { code: 404 }, 400)
  /* While one undoing is queued amo takes another: only one of the two jobs does anything. */
  const run = () => {
    if (before.undone) return { status: 4 as const, total: 0, processed: 0 }
    takeApart(ctx, before)
    before.undone = true
    return { status: 3 as const, total: 0, processed: 0 }
  }
  return started(ctx, { job: startJob(ctx.world, run) }, 202)
}

/** The page's ties: unlike the API it takes a product with quantity 0. */
export function setLinks(ctx: Ctx): Reply {
  const [link = {}] = Object.values(at(ctx.body, 'request', 'links', 'link') ?? {}) as Record<string, string>[]
  const [type, id] = [link.from as EntityType, Number(link.from_id)]
  ctx.world.elementLinks.push({
    entity_type: type,
    entity_id: id,
    element_id: Number(link.to_id),
    catalog_id: Number(link.to_catalog_id),
    quantity: Number(link.quantity),
  })
  return answer({ response: { links: { link: { links: [link], errors: [] } } } })
}

/** The feed of a card: here only its creation and the merges into it, one entry for each card that has gone. */
export function timeline({ world, params }: Ctx): Reply {
  const [type, id] = [params[0] as EntityType, Number(params[1])]
  const card = world[type].get(id)
  if (!card) return htmlPage(404)
  const entries = [...(merges.get(world) ?? [])]
    .filter(([, before]) => before.type === type && before.survivor === id)
    .flatMap(([unmerge_hash, before], place) =>
      before.ids
        .filter((other) => other !== id)
        .map((other) => ({
          type: 92,
          date_create: card.created_at + place + 1,
          data: { params: { doubles: { base_fields: { id: other } }, unmerge_hash } },
        })),
    )
  return hal({ _embedded: { items: [...entries, { type: 1, date_create: card.created_at, data: {} }] } })
}
