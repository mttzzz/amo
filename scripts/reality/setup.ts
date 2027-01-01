import { ACCOUNT_WITH, type Amo } from '../../src/index.ts'
import { createPrivate, type Private } from '../../src/private/index.ts'
import { first, type Json, refusal, type Reply, type Section, type Side, type Tell } from './side.ts'

/* HOW AN ACCOUNT IS SET UP: fields and their groups, pipelines and stages, reasons of loss, roles, people, widgets, and the
   page's departments, kinds of tasks, archive and card. Only things of our own are changed; reasons of loss are renumbered
   by amo itself at every new one, so the old places are put back. Nobody is written to. */

const PIPELINES = '/api/v4/leads/pipelines'
const FIELDS = '/api/v4/leads/custom_fields'
const GROUPS = `${FIELDS}/groups`
const REASONS = '/api/v4/leads/loss_reasons'
const ROLES = '/api/v4/roles'

/** What the real account has of reasons before we touch it. */
let reasonsBefore: { id: number; name: string; sort: number }[] = []

const RIGHTS = { view: 'A', edit: 'A', add: 'A', delete: 'D', export: 'D' }
const STAGES = [
  { name: 'LIB a', sort: 10, color: '#fffeb2' },
  { name: 'LIB b', sort: 20, color: '#98cbff' },
]

/* amo names its own stages by the account's language, and lists the rights to the account's own stages and lists. */
const OF_THE_ACCOUNT = new Set(['status_rights', 'catalog_rights'])
const STAGE_NAMES: Readonly<Record<string, string>> = {
  Неразобранное: '<incoming>',
  'Incoming leads': '<incoming>',
  'Успешно реализовано': '<won>',
  'Closed - won': '<won>',
  'Закрыто и не реализовано': '<lost>',
  'Closed - lost': '<lost>',
}

/* A group's id, a moment written as text and the address of an account differ between any two. */
function plain(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(plain)
  if (typeof value === 'object' && value !== null)
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !OF_THE_ACCOUNT.has(key))
        /* The page's answers name an id `ID`, which the comparison does not take for one. */
        .map(([key, item]) => [key, key === 'ID' ? '<id>' : plain(item)]),
    )
  if (typeof value !== 'string') return value
  return (STAGE_NAMES[value] ?? value)
    .replace(/^(?:leads|contacts|companies)_\d+$/u, '<group>')
    .replace(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/u, '<moment>')
    .replaceAll(/\d{6,}/gu, '<number>')
}

type Say = (what: string, method: string, path: string, body?: unknown) => Promise<Reply>
const saying =
  ({ ask }: Side, tell: Tell): Say =>
  async (what, method, path, body) => {
    const reply = await ask(method, path, body)
    tell(what, { ...reply, body: plain(reply.body) })
    return reply
  }

const form = (fields: Record<string, string>) => new URLSearchParams(fields)

async function talkFields(side: Side, say: Say): Promise<void> {
  const { name } = side
  const made = await say('a text field', 'POST', FIELDS, [{ name: 'LIB text', type: 'text' }])
  const text = name('<text field>', first(made, 'custom_fields')?.id)
  const chosen = await say('a select', 'POST', FIELDS, [
    { name: 'LIB select', type: 'select', enums: [{ value: 'A' }, { value: 'B' }] },
  ])
  const select = name('<select field>', first(chosen, 'custom_fields')?.id)
  const [a, b] = (first(chosen, 'custom_fields')?.enums ?? []).map((option: Json) => option.id) as number[]
  name('<option A>', a)
  name('<option B>', b)
  await say('a type that is none', 'POST', FIELDS, [{ name: 'LIB x', type: 'nonsense' }])
  await say('one bad of two', 'POST', FIELDS, [
    { name: 'LIB good', type: 'text' },
    { name: 'LIB bad', type: 'select' },
  ])
  await say('a missing field', 'GET', `${FIELDS}/1`)
  await say('a field', 'GET', `${FIELDS}/${text}`)
  await say('options changed', 'PATCH', `${FIELDS}/${select}`, { enums: [{ id: b, value: 'B2' }, { value: 'C' }] })
  await say('a change of nothing', 'PATCH', `${FIELDS}/${text}`, {})
  await say('a change of a missing field', 'PATCH', `${FIELDS}/1`, { name: 'LIB' })

  const group = await say('a group', 'POST', GROUPS, [{ name: 'LIB group', sort: 10 }])
  const id = first(group, 'custom_field_groups')?.id
  await say('the fields of a group', 'PATCH', `${GROUPS}/${id}`, { fields: [select, text] })
  await say('the group', 'GET', `${GROUPS}/${id}`)
  await say('a field after its group took it', 'GET', `${FIELDS}/${text}`)
  await say('an empty write of the field', 'PATCH', FIELDS, [{ id: text }])
  await say('the field after that', 'GET', `${FIELDS}/${text}`)
  await say('a group that is not', 'GET', `${GROUPS}/leads_1`)
  await say('a group removed', 'DELETE', `${GROUPS}/${id}`)
  await say('the group removed again', 'DELETE', `${GROUPS}/${id}`)
  await say('a field removed', 'DELETE', `${FIELDS}/${text}`)
  await say('the field removed again', 'DELETE', `${FIELDS}/${text}`)
  await say('the other field removed', 'DELETE', `${FIELDS}/${select}`)
}

