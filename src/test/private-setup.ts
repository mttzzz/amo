// The page's ways to set an account up: departments, kinds of tasks, the archive of pipelines, the look of the board's
// card. How they refuse and cut: docs/private.md.

import { changedView } from './pipelines.ts'
import { htmlPage, isObject, type Ctx, type Reply } from './reply.ts'
import type { CardLook } from './types.ts'

const answer = (json: unknown, status = 200): Reply => ({ status, type: 'application/json', json })

const NO_DEPARTMENT = 'Не существует такой группы для данного аккаунта'

/** A name as amo keeps it: it ends at the first character beyond U+FFFF, and is cut at `limit` characters. */
function kept(name: unknown, limit: number): string {
  if (typeof name !== 'string') return ''
  const end = name.search(/[\u{10000}-\u{10FFFF}]/u)
  return name.slice(0, end < 0 ? limit : Math.min(end, limit))
}

const field = (body: unknown, key: string): unknown => (isObject(body) ? body[key] : undefined)

const text = (value: unknown): string => (typeof value === 'string' || typeof value === 'number' ? String(value) : '')

export function addDepartment({ world, body }: Ctx): Reply {
  const name = kept(field(body, 'name'), 32)
  if (name === '') return answer({ data: 'Имя пустое или слишком короткое' })
  const groups = world.account.users_groups
  const id = Math.max(1000, ...groups.map((group) => group.id)) + 1
  groups.push({ id, name })
  return answer({ status: 'ok', data: { ID: id, NAME: name } })
}

export function renameDepartment({ world, body, params }: Ctx): Reply {
  const name = kept(field(body, 'name'), 32)
  if (name === '') return answer({ data: 'Отсутствует параметр имени или цвета' })
  const group = world.account.users_groups.find(({ id }) => id === Number(params[0]))
  if (!group) return answer({ data: NO_DEPARTMENT })
  group.name = name
  return answer({ data: { ID: group.id, NAME: name }, status: 'ok' })
}

export function removeDepartment({ world, params }: Ctx): Reply {
  const groups = world.account.users_groups
  const at = groups.findIndex(({ id }) => id === Number(params[0]))
  if (at < 0) return answer({ data: NO_DEPARTMENT })
  groups.splice(at, 1)
  return answer({ status: 'ok', data: 'ok' })
}

/** amo's own kinds of tasks have the ids 1 and 2 (and 3). */
const OWN_FROM = 4

export function setTaskTypes({ world, body }: Ctx): Reply {
  const { task_types } = world.account
  if (field(body, 'ACTION') === 'ALL_EDIT') {
    const gone = field(body, 'delete')
    const ids = new Set((Array.isArray(gone) ? gone : []).map(Number))
    world.account.task_types = task_types.filter(({ id }) => id < OWN_FROM || !ids.has(id))
    const left = world.account.task_types.filter(({ id }) => id >= OWN_FROM)
    const told = left.map(({ id, color, icon_id, name }) => [`key_${id}`, { id, color, icon_id, option: name }])
    return answer({ status: 'OK', data: told.length > 0 ? Object.fromEntries(told) : [] })
  }
  const name = kept(field(body, 'NAME'), 16)
  const icon = field(body, 'ICON_ID')
  if (name.trim() === '' || Number(icon ?? 0) >= 100) return answer({ status: 'FAIL', data: [] })
  const color = text(field(body, 'COLOR')).replace(/^#/u, '')
  const id = Math.max(1000, ...task_types.map((type) => type.id)) + 1
  task_types.push({
    id,
    name,
    code: '',
    color: /^[\da-f]{6}$/iu.test(color) ? color : '568FFA',
    icon_id: icon === undefined ? null : Number(icon),
  })
  return answer({ status: 'OK', data: { ID: id } })
}

/** The official PATCH passes `is_archive` over; this one does it. */
export function archivePipeline(ctx: Ctx): Reply {
  const pipeline = ctx.world.pipelines.get(Number(ctx.params[0]))
  const wanted = field(ctx.body, 'is_archive')
  /* A pipeline that is not there, nothing to change and the main one to archive: all a page of fault. */
  if (!pipeline || typeof wanted !== 'boolean' || (wanted && pipeline.is_main)) return htmlPage(500)
  pipeline.is_archive = wanted
  return { status: 200, type: 'application/hal+json', json: changedView(ctx, pipeline) }
}

const empty = () => ({ entity_type: null, field_name: null })

/** amo's usual card: contact, company, date of creation, nothing, name of the deal, nothing, budget. */
const usual = (): CardLook => ({
  show_avatar: false,
  show_last_message: false,
  positions: [
    { entity_type: 1, field_name: 'name' },
    { entity_type: 3, field_name: 'name' },
    { entity_type: 2, field_name: 'date_create' },
    empty(),
    { entity_type: 2, field_name: 'name' },
    empty(),
    { entity_type: 2, field_name: 'budget' },
  ],
})

const hal = (json: unknown, status = 200): Reply => ({
  status,
  type: status < 400 ? 'application/hal+json' : 'application/problem+json',
  json,
})

export function getCardLook({ world, params }: Ctx): Reply {
  /* A pipeline that is not there has the usual look. */
  const tile = world.cardLooks.get(Number(params[0])) ?? usual()
  return hal({ _embedded: { items: { settings: { tile } } } })
}

export function setCardLook({ world, params, body }: Ctx): Reply {
  const tile = field(field(body, 'settings'), 'tile')
  if (!isObject(tile)) return htmlPage(500)
  const refused = hal({ _embedded: { items: { errors: [] } } }, 400)
  const id = Number(params[0])
  const { positions } = tile
  if (!world.pipelines.has(id) || !isObject(positions)) return refused
  const places: CardLook['positions'] = []
  for (let index = 1; index <= 7; index += 1) {
    const place = positions[`position_${index}`]
    if (!isObject(place) || place.field_name === undefined) places.push(empty())
    else if (![1, 2, 3].includes(Number(place.entity_type))) return refused
    else places.push({ entity_type: Number(place.entity_type), field_name: text(place.field_name) })
  }
  const look: CardLook = {
    show_avatar: tile.show_avatar === true,
    show_last_message: tile.show_last_message === true,
    positions: places,
  }
  const targets = tile.apply_for_all === true ? [...world.pipelines.keys()] : [id]
  for (const target of targets) world.cardLooks.set(target, structuredClone(look))
  return hal({ _embedded: { items: { errors: [] } } }, 202)
}
