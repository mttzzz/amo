// What amo's page deletes and brings back: cards, tasks, notes, lists and tags, where the API cannot.

import { cardsOf, ONE } from './cards.ts'
import { dropElement } from './links.ts'
import { readFilters } from './list.ts'
import { answer, at, phpMap } from './private-reply.ts'
import { htmlPage, isObject, type Ctx, type Reply } from './reply.ts'
import type { EntityType, Note, Task, World } from './types.ts'
import { dropUnsorted, emit, ENTITY_TYPES, type Ref } from './world.ts'

/** The ids of `name[]` in a form or of a list in JSON; a nought names nothing. */
export function idsIn(value: unknown): string[] {
  const list: unknown[] = Array.isArray(value) ? value : [value]
  const ids = list.flatMap((id) => (typeof id === 'string' || typeof id === 'number' ? [String(id)] : []))
  return [...new Set(ids)].filter((id) => id !== '' && id !== '0')
}

/** Whether the key's user may delete this, by amo's rights: `A` all, `M` his own, `G` his group's, `D` none. */
function mayDelete({ world }: Ctx, section: EntityType | 'tasks', owner: number): boolean {
  const me = world.users.get(world.account.current_user_id)!
  const rights = me.rights[section]
  const level = isObject(rights) ? rights.delete : 'A'
  if (level === 'M') return owner === me.id
  if (level === 'G') return world.users.get(owner)?.rights.group_id === me.rights.group_id
  return level !== 'D'
}

/** To amo contacts and companies are one table. */
const tableOf = (section: EntityType): EntityType[] => (section === 'leads' ? ['leads'] : ['contacts', 'companies'])

/* The tasks and notes of a card in the bin: amo lists none of them until the card is back. */
const binned = new WeakMap<World, Map<string, { tasks: Task[]; notes: Note[] }>>()

/* A company into the bin or out of it moves its deals, a contact does not. */
function touchDeals({ world, now }: Ctx, type: EntityType, company: number): void {
  if (type !== 'companies') return
  for (const link of world.links) {
    if (link.entity_type !== 'leads' || link.to_entity_type !== 'companies' || link.to_entity_id !== company) continue
    const deal = world.leads.get(link.entity_id)
    if (deal?.is_deleted === false) deal.updated_at = now
  }
}

function takeAway({ world, now }: Ctx, type: EntityType, id: number): void {
  const isOfIt = (one: Task | Note) => one.entity_type === type && one.entity_id === id
  const tasks = [...world.tasks.values()].filter((task) => isOfIt(task))
  const notes = [...world.notes.values()].filter((note) => isOfIt(note))
  for (const task of tasks) {
    world.tasks.delete(task.id)
    emit(world, 'task_deleted', { type: 'tasks', id: task.id }, now)
  }
  /* amo tells of the deletion of a common note alone. */
  for (const note of notes) {
    world.notes.delete(note.id)
    if (note.note_type !== 'common') continue
    emit(world, 'common_note_deleted', { type, id }, now, { after: [{ note: { id: note.id } }] })
  }
  const bin = binned.get(world) ?? new Map<string, { tasks: Task[]; notes: Note[] }>()
  binned.set(world, bin.set(`${type}:${id}`, { tasks, notes }))
}

/* They come back without a word: a completed task with its old time, the others as changed now. */
function bringBack({ world, now }: Ctx, type: EntityType, id: number): void {
  const kept = binned.get(world)?.get(`${type}:${id}`)
  for (const task of kept?.tasks ?? [])
    world.tasks.set(task.id, task.is_completed ? task : { ...task, updated_at: now })
  for (const note of kept?.notes ?? []) world.notes.set(note.id, { ...note, updated_at: now })
  binned.get(world)?.delete(`${type}:${id}`)
}

/**
 * `multiple/delete`: into the bin. The address of contacts deletes a company with the id as well and the reverse, both
 * say «контакта», and `fail` does not mean that nothing has happened.
 */