async function talkPipelines(side: Side, say: Say): Promise<void> {
  const { ask, name } = side
  const made = await say('a pipeline', 'POST', PIPELINES, [
    { name: 'LIB pipe', sort: 50, is_main: false, is_unsorted_on: false, _embedded: { statuses: STAGES } },
  ])
  const pipeline = name('<pipeline made>', first(made, 'pipelines')?.id)
  const statuses: Json[] = first(made, 'pipelines')?._embedded?.statuses ?? []
  const own = statuses.filter((stage) => stage.type === 0 && stage.id > 143)
  const a = name('<stage a>', own[0]?.id)
  const b = name('<stage b>', own[1]?.id)
  name('<incoming>', statuses.find((stage) => stage.type === 1)?.id)
  const at = `${PIPELINES}/${pipeline}`
  await say('the pipeline', 'GET', at)
  await say('a missing pipeline', 'GET', `${PIPELINES}/1`)
  await say('a new name of a pipeline', 'PATCH', at, { name: 'LIB renamed' })
  await say('a pipeline with no stages', 'POST', PIPELINES, [{ name: 'LIB none', sort: 60, is_main: false }])
  await say('a stage', 'POST', `${at}/statuses`, [{ name: 'LIB c', sort: 30 }])
  await say('a colour that is none', 'POST', `${at}/statuses`, [{ name: 'LIB d', sort: 40, color: '#000000' }])
  await say('a stage by its name alone', 'PATCH', `${at}/statuses/${a}`, { name: 'LIB a2' })
  await say('the stage with its words', 'PATCH', `${at}/statuses/${a}`, {
    descriptions: [{ level: 'newbie', description: 'first' }],
  })
  await say('the stage read with its words', 'GET', `${at}/statuses/${a}?with=descriptions`)
  await say('a closed stage', 'PATCH', `${at}/statuses/142`, { name: 'LIB' })
  await say('a stage removed', 'DELETE', `${at}/statuses/${b}`)
  await say('the stage removed again', 'DELETE', `${at}/statuses/${b}`)

  const lead = await ask('POST', '/api/v4/leads', [{ name: 'LIB deal', pipeline_id: pipeline, status_id: a }])
  name('<deal>', first(lead, 'leads')?.id)
  await say('a pipeline with a deal is not removed', 'DELETE', at)
  await say('its stage goes with the deal in it', 'DELETE', `${at}/statuses/${a}`)

  const spare = await ask('POST', PIPELINES, [
    { name: 'LIB spare', sort: 70, is_main: false, is_unsorted_on: false, _embedded: { statuses: STAGES } },
  ])
  const other = name('<spare>', first(spare, 'pipelines')?.id)
  const page = `/ajax/leads/pipelines/${other}`
  await say('into the archive', 'PATCH', page, { is_archive: true })
  await say('back from it', 'PATCH', page, { is_archive: false })
  await say('the official word about the archive', 'PATCH', `${PIPELINES}/${other}`, { is_archive: true })
  const tile = `/ajax/v2/pipeline/${other}/settings/tile`
  await say('the usual card', 'GET', tile)
  const place = (field_name: string, entity_type: string) => ({ field_name, entity_type })
  const positions = {
    position_1: place('name', '2'),
    position_2: place('budget', '2'),
    position_3: {},
    position_4: {},
    position_5: {},
    position_6: {},
    position_7: {},
  }
  const look = { show_avatar: true, show_last_message: false, positions, apply_for_all: false }
  await say('a card of our own', 'POST', tile, { settings: { tile: look } })
  await say('the card after that', 'GET', tile)
  await say('the card of no pipeline', 'GET', '/ajax/v2/pipeline/1/settings/tile')
  await say('a card without places', 'POST', tile, {
    settings: { tile: { show_avatar: true, show_last_message: false, apply_for_all: false } },
  })
  await say('the spare removed', 'DELETE', `${PIPELINES}/${other}`)
}

