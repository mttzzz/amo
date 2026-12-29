// amo's own page addresses: what an integration's key opens beside the API, and how they mislead.

import { cardsOf, ONE } from './cards.ts'
import { matches, readFilters } from './list.ts'
import { fail, htmlPage, isObject, refused, type Ctx, type FieldError, type Reply } from './reply.ts'
import type { CustomField, EntityType, Lead, User } from './types.ts'
import { dropUnsorted, emit, ENTITY_TYPES, exists, isIncoming, linksOf, statusOf, CLOSED_STATUSES } from './world.ts'

/** Unlike the API, these addresses answer `application/json`, a refusal too. */
const answer = (json: unknown, status = 200): Reply => ({ status, type: 'application/json', json })

/** amo is PHP: a map with nothing in it is written `[]`. */
const phpMap = (map: object) => (Object.keys(map).length > 0 ? map : [])

/** The value deep in a body, if there is one. */
const at = (value: unknown, ...keys: string[]) =>
  keys.reduce<unknown>((node, key) => (isObject(node) ? node[key] : undefined), value)

/** The ids of `name[]` in a form or of a list in JSON; a nought names nothing. */
function idsIn(value: unknown): string[] {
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
    if (task && mayDelete(ctx, 'tasks', task.responsible_user_id)) done = ctx.world.tasks.delete(task.id)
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
    return answer({ status: 'ok', id })
  }
  if (action !== 'TASK_DELETE') return answer({ status: 'fail' }, 400)
  return world.tasks.delete(id) ? answer({ status: 'ok', id }) : answer({ status: 'fail', id }, 400)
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
      ctx.world.catalogElements.delete(element.id)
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
        if (element.catalog_id === catalog.id) ctx.world.catalogElements.delete(element.id)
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

/** The search of amo's header: a phone by the last nine digits, so with another prefix too; five rows of each. */
export function searchAll(ctx: Ctx): Reply {
  const { world } = ctx
  const term = ctx.query.get('term')?.trim() ?? ''
  const found = (type: EntityType, hit: (id: number) => boolean) =>
    [...cardsOf(ctx, type).values()]
      .filter((card) => !card.is_deleted && term !== '' && (matches(card, term, 9) || hit(card.id)))
      .toSorted((a, b) => b.id - a.id)
  const contacts = found('contacts', () => false)
  const companies = found('companies', () => false)
  const people = new Set([
    ...contacts.map((one) => `contacts:${one.id}`),
    ...companies.map((one) => `companies:${one.id}`),
  ])
  // A deal is found by its contacts and its company as well.
  const leads = found('leads', (id) =>
    linksOf(world, { type: 'leads', id }).some((tie) => people.has(`${tie.type}:${tie.id}`)),
  )

  const row = (lead: Lead) => {
    const status = statusOf(world, lead.pipeline_id, lead.status_id)!
    const tied = linksOf(world, { type: 'leads', id: lead.id }).filter((tie) => exists(world, tie))
    const contact =
      tied.find((tie) => tie.type === 'contacts' && tie.metadata?.main_contact) ??
      tied.find((tie) => tie.type === 'contacts')
    const company = tied.find((tie) => tie.type === 'companies')
    return {
      id: lead.id,
      name: lead.name,
      pipeline_id: lead.pipeline_id,
      pipeline_name: world.pipelines.get(lead.pipeline_id)!.name,
      status: { name: status.name, color: status.color },
      ...(contact ? { contact_name: world.contacts.get(contact.id)!.name } : {}),
      ...(company ? { company_name: world.companies.get(company.id)!.name } : {}),
    }
  }
  const named = (cards: { id: number; name: string }[]) => cards.slice(0, 5).map(({ id, name }) => ({ id, name }))
  // A section without a find is absent.
  const items = {
    ...(leads.length > 0 ? { leads: { other: (leads.slice(0, 5) as Lead[]).map(row) } } : {}),
    ...(contacts.length > 0 ? { contacts: named(contacts) } : {}),
    ...(companies.length > 0 ? { companies: named(companies) } : {}),
  }
  const count = {
    leads: { total: leads.length },
    contacts: contacts.length,
    companies: companies.length,
    customers: 0,
    talks: 0,
  }
  return answer({ response: { count, term, items: phpMap(items), server_time: ctx.now } })
}