export function deleteCards(ctx: Ctx): Reply {
  const { world, now } = ctx
  const section = ctx.params[0] as EntityType
  const ids = idsIn(at(ctx.body, 'ID'))
  if (ids.length === 0) return answer([])
  let deleted = 0
  for (const id of ids) {
    let found = false
    for (const type of tableOf(section)) {
      const card = cardsOf(ctx, type).get(Number(id))
      if (!card || card.is_deleted || !mayDelete(ctx, type, card.responsible_user_id)) continue
      // The removal of the deal of an incoming request declines it.
      if (type === 'leads') dropUnsorted(world, card.id)
      Object.assign(card, { is_deleted: true, updated_at: now, updated_by: 0 })
      emit(world, `${ONE[type].toLowerCase()}_deleted`, { type, id: card.id }, now)
      takeAway(ctx, type, card.id)
      touchDeals(ctx, type, card.id)
      found = true
    }
    if (found) deleted += 1
  }
  const kept = ids.length - deleted
  const single = deleted % 10 === 1 && deleted % 100 !== 11
  const noun = section === 'leads' ? (single ? 'сделки' : 'сделок') : single ? 'контакта' : 'контактов'
  const done = `Удаление прошло успешно для ${deleted} ${noun}`
  if (kept === 0) return answer({ status: 'success', message: done })
  const rest = 'Для удаления остальных недостаточно прав'
  const partly = `${done}. ${rest}`
  if (section === 'leads') {
    if (deleted === 0) return answer({ status: 'fail', errors: ['Недостаточно прав для удаления сделки'] })
    return answer({ status: 'fail', errors: [rest], message: partly })
  }
  const errors = Array.from({ length: kept }, () => 'Недостаточно прав для удаления контакта')
  return answer({ status: 'fail', errors, message: deleted === 0 ? 'Недостаточно прав для удаления' : partly })
}

export function deleteTasks(ctx: Ctx): Reply {
  let done = false
  for (const id of idsIn(at(ctx.body, 'ID'))) {
    const task = ctx.world.tasks.get(Number(id))
    if (task && mayDelete(ctx, 'tasks', task.responsible_user_id)) {
      done = ctx.world.tasks.delete(task.id)
      emit(ctx.world, 'task_deleted', { type: 'tasks', id: task.id }, ctx.now)
    }
  }
  const message = done ? 'Действие выполнено успешно' : 'Действие не выполнено'
  return answer({ response: [], status: done ? 'success' : 'fail', message })
}

/** `edit2.php`: one note or task, for good. */
export function editOne(ctx: Ctx): Reply {
  const { world } = ctx
  const id = Number(at(ctx.body, 'ID'))
  const action = at(ctx.body, 'ACTION')
  if (action === 'NOTE_DELETE') {
    const note = world.notes.get(id)
    if (!note) return answer({ status: 'no note', id })
    // A note of amo's own cannot be deleted.
    if (note.note_type === 'service_message') return answer({ status: 'fail', id }, 400)
    world.notes.delete(id)
    /* amo tells of the deletion of a common note alone. */
    if (note.note_type === 'common') {
      const card = { type: note.entity_type as EntityType, id: note.entity_id }
      emit(world, 'common_note_deleted', card, ctx.now, { after: [{ note: { id } }] })
    }
    return answer({ status: 'ok', id })
  }
  if (action !== 'TASK_DELETE') return answer({ status: 'fail' }, 400)
  if (!world.tasks.delete(id)) return answer({ status: 'fail', id }, 400)
  emit(world, 'task_deleted', { type: 'tasks', id }, ctx.now)
  return answer({ status: 'ok', id })
}

/* A contact out of the bin is tied to its deals again, and amo says so on both sides. A company is too, but of that
   no event tells: its deals' `updated_at` does. */