async function talkRest(side: Side, say: Say): Promise<void> {
  const { ask, name } = side
  const reason = await say('a reason of loss', 'POST', REASONS, [{ name: 'LIB reason' }])
  const lost = name('<reason>', first(reason, 'loss_reasons')?.id)
  await say('the reason', 'GET', `${REASONS}/${lost}`)
  await say('a new place without the name', 'PATCH', `${REASONS}/${lost}`, { sort: 7 })
  await say('a new name of a reason', 'PATCH', `${REASONS}/${lost}`, { name: 'LIB other' })
  await say('the reason removed', 'DELETE', `${REASONS}/${lost}`)
  await say('the reason removed again', 'DELETE', `${REASONS}/${lost}`)

  const role = await say('a role', 'POST', ROLES, [
    {
      name: 'LIB role',
      rights: {
        leads: RIGHTS,
        contacts: RIGHTS,
        companies: RIGHTS,
        tasks: { edit: 'A', delete: 'A' },
        mail_access: false,
        catalog_access: false,
      },
    },
  ])
  const own = name('<role>', first(role, 'roles')?.id)
  await say('a change of a role', 'PATCH', `${ROLES}/${own}`, { rights: { leads: { ...RIGHTS, delete: 'M' } } })
  await say('the role', 'GET', `${ROLES}/${own}`)
  await say('a missing role', 'GET', `${ROLES}/1`)
  await say('the role removed', 'DELETE', `${ROLES}/${own}`)
  await say('the role removed again', 'DELETE', `${ROLES}/${own}`)

  await say('a missing person', 'GET', '/api/v4/users/999999999')
  await say('a widget that is not', 'GET', '/api/v4/widgets/lib_none')
  await say('to install a widget that is not', 'POST', '/api/v4/widgets/lib_none', {})
  await say('to remove a widget that is not', 'DELETE', '/api/v4/widgets/lib_none')
  await say('to remove a widget not installed', 'DELETE', '/api/v4/widgets/amo_dropbox')
  await say('an account asked for what is not', 'GET', '/api/v4/account?with=nonsense')
  await say('a page of currencies past the last', 'GET', '/api/v4/currencies?page=99')

  const department = await say('a department', 'POST', '/ajax/groups/add/', form({ name: 'LIB department' }))
  const team = department.body?.data?.ID as number
  name('<department>', team)
  await say('a department without name', 'POST', '/ajax/groups/add/', form({ name: '' }))
  await say('a new name of it', 'POST', `/ajax/groups/set/${team}/`, form({ name: 'LIB other' }))
  await say('a name for none', 'POST', '/ajax/groups/set/999999999/', form({ name: 'LIB' }))
  await say('the department removed', 'POST', `/ajax/groups/del/${team}/`, form({}))
  await say('the department removed again', 'POST', `/ajax/groups/del/${team}/`, form({}))

  const kind = await say('a kind of task', 'POST', '/ajax/tasks/types/', form({ ACTION: 'ADD', NAME: 'LIB kind' }))
  name('<kind>', kind.body?.data?.ID)
  await say('a kind without name', 'POST', '/ajax/tasks/types/', form({ ACTION: 'ADD', NAME: '' }))
  const removal = new URLSearchParams({ ACTION: 'ALL_EDIT', 'delete[]': String(kind.body?.data?.ID) })
  await say('the kind removed', 'POST', '/ajax/tasks/types/', removal)
  await ask('GET', '/api/v4/account')
}

async function talk(side: Side, tell: Tell): Promise<void> {
  const say = saying(side, tell)
  const account = (await side.ask('GET', '/api/v4/account')).body
  side.name('<account>', account.id)
  side.name('<me>', account.current_user_id)
  await talkFields(side, say)
  await talkPipelines(side, say)
  await talkRest(side, say)
}