/** How many deals stand in the stages named by `filter[pipe][p][]`; without them, and of no pipeline, nothing. */
export function sumStages(ctx: Ctx): Reply {
  const { world } = ctx
  const pipeline = world.pipelines.get(Number(ctx.params[0]))
  const wanted = pipeline ? idsIn(at(ctx.body, 'filter', 'pipe', String(pipeline.id))) : []
  let all = 0
  const sums = wanted.map((id) => {
    const status = pipeline!._embedded.statuses.find((one) => one.id === Number(id))
    const words = { leads_numeral: 'сделок', price_formated: '0 ₽' }
    // Of a stage that is not in the pipeline amo says no more than that, not even which it is.
    if (!status) return words
    let count = 0
    let price = 0
    for (const lead of world.leads.values()) {
      if (lead.is_deleted || lead.pipeline_id !== pipeline!.id || lead.status_id !== status.id) continue
      count += 1
      price += lead.price
    }
    all += count
    return {
      status: status.id,
      count,
      total_price: price,
      total_price_with_minor_units: price === 0 ? '0.0' : String(price),
      ...words,
      price_formated: `${price} ₽`,
      count_block_by_limits: 0,
      type: status.type,
    }
  })
  return answer({ leads_by_status: sums, all_count: all, count_block_by_limits: 0 })
}

const live = <T extends { is_deleted: boolean }>(cards: Map<number, T>) =>
  [...cards.values()].filter((card) => !card.is_deleted)

/** What the plan allows, from the seed, and what is used up, counted. */
export function getLimits({ world }: Ctx): Reply {
  const used = {
    // [INFERENCE] open deals and people; what lies among the incoming requests is not counted.
    leads: live(world.leads).filter((lead) => !CLOSED_STATUSES.includes(lead.status_id) && !isIncoming(world, lead))
      .length,
    contacts: live(world.contacts).filter((contact) => !contact.is_unsorted).length + live(world.companies).length,
    users: [...world.users.values()].filter((user) => user.rights.is_active && !user.rights.is_free).length,
    custom_fields: ENTITY_TYPES.reduce((sum, type) => sum + world.fields[type].length, 0),
    pipelines: world.pipelines.size,
  }
  const entry = (current: number, limit: number) => ({
    current,
    limit,
    percent_spent: limit > 0 ? Math.round((current * 100) / limit) : 0,
  })
  const names = ['leads', 'contacts', 'users', 'custom_fields', 'pipelines'] as const
  return answer(Object.fromEntries(names.map((name) => [name, entry(used[name], world.limits[name])])))
}

const letter = (yes: unknown) => (yes ? 'Y' : 'N')

const amojoOf = (user: User) => user.amojo_id ?? `00000000-0000-4000-8000-${String(user.id).padStart(12, '0')}`

/** The people of the account; those switched off are not among them. */
export function getManagers({ world }: Ctx): Reply {
  const managers = [...world.users.values()]
    .filter((user) => user.rights.is_active)
    .map((user) => [
      user.id,
      {
        id: String(user.id),
        title: user.name,
        option: user.name,
        active: true,
        login: user.email,
        status: 'OK',
        is_admin: letter(user.rights.is_admin),
        free_user: letter(user.rights.is_free),
        amojo_id: amojoOf(user),
        amo_profile_id: amojoOf(user),
        avatar: '',
        theme: 0,
        phone: user.phone_number ?? '',
        license_type: null,
        group: `group_${user.rights.group_id ?? 0}`,
      },
    ])
  const groups = world.account.users_groups.map((group) => [`group_${group.id}`, group.name])
  return answer({ managers: Object.fromEntries(managers), groups: Object.fromEntries(groups) })
}