function tellReturnedTies({ world, now }: Ctx, contact: number): void {
  for (const link of world.links) {
    if (link.entity_type !== 'leads' || link.to_entity_type !== 'contacts' || link.to_entity_id !== contact) continue
    if (world.leads.get(link.entity_id)?.is_deleted !== false) continue
    const tell = (side: Ref, other: Ref) =>
      emit(world, 'entity_linked', side, now, {
        after: [{ link: { entity: { type: ONE[other.type].toLowerCase(), id: other.id } } }],
      })
    const ends: [Ref, Ref] = [
      { type: 'contacts', id: contact },
      { type: 'leads', id: link.entity_id },
    ]
    tell(ends[0], ends[1])
    tell(ends[1], ends[0])
  }
}

/** Out of the bin. Companies come back through `contacts`; an address of their own amo has not. */
export function restoreCards(ctx: Ctx): Reply {
  const section = ctx.params[0] as EntityType
  if (section === 'companies') return htmlPage(404)
  let count = 0
  for (const id of idsIn(at(ctx.body, 'IDS'))) {
    let found = false
    for (const type of tableOf(section)) {
      const card = cardsOf(ctx, type).get(Number(id))
      if (!card?.is_deleted) continue
      Object.assign(card, { is_deleted: false, updated_at: ctx.now })
      emit(ctx.world, `${ONE[type].toLowerCase()}_restored`, { type, id: card.id }, ctx.now)
      bringBack(ctx, type, card.id)
      if (type === 'contacts') tellReturnedTies(ctx, card.id)
      touchDeals(ctx, type, card.id)
      found = true
    }
    if (found) count += 1
  }
  return answer({ status: 'OK', count })
}

/** What `catalogs/set` and `catalog_elements/set` answer about a deletion: success and failure inside one 200. */
function removed(ctx: Ctx, section: string, deleted: object, errors: object): Reply {
  const told = { [section]: phpMap(deleted), errors: phpMap(errors) }
  return answer({ response: { [section]: { delete: told }, server_time: ctx.now } })
}

export function deleteElements(ctx: Ctx): Reply {
  const deleted: Record<string, unknown> = {}
  const errors: Record<string, unknown> = {}
  for (const id of idsIn(at(ctx.body, 'request', 'catalog_elements', 'delete'))) {
    const element = ctx.world.catalogElements.get(Number(id))
    if (!element) errors[id] = { id, code: 404, message: 'Error 282.' }
    else {
      dropElement(ctx, element.id)
      deleted[id] = { id: element.id, catalog_id: element.catalog_id, name: element.name }
    }
  }
  return removed(ctx, 'catalog_elements', deleted, errors)
}

export function deleteCatalog(ctx: Ctx): Reply {
  const wanted = at(ctx.body, 'request', 'catalogs', 'delete')
  // One at a time: a list of them breaks amo.
  if (Array.isArray(wanted)) return htmlPage(500)
  const deleted: Record<string, unknown> = {}
  const errors: Record<string, unknown> = {}
  for (const id of idsIn(wanted)) {
    const catalog = ctx.world.catalogs.get(Number(id))
    if (!catalog) errors[id] = { id: Number(id), code: 404, message: 'Catalog not found' }
    else {
      ctx.world.catalogs.delete(catalog.id)
      for (const element of ctx.world.catalogElements.values())
        if (element.catalog_id === catalog.id) dropElement(ctx, element.id)
      deleted[id] = { id: catalog.id, name: catalog.name }
    }
  }
  return removed(ctx, 'catalogs', deleted, errors)
}

/** Tags off the whole account, and so off every card. */
export function deleteTags(ctx: Ctx): Reply {
  const { world } = ctx
  const ids = new Set(
    readFilters(ctx.query)
      .get('id')
      ?.map((part) => Number(part.value)),
  )
  let found = false
  for (const type of ENTITY_TYPES) {
    const rest = world.tags[type].filter((tag) => !ids.has(tag.id))
    found ||= rest.length < world.tags[type].length
    world.tags[type] = rest
    for (const card of cardsOf(ctx, type).values())
      card._embedded.tags = card._embedded.tags.filter((tag) => !ids.has(tag.id))
  }
  if (!found) return { status: 204 }
  const self = { href: `${ctx.origin}/ajax/v3/tags/?${ctx.query}`, method: 'delete' }
  return { status: 202, json: { _links: { self }, status: 202, deleted: true } }
}