/** The calls that touch no field and no pipeline. */
async function workRest(amo: Amo, own: Private): Promise<Json> {
  const department = await own.departments.add('LIB work')
  await own.departments.rename(department.id, 'LIB work 2')
  const departmentGone = [await own.departments.remove(department.id), await own.departments.remove(department.id)]
  const kind = await own.taskTypes.add({ name: 'LIB work', color: 'ff8f92', icon_id: 1 })
  await own.taskTypes.remove([kind])
  await own.taskTypes.remove([])

  const reason = await amo.lossReasons.create({ name: 'LIB work' })
  const moved = await amo.lossReasons.update(reason.id, { sort: 3 })
  const reasonGone = await amo.lossReasons.remove(reason.id)

  const rights = { view: 'A', edit: 'A', add: 'A', delete: 'D', export: 'D' } as const
  const role = await amo.roles.create({
    name: 'LIB work',
    rights: {
      leads: rights,
      contacts: rights,
      companies: rights,
      tasks: { edit: 'A', delete: 'A' },
      mail_access: false,
      catalog_access: false,
    },
  })
  await amo.roles.update(role.id, { name: 'LIB work 2' })
  const listed = (await amo.roles.all({ with: ['users'] })).find((one) => one.id === role.id)
  const roleGone = [await amo.roles.remove(role.id), await amo.roles.remove(role.id)]

  const people = await amo.users.all({ with: ['role', 'group', 'uuid', 'amojo_id', 'user_rank', 'phone_number'] })
  const person = await amo.users.get(people[0]!.id, { with: ['role', 'group'] })
  const account = await amo.account.get({ with: ACCOUNT_WITH })

  const installed = await amo.widgets.install('amo_dropbox')
  const widgetGone = await amo.widgets.uninstall('amo_dropbox')

  return {
    'a department removed twice': departmentGone,
    'a reason moved keeps its name': [moved?.name, reasonGone],
    'a role by its new name': listed?.name,
    'a role removed twice': roleGone,
    'a person with the departments': Array.isArray(person?._embedded?.groups),
    'the parts of the account': Object.keys(account._embedded ?? {}).toSorted(),
    'a widget installed and gone': [installed.is_active_in_account, widgetGone],
  }
}

/** The library at work on things of its own. */
async function work(amo: Amo): Promise<Json> {
  const own = createPrivate(amo)
  const currencies = await amo.account.currencies()
  const [person] = await own.people()
  const fields = amo.fields('leads')
  const field = await fields.create({ name: 'LIB work', type: 'select', enums: [{ value: 'one' }] })
  const changed = await fields.update(field.id, { enums: [{ value: 'one' }, { value: 'two' }] })
  const group = await fields.groups.create({ name: 'LIB work' })
  await fields.groups.update(group.id, { fields: [field.id] })
  const grouped = (await fields.get(field.id))?.group_id === group.id
  await fields.groups.remove(group.id)
  await fields.remove(field.id)

  const pipeline = await amo.pipelines.create({
    name: 'LIB work',
    sort: 80,
    is_main: false,
    statuses: [{ name: 'LIB first' }],
  })
  const stages = amo.pipelines.stages(pipeline.id)
  const stage = pipeline._embedded.statuses.find((one) => one.name === 'LIB first')!
  const renamed = await stages.update(stage.id, { name: 'LIB then' })
  await own.pipelines.archive(pipeline.id)
  const archived = (await amo.directory.pipelines()).find((one) => one.id === pipeline.id)?.is_archive
  await own.pipelines.restore(pipeline.id)
  const look = await own.cardLook.get(pipeline.id)
  const missingLook = await own.cardLook.get(1)
  await own.cardLook.set(pipeline.id, {
    show_avatar: true,
    show_last_message: false,
    positions: [{ entity_type: 2, field_name: 'name' }],
  })
  const written = await own.cardLook.get(pipeline.id)
  /* A request of the first pipeline, accepted into a stage of this one. */
  const now = Math.floor(Date.now() / 1000)
  const metadata = { form_id: 'f', form_name: 'F', form_page: 'https://example.com', form_sent_at: now }
  const request = await amo.unsorted.addForm({
    source_name: 'LIB work',
    source_uid: `lib-${now}`,
    created_at: now,
    lead: { name: 'LIB work' },
    metadata,
  })
  await amo.unsorted.accept(request.uid, { status_id: stage.id })
  const moved = request.lead_id === null ? null : await amo.leads.get(request.lead_id)
  const acceptedElsewhere = [moved?.pipeline_id === pipeline.id, moved?.status_id === stage.id]
  /* A pipeline with a deal in it is not removed. */
  const dealsLeft = await own.remove('leads', moved ? [moved.id] : [])
  const two = await stages.createMany([{ name: 'LIB two', descriptions: [{ level: 'newbie', description: 'x' }] }])
  const described = await stages.all({ descriptions: true })
  const stageGone = [await stages.remove(two[0]!.id), await stages.remove(two[0]!.id)]
  await amo.pipelines.remove(pipeline.id)

  const spare = await fields.create({ name: 'LIB many', type: 'text' })
  const told = await fields.updateMany([
    { id: 1, name: 'LIB none' },
    { id: spare.id, name: 'LIB many 2' },
  ])
  await fields.remove(spare.id)

  return {
    'a field missing from a change of several': told.map((one) => one.outcome),
    'the card written': [written?.show_avatar, written?.positions[0]?.field_name, written?.positions[1]],
    'a stage with words': described.some((one) => (one.descriptions?.length ?? 0) > 0),
    'a stage removed twice': stageGone,
    ...(await workRest(amo, own)),
    'what a currency is told by': Object.keys(currencies[0] ?? {}),
    'the department of a person is named': typeof person?.group_name,
    'the options kept': changed?.enums?.map((option) => [option.value, option.id === field.enums?.[0]?.id]),
    'the field in its group': grouped,
    'the stage renamed': [renamed?.name, renamed?.color === stage.color, renamed?.sort === stage.sort],
    'the archive seen by the dictionary': archived,
    'a request accepted into another pipeline': acceptedElsewhere,
    'its deal removed': dealsLeft,
    'the places of the card': look?.positions.length,
    'the card of no pipeline': missingLook,
    'the main pipeline cannot be archived': await refusal(
      own.pipelines.archive((await amo.directory.pipelines()).find((one) => one.is_main)!.id),
    ),
    'a department that is not': await refusal(own.departments.rename(999_999_999, 'LIB')),
  }
}