/** The types of fields by their old numbers. */
const TYPE_NUMBERS: Record<string, number> = {
  text: 1,
  numeric: 2,
  checkbox: 3,
  select: 4,
  multiselect: 5,
  date: 6,
  url: 7,
  multitext: 8,
  textarea: 9,
  radiobutton: 10,
  streetaddress: 11,
  smart_address: 13,
  birthday: 14,
  legal_entity: 15,
  date_time: 19,
  price: 20,
  tracking_data: 21,
  file: 25,
}

function oldField(ctx: Ctx, field: CustomField) {
  const { id, name, code, type, sort, is_api_only, enums } = field
  return {
    id: String(id),
    name,
    code: code ?? '',
    type_id: String(TYPE_NUMBERS[type] ?? type),
    multiple: letter(type === 'multitext' || type === 'multiselect'),
    disabled: is_api_only ? '1' : '0',
    sort,
    account_id: ctx.world.account.id,
    ...(enums ? { enums: phpMap(Object.fromEntries(enums.map((one) => [one.id, one.value]))) } : {}),
  }
}

/** The whole account at once, in the shapes of the old API. */
export function getCurrent(ctx: Ctx): Reply {
  const { account, users, fields, pipelines, limits } = ctx.world
  const person = (user: User) => ({
    id: String(user.id),
    name: user.name,
    login: user.email,
    language: user.lang,
    phone_number: user.phone_number ?? '',
    active: user.rights.is_active,
    free_user: Boolean(user.rights.is_free),
    is_admin: letter(user.rights.is_admin),
    group_id: user.rights.group_id ?? 0,
  })
  const allPipelines = [...pipelines.values()].map((pipeline) => {
    const statuses = pipeline._embedded.statuses.map((status) => [
      status.id,
      {
        id: status.id,
        name: status.name,
        pipeline_id: pipeline.id,
        sort: status.sort,
        color: status.color,
        editable: letter(status.is_editable),
        type: status.type,
      },
    ])
    const { id, name, sort, is_main, is_unsorted_on, is_archive } = pipeline
    const shown = { id, value: id, label: name, name, sort, is_main, is_unsorted_on, is_archive }
    return [id, { ...shown, statuses: Object.fromEntries(statuses) }]
  })
  const fieldsOf = (type: EntityType) => fields[type].map((field) => oldField(ctx, field))
  return answer({
    response: {
      account: {
        id: String(account.id),
        name: account.name,
        subdomain: account.subdomain,
        currency: account.currency,
        currency_symbol: account.currency_symbol,
        timezone: account.datetime_settings.timezone,
        language: account.language,
        country: account.country.toLowerCase(),
        date_pattern: account.datetime_settings.date_pattern,
        current_user: account.current_user_id,
        unsorted_on: letter(account.is_unsorted_on),
        customers_mode: account.customers_mode,
        loss_reasons_enabled: account.is_loss_reason_enabled,
        users: [...users.values()].map(person),
        limits: { users_count: limits.users, contacts_count: limits.contacts, active_deals_count: limits.leads },
        groups: account.users_groups,
        custom_fields: {
          leads: fieldsOf('leads'),
          contacts: fieldsOf('contacts'),
          companies: fieldsOf('companies'),
          customers: [],
        },
        pipelines: phpMap(Object.fromEntries(allPipelines)),
        task_types: account.task_types.map(({ id, name, code }) => ({ id, name, code })),
      },
      server_time: ctx.now,
    },
  })
}

export function renameSource(ctx: Ctx): Reply {
  const source = ctx.world.sources.get(Number(ctx.params[0]))
  if (!source) return htmlPage(404)
  const name = at(ctx.body, 'name')
  if (typeof name !== 'string' || !name) {
    const errors: FieldError[] = []
    fail(errors, 'FieldMissing', 'name')
    return refused([{ request_id: '0', errors }])
  }
  source.name = name
  return answer(source)
}