export const setup: Section = {
  seed: {
    account: { id: 30_000_001 },
    /* The groups of products and invoices stand before ours in the real account: a new group gets the place after them. */
    fieldGroups: [
      { entity: 'leads', name: 'Products', sort: 2 },
      { entity: 'leads', name: 'Invoices', sort: 3 },
    ],
    lossReasons: [1, 2, 3, 4].map((index) => ({ name: `Reason ${index}`, sort: 100_000 })),
    widgets: [{ code: 'amo_dropbox', settings_template: [] }],
  },
  async prepare({ ask }) {
    const found = (await ask('GET', REASONS)).body?._embedded?.loss_reasons ?? []
    reasonsBefore = found.map(({ id, name, sort }: (typeof reasonsBefore)[number]) => ({ id, name, sort }))
  },
  talk,
  work,
  async cleanUp({ ask }) {
    const list = async (path: string, key: string): Promise<Json[]> =>
      (await ask('GET', path)).body?._embedded?.[key] ?? []
    const mine = (items: Json[]) => items.filter((item) => String(item.name).startsWith('LIB'))
    for (const item of mine(await list(`${FIELDS}?limit=250`, 'custom_fields')))
      await ask('DELETE', `${FIELDS}/${item.id}`)
    for (const item of mine(await list(GROUPS, 'custom_field_groups'))) await ask('DELETE', `${GROUPS}/${item.id}`)
    for (const item of mine(await list(PIPELINES, 'pipelines'))) await ask('DELETE', `${PIPELINES}/${item.id}`)
    for (const item of mine(await list(ROLES, 'roles'))) await ask('DELETE', `${ROLES}/${item.id}`)
    for (const item of mine(await list(REASONS, 'loss_reasons'))) await ask('DELETE', `${REASONS}/${item.id}`)
    const departments = (await ask('GET', '/api/v4/account?with=users_groups')).body?._embedded?.users_groups ?? []
    for (const item of mine(departments)) await ask('POST', `/ajax/groups/del/${item.id}/`, form({}))
    const kinds = (await ask('GET', '/api/v4/account?with=task_types')).body?._embedded?.task_types ?? []
    for (const item of mine(kinds)) {
      const removal = new URLSearchParams({ ACTION: 'ALL_EDIT', 'delete[]': String(item.id) })
      await ask('POST', '/ajax/tasks/types/', removal)
    }
    /* A new reason has renumbered the old ones. */
    for (const { id, name, sort } of reasonsBefore) await ask('PATCH', `${REASONS}/${id}`, { name, sort })
  },
}
