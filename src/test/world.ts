// The account: what a seed becomes, and what every section of the API does to it.

import { createHash } from 'node:crypto'

import { createDrive, type SeedDrive, seedFiles } from './drive.ts'
import type { FieldError } from './reply.ts'
import { seedStock } from './stock.ts'
import type {
  Account,
  Agent,
  AmoEvent,
  Bot,
  Channel,
  MailBox,
  ChatTemplate,
  ContactChat,
  Talk,
  TalkMessage,
  Webhook,
  Card,
  CardLook,
  Catalog,
  CatalogElement,
  Company,
  Contact,
  CustomField,
  Customer,
  CustomerStatus,
  Segment,
  Transaction,
  ElementLink,
  FieldGroup,
  Role,
  Widget,
  EntityType,
  Enum,
  FieldValue,
  Lead,
  Limits,
  Link,
  LossReason,
  Note,
  Pipeline,
  Source,
  Status,
  Subscriber,
  Tag,
  Task,
  Unsorted,
  User,
  World,
} from './types.ts'
import { ADDRESS_PARTS, LEGAL_PARTS, fullName, writeFields, zoneOffset } from './values.ts'

export interface SeedFieldValue {
  field_id?: number
  field_code?: string | null
  values: Partial<FieldValue>[]
}

export interface SeedEmbedded {
  tags?: Partial<Tag>[]
  contacts?: { id: number; is_main?: boolean }[]
  companies?: { id: number }[]
  leads?: { id: number }[]
}

export type SeedCard<T extends Card> = Partial<Omit<T, 'custom_fields_values' | '_embedded'>> & {
  custom_fields_values?: SeedFieldValue[] | null
  _embedded?: SeedEmbedded
}

export type SeedPipeline = Partial<Omit<Pipeline, '_embedded'>> & { _embedded?: { statuses?: Partial<Status>[] } }

export type SeedField = Partial<Omit<CustomField, 'enums'>> & { enums?: Partial<Enum>[] | null }

/** A record about a deal of the seed that stands in an incoming stage. */
export type SeedUnsorted = Partial<Omit<Unsorted, '_embedded'>> & {
  _embedded?: Partial<Unsorted['_embedded']> & { leads: { id: number }[] }
}

/** Records in amo's own shape, as partial as you like: ids, times, names and links are filled in. */
export interface Seed {
  account?: Partial<Account>
  users?: (Partial<Omit<User, 'rights'>> & { rights?: Partial<User['rights']> })[]
  pipelines?: SeedPipeline[]
  fields?: Partial<Record<EntityType, SeedField[]>>
  /** Of buyers (`customers`), their `segments` and lists (`catalog:<id>`). */
  otherFields?: Record<string, SeedField[]>
  fieldGroups?: (Partial<FieldGroup> & Pick<FieldGroup, 'entity'>)[]
  roles?: Partial<Role>[]
  widgets?: (Partial<Widget> & Pick<Widget, 'code'>)[]
  lossReasons?: Partial<LossReason>[]
  /** By the id of the pipeline. */
  cardLooks?: Record<number, CardLook>
  leads?: SeedCard<Lead>[]
  contacts?: SeedCard<Contact>[]
  companies?: SeedCard<Company>[]
  tasks?: Partial<Task>[]
  notes?: Partial<Note>[]
  unsorted?: SeedUnsorted[]
  catalogs?: Partial<Catalog>[]
  catalogElements?: (Partial<Omit<CatalogElement, 'custom_fields_values'>> & {
    catalog_id: number
    /** As a write takes them: by the id of the field or by its code. */
    custom_fields_values?: SeedFieldValue[] | null
  })[]
  sources?: Partial<Source>[]
  webhooks?: (Partial<Webhook> & { destination: string })[]
  bots?: Partial<Bot>[]
  /** Ids of waiting steps of bots that a `continue` may answer. */
  botWaits?: number[]
  chatTemplates?: Partial<ChatTemplate>[]
  talks?: Partial<Talk>[]
  talkMessages?: (Partial<TalkMessage> & { talk_id: number })[]
  contactChats?: (Partial<ContactChat> & { contact_id: number; chat_id: string })[]
  channel?: Channel
  /** By the id of the thread. */
  mail?: Record<number, MailBox>
  limits?: Partial<Limits>
  links?: (Pick<Link, 'entity_type' | 'entity_id' | 'to_entity_type' | 'to_entity_id'> & Partial<Link>)[]
  /** Elements of lists tied to cards; the element and its list are in the seed too. */
  elementLinks?: ElementLink[]
  /** Who follows the deals, by their id. */
  subscriptions?: Record<number, Subscriber[]>
  events?: Partial<AmoEvent>[]
  drive?: SeedDrive
  /** Off when there is no list of products. */
  productsEnabled?: boolean
  customers?: (Partial<Omit<Customer, '_embedded'>> & { _embedded?: Partial<Customer['_embedded']> })[]
  customerStatuses?: Partial<CustomerStatus>[]
  segments?: Partial<Segment>[]
  transactions?: (Partial<Transaction> & { customer_id: number })[]
  agents?: Agent[]
}

export const ENTITY_TYPES: EntityType[] = ['leads', 'contacts', 'companies']

export const CLOSED_STATUSES = [142, 143]

export function nextId(world: World, taken: { has: (id: number) => boolean }): number {
  do world.lastId += 1
  while (taken.has(world.lastId))
  return world.lastId
}

export const mainPipeline = (world: World): Pipeline =>
  [...world.pipelines.values()].find((pipeline) => pipeline.is_main) ?? [...world.pipelines.values()][0]!

/** Where an accepted or a new deal goes: the first stage that is neither incoming nor closed. */
export function firstStatus(pipeline: Pipeline): Status {
  const statuses = pipeline._embedded.statuses
  return statuses.find((status) => status.type !== 1 && !CLOSED_STATUSES.includes(status.id)) ?? statuses[0]!
}

export const statusOf = (world: World, pipelineId: number, statusId: number) =>
  world.pipelines.get(pipelineId)?._embedded.statuses.find((status) => status.id === statusId)

export const isIncoming = (world: World, lead: Lead) => statusOf(world, lead.pipeline_id, lead.status_id)?.type === 1

/** The pipeline and the stage a deal gets for what was told, or the key that names nothing. */
export function locate(
  world: World,
  pipelineId: number | undefined,
  statusId: number | undefined,
  current?: Pick<Lead, 'pipeline_id' | 'status_id'>,
): { pipeline: Pipeline; status: Status } | 'pipeline_id' | 'status_id' {
  const wanted = pipelineId ?? current?.pipeline_id
  let pipeline = wanted === undefined ? undefined : world.pipelines.get(wanted)
  if (wanted !== undefined && !pipeline) return 'pipeline_id'
  const has = (one: Pipeline) => one._embedded.statuses.some((status) => status.id === statusId)
  // A stage names its pipeline when none is told; 142 and 143 are in every one, so the own and the main come first.
  if (pipelineId === undefined && statusId !== undefined && !(pipeline && has(pipeline))) {
    const main = mainPipeline(world)
    pipeline = has(main) ? main : [...world.pipelines.values()].find(has)
    if (!pipeline) return 'status_id'
  }
  pipeline ??= mainPipeline(world)
  const same = current?.pipeline_id === pipeline.id ? current.status_id : undefined
  const id = statusId ?? same ?? firstStatus(pipeline).id
  const status = pipeline._embedded.statuses.find((one) => one.id === id)
  return status ? { pipeline, status } : 'status_id'
}

/** amo's name for a deal that has none. */
export const unnamed = (id: number) => `Сделка #${id}`

export function blank(world: World, type: EntityType, id: number, now: number): Card | Lead | Contact {
  const card: Card = {
    id,
    name: '',
    responsible_user_id: world.account.current_user_id,
    group_id: 0,
    // What a key writes has no author.
    created_by: 0,
    updated_by: 0,
    created_at: now,
    updated_at: now,
    custom_fields_values: null,
    is_deleted: false,
    account_id: world.account.id,
    _embedded: { tags: [] },
  }
  if (type === 'contacts') return { ...card, first_name: '', last_name: '', is_unsorted: false }
  if (type === 'companies') return card
  const pipeline = mainPipeline(world)
  return {
    ...card,
    price: 0,
    status_id: firstStatus(pipeline).id,
    pipeline_id: pipeline.id,
    loss_reason_id: null,
    closed_at: null,
  }
}

/** A deal in the incoming stage belongs to nobody. */
export function settle(world: World, lead: Lead): void {
  if (isIncoming(world, lead)) {
    lead.responsible_user_id = 0
    lead.group_id = -1
  } else lead.group_id = world.users.get(lead.responsible_user_id)?.rights.group_id ?? 0
}

/** Contacts and companies are one table to amo, tags included. */
export const tagList = (type: EntityType | 'customers') => (type === 'companies' ? 'contacts' : type)

export function tagOf(world: World, type: EntityType, wanted: Partial<Tag>): Tag | undefined {
  const tags = world.tags[tagList(type)]
  if (wanted.id !== undefined && wanted.name === undefined) return tags.find((tag) => tag.id === wanted.id)
  const known = tags.find((tag) => tag.name === wanted.name)
  if (known || wanted.name === undefined) return known
  const tag = { id: wanted.id ?? nextId(world, new Set(tags.map((one) => one.id))), name: wanted.name }
  tags.push(tag)
  return tag
}

export interface Ref {
  type: EntityType
  id: number
}

const RANK: Record<EntityType, number> = { leads: 0, contacts: 1, companies: 2 }

const inOrder = (a: Ref, b: Ref): [Ref, Ref] => (RANK[a.type] <= RANK[b.type] ? [a, b] : [b, a])

const joins = (link: Link, from: Ref, to: Ref) =>
  link.entity_type === from.type &&
  link.entity_id === from.id &&
  link.to_entity_type === to.type &&
  link.to_entity_id === to.id

const isContactOf = (link: Link, leadId: number) =>
  link.entity_type === 'leads' && link.entity_id === leadId && link.to_entity_type === 'contacts'

/** Ties two entities of different kinds. A deal and a contact have one company, a deal with contacts has a main one. */
export function addLink(world: World, a: Ref, b: Ref, isMain?: boolean): void {
  const [from, to] = inOrder(a, b)
  if (to.type === 'companies')
    world.links = world.links.filter(
      (link) => !(link.entity_type === from.type && link.entity_id === from.id && link.to_entity_type === 'companies'),
    )
  let link = world.links.find((one) => joins(one, from, to))
  if (!link) {
    link = { entity_type: from.type, entity_id: from.id, to_entity_type: to.type, to_entity_id: to.id, metadata: null }
    world.links.push(link)
  }
  if (from.type !== 'leads' || to.type !== 'contacts') return
  const others = world.links.filter((one) => one !== link && isContactOf(one, from.id))
  const main = isMain ?? (link.metadata?.main_contact || !others.some((one) => one.metadata?.main_contact))
  if (main) for (const other of others) other.metadata = { main_contact: false }
  link.metadata = { main_contact: main }
}

export function removeLink(world: World, a: Ref, b: Ref): boolean {
  const [from, to] = inOrder(a, b)
  const removed = world.links.find((link) => joins(link, from, to))
  if (!removed) return false
  world.links = world.links.filter((link) => link !== removed)
  if (removed.metadata?.main_contact) {
    const next = world.links.find((link) => isContactOf(link, from.id))
    if (next) next.metadata = { main_contact: true }
  }
  return true
}

/** The other end of a tie. */
export interface Tied extends Ref {
  metadata: Link['metadata']
}

/** What an entity is tied to, seen from its side. */
export function linksOf(world: World, { type, id }: Ref): Tied[] {
  const found: Tied[] = []
  for (const link of world.links) {
    if (link.entity_type === type && link.entity_id === id)
      found.push({ type: link.to_entity_type, id: link.to_entity_id, metadata: link.metadata })
    else if (link.to_entity_type === type && link.to_entity_id === id)
      found.push({ type: link.entity_type, id: link.entity_id, metadata: link.metadata })
  }
  return found
}

export const exists = (world: World, { type, id }: Ref) => world[type].get(id)?.is_deleted === false

const ONE_OF = {
  leads: 'lead',
  contacts: 'contact',
  companies: 'company',
  customers: 'customer',
  tasks: 'task',
  catalog_elements: 'catalog_element',
} as const

export function emit(
  world: World,
  type: string,
  entity: Ref | { type: 'customers' | 'tasks' | 'catalog_elements'; id: number },
  now: number,
  /** `by`: whom the event names as its author; nobody for what a key writes of its own. */
  values: { after?: unknown[]; before?: unknown[]; by?: number } = {},
): void {
  const element = entity.type === 'catalog_elements' ? world.catalogElements.get(entity.id) : undefined
  world.events.push({
    ...(element && { catalog_id: element.catalog_id }),
    id: `01${String(world.events.length + 1).padStart(24, '0')}`,
    type,
    entity_id: entity.id,
    entity_type: ONE_OF[entity.type],
    created_by: values.by ?? 0,
    created_at: now,
    value_after: values.after ?? [],
    value_before: values.before ?? [],
    account_id: world.account.id,
  })
}

export function addUnsorted(
  world: World,
  record: Partial<Unsorted> & Pick<Unsorted, '_embedded' | 'pipeline_id'>,
  now: number,
): Unsorted {
  world.lastId += 1
  const full: Unsorted = {
    uid: createHash('sha256').update(`unsorted ${world.lastId}`).digest('hex'),
    source_uid: null,
    source_name: null,
    category: 'forms',
    created_at: now,
    metadata: {},
    account_id: world.account.id,
    ...record,
  }
  world.unsorted.set(full.uid, full)
  return full
}

/** The request is gone, its contacts are ordinary ones. */
export function dropUnsorted(world: World, leadId: number): void {
  for (const record of world.unsorted.values()) {
    if (!record._embedded.leads.some((lead) => lead.id === leadId)) continue
    for (const { id } of record._embedded.contacts) {
      const contact = world.contacts.get(id)
      if (contact) contact.is_unsorted = false
    }
    world.unsorted.delete(record.uid)
  }
}

const ROLE_RIGHTS = { view: 'A', edit: 'A', add: 'A', delete: 'A', export: 'A' }

const DEFAULT_RIGHTS = {
  leads: ROLE_RIGHTS,
  contacts: ROLE_RIGHTS,
  companies: ROLE_RIGHTS,
  tasks: { edit: 'A', delete: 'A' },
  mail_access: false,
  catalog_access: false,
  status_rights: null,
  is_admin: false,
  is_free: false,
  is_active: true,
  group_id: null,
  role_id: null,
}

function enums(first: number, values: string[]): Enum[] {
  return values.map((value, index) => ({ id: first + index, value, sort: index + 1 }))
}

const MULTITEXT_ENUMS: Record<string, Enum[]> = {
  PHONE: enums(911, ['WORK', 'WORKDD', 'MOB', 'FAX', 'HOME', 'OTHER']),
  EMAIL: enums(921, ['WORK', 'PRIV', 'OTHER']),
}

const PHONE_AND_MAIL: SeedField[] = [
  { id: 91, name: 'Phone', code: 'PHONE', type: 'multitext', is_predefined: true },
  { id: 92, name: 'Email', code: 'EMAIL', type: 'multitext', is_predefined: true },
]

/** The marks of advertising that stand in every account. */
const TRACKING = [
  'UTM_CONTENT UTM_MEDIUM UTM_CAMPAIGN UTM_SOURCE UTM_TERM UTM_REFERRER ROISTAT REFERRER OPENSTAT_SERVICE',
  'OPENSTAT_CAMPAIGN OPENSTAT_AD OPENSTAT_SOURCE FROM GCLIENTID _YM_UID _YM_COUNTER GCLID YCLID FBCLID',
].flatMap((line) => line.split(' '))

/** What a fresh account has before anybody adds a field. */
const PREDEFINED: Record<EntityType, SeedField[]> = {
  leads: TRACKING.map((code, index) => ({
    id: 61 + index,
    name: code.toLowerCase(),
    code,
    type: 'tracking_data',
    group_id: 'statistic',
    is_api_only: true,
    is_predefined: true,
  })),
  contacts: [{ id: 90, name: 'Position', code: 'POSITION', type: 'text', is_predefined: true }, ...PHONE_AND_MAIL],
  companies: [
    ...PHONE_AND_MAIL,
    { id: 93, name: 'Web', code: 'WEB', type: 'url', is_predefined: true },
    { id: 94, name: 'Address', code: 'ADDRESS', type: 'textarea', is_predefined: true },
  ],
}

const invalid = (what: string) => new Error(`invalid seed: ${what}`)

function accountOf(seed: Seed['account']): Account {
  const timezone = seed?.datetime_settings?.timezone ?? 'Europe/Minsk'
  const offset = zoneOffset(Date.now(), timezone) / 60_000
  const two = (value: number) => String(Math.trunc(value)).padStart(2, '0')
  return {
    id: 1,
    name: 'Example',
    subdomain: 'example',
    language: 'en',
    created_by: 0,
    updated_by: 0,
    current_user_id: 1,
    country: 'BY',
    currency: 'BYN',
    currency_symbol: 'Br',
    customers_mode: 'disabled',
    is_api_filter_enabled: false,
    is_helpbot_enabled: false,
    is_technical_account: false,
    mobile_feature_version: 0,
    invoices_settings: { lang: 'en', invoices_catalog_id: null },
    is_unsorted_on: true,
    is_loss_reason_enabled: false,
    contact_name_display_order: 1,
    amojo_id: '00000000-0000-4000-8000-000000000001',
    version: 12,
    drive_url: 'https://drive.example.invalid',
    task_types: [
      { id: 1, name: 'Follow-up', color: null, icon_id: null, code: 'FOLLOW_UP' },
      { id: 2, name: 'Meeting', color: null, icon_id: null, code: 'MEETING' },
    ],
    users_groups: [{ id: 0, name: 'Sales' }],
    ...seed,
    datetime_settings: {
      date_pattern: 'd.m.Y H:i',
      short_date_pattern: 'd.m.Y',
      short_time_pattern: 'H:i',
      date_format: 'd.m.Y',
      time_format: 'H:i:s',
      timezone,
      timezone_offset: `${offset < 0 ? '-' : '+'}${two(Math.abs(offset) / 60)}:${two(Math.abs(offset) % 60)}`,
      ...seed?.datetime_settings,
    },
  }
}

function addPipeline(world: World, seed: SeedPipeline, index: number): void {
  const id = seed.id ?? (index === 0 ? 100 : nextId(world, world.pipelines))
  if (world.pipelines.has(id)) throw invalid(`pipeline ${id} twice`)
  const taken = new Set([...world.pipelines.values()].flatMap((one) => one._embedded.statuses.map((s) => s.id)))
  const status = (partial: Partial<Status>): Status => {
    const own = partial.id ?? nextId(world, taken)
    if (taken.has(own) && !CLOSED_STATUSES.includes(own)) throw invalid(`status ${own} twice`)
    taken.add(own)
    return {
      name: `Status ${own}`,
      sort: 0,
      is_editable: partial.type !== 1 && !CLOSED_STATUSES.includes(own),
      color: '#99ccff',
      type: 0,
      ...partial,
      id: own,
      pipeline_id: id,
      account_id: world.account.id,
    }
  }
  const statuses = (seed._embedded?.statuses ?? []).map((one, place) => status({ sort: 20 + place * 10, ...one }))
  const isUnsortedOn = seed.is_unsorted_on ?? world.account.is_unsorted_on
  // Only the built-in pipeline has round ids; beside a seeded one they could be taken.
  const fixed = (own: number) => (world.pipelines.size === 0 && !seed._embedded ? own : undefined)
  if (isUnsortedOn && !statuses.some((one) => one.type === 1))
    statuses.push(status({ id: fixed(101), name: 'Incoming leads', sort: 10, type: 1, color: '#c1c1c1' }))
  if (!statuses.some((one) => one.type !== 1 && !CLOSED_STATUSES.includes(one.id)))
    statuses.push(
      status({ id: fixed(102), name: 'First contact', sort: 20 }),
      status({ id: fixed(103), name: 'Negotiation', sort: 30, color: '#ffff99' }),
    )
  if (!statuses.some((one) => one.id === 142))
    statuses.push(status({ id: 142, name: 'Closed - won', sort: 10_000, color: '#ccff66' }))
  if (!statuses.some((one) => one.id === 143))
    statuses.push(status({ id: 143, name: 'Closed - lost', sort: 11_000, color: '#d5d8db' }))
  world.pipelines.set(id, {
    id,
    name: seed.name ?? `Pipeline ${id}`,
    sort: seed.sort ?? index + 1,
    is_main: seed.is_main ?? index === 0,
    is_unsorted_on: isUnsortedOn,
    is_archive: seed.is_archive ?? false,
    account_id: world.account.id,
    _embedded: { statuses: statuses.toSorted((a, b) => a.sort - b.sort) },
  })
}

/** The list with the field of a seed in it. */
function addField(
  world: World,
  known: CustomField[],
  entity: CustomField['entity_type'],
  seed: SeedField,
): CustomField[] {
  // A seeded field with a built-in code takes the place of the built-in one.
  const fields = known.filter((field) => !seed.code || field.code !== seed.code)
  const taken = new Set(fields.map((field) => field.id))
  const id = seed.id ?? nextId(world, taken)
  if (taken.has(id)) throw invalid(`field ${id} of ${entity} twice`)
  const type = seed.type ?? 'text'
  const defaults = {
    multitext: MULTITEXT_ENUMS[seed.code ?? ''],
    smart_address: enums(1, ADDRESS_PARTS),
    legal_entity: enums(1, LEGAL_PARTS),
  }[type]
  const list =
    seed.enums?.map((one, index) => ({
      id: one.id ?? nextId(world, new Set()),
      value: one.value ?? '',
      sort: one.sort ?? index + 1,
    })) ??
    defaults ??
    null
  fields.push({
    name: `Field ${id}`,
    code: null,
    sort: 500 + fields.length,
    is_api_only: false,
    is_predefined: false,
    group_id: null,
    settings: null,
    remind: null,
    required_statuses: [],
    ...seed,
    id,
    type,
    enums: list,
    entity_type: entity,
  })
  return fields
}

/** Fields of buyers and lists, groups of fields, roles and widgets. */
function addSetup(world: World, seed: Seed): void {
  for (const [pipeline, look] of Object.entries(seed.cardLooks ?? {})) world.cardLooks.set(Number(pipeline), look)
  for (const [thread, box] of Object.entries(seed.mail ?? {})) world.mail.set(Number(thread), structuredClone(box))
  for (const [key, fields] of Object.entries(seed.otherFields ?? {})) {
    const list = key.startsWith('catalog:') ? Number(key.slice('catalog:'.length)) : undefined
    const entity = list === undefined ? (key as 'customers' | 'segments') : 'catalogs'
    let known = world.otherFields.get(key) ?? []
    for (const field of fields)
      known = addField(
        world,
        known,
        entity,
        list === undefined ? field : { is_visible: true, is_required: false, ...field, catalog_id: list },
      )
    world.otherFields.set(key, known)
  }
  for (const [index, group] of (seed.fieldGroups ?? []).entries()) {
    const id = group.id ?? `${group.entity}_${nextId(world, new Set())}`
    world.fieldGroups.push({ name: `Group ${index + 1}`, sort: 100 + index, fields: [], ...group, id })
  }
  for (const role of seed.roles ?? []) {
    const id = role.id ?? nextId(world, world.roles)
    world.roles.set(id, { name: `Role ${id}`, rights: {}, ...role, id })
  }
  for (const widget of seed.widgets ?? []) {
    world.widgets.set(widget.code, {
      id: widget.id ?? nextId(world, new Set()),
      version: 1,
      rating: '0',
      settings_template: [],
      is_lead_source: false,
      is_work_with_dp: false,
      is_crm_template: false,
      client_uuid: null,
      is_active_in_account: false,
      pipeline_id: null,
      settings: {},
      ...widget,
    })
  }
}

function addCard(world: World, type: EntityType, seed: SeedCard<Lead> & SeedCard<Contact>, now: number): void {
  const cards: Map<number, Card> = world[type]
  const id = seed.id ?? nextId(world, cards)
  if (cards.has(id)) throw invalid(`${type} ${id} twice`)
  const { _embedded, custom_fields_values, ...record } = seed
  const card = Object.assign(blank(world, type, id, record.created_at ?? now), record, { id }) as Card
  card.updated_at = record.updated_at ?? card.created_at
  const errors: FieldError[] = []
  const zone = world.account.datetime_settings.timezone!
  card.custom_fields_values = writeFields(
    world.fields[type],
    zone,
    null,
    custom_fields_values,
    'custom_fields_values',
    errors,
    world.drive,
  )
  if (errors[0]) throw invalid(`${type} ${id}: ${errors[0].code} at ${errors[0].path}`)
  for (const tag of _embedded?.tags ?? []) {
    const found = tagOf(world, type, tag)
    if (!found) throw invalid(`${type} ${id}: no tag ${tag.id}`)
    card._embedded.tags.push(found)
  }
  if (type === 'leads') {
    const lead = card as Lead
    const place = locate(world, record.pipeline_id, record.status_id)
    if (typeof place === 'string') throw invalid(`lead ${id}: ${place} names nothing`)
    lead.pipeline_id = place.pipeline.id
    lead.status_id = place.status.id
    lead.name ||= unnamed(id)
  } else if (type === 'contacts') {
    const contact = card as Contact
    contact.name ||= fullName(contact.first_name, contact.last_name)
  }
  if (card.responsible_user_id && !world.users.has(card.responsible_user_id))
    throw invalid(`${type} ${id}: no user ${card.responsible_user_id}`)
  cards.set(id, card)
  if (type === 'leads') settle(world, card as Lead)
}

function addSeedLinks(world: World, seed: Seed): void {
  const tie = (a: Ref, b: Ref, isMain?: boolean) => {
    for (const ref of [a, b]) if (!world[ref.type].has(ref.id)) throw invalid(`link to missing ${ref.type} ${ref.id}`)
    if (a.type === b.type) throw invalid(`link between two ${a.type}`)
    addLink(world, a, b, isMain)
  }
  for (const type of ENTITY_TYPES) {
    for (const record of seed[type] ?? []) {
      for (const other of ENTITY_TYPES) {
        const named: { id: number; is_main?: boolean }[] = record._embedded?.[other] ?? []
        for (const to of named) tie({ type, id: record.id! }, { type: other, id: to.id }, to.is_main)
      }
    }
  }
  for (const link of seed.links ?? [])
    tie(
      { type: link.entity_type, id: link.entity_id },
      { type: link.to_entity_type, id: link.to_entity_id },
      link.metadata?.main_contact,
    )
}

export function createWorld(seed: Seed, now: number): World {
  const world: World = {
    account: accountOf(seed.account),
    users: new Map(),
    pipelines: new Map(),
    fields: { leads: [], contacts: [], companies: [] },
    otherFields: new Map(),
    fieldGroups: [],
    roles: new Map(),
    widgets: new Map(),
    lossReasons: new Map(),
    cardLooks: new Map(),
    mail: new Map(),
    leads: new Map(),
    contacts: new Map(),
    companies: new Map(),
    tasks: new Map(),
    notes: new Map(),
    unsorted: new Map(),
    catalogs: new Map(),
    catalogElements: new Map(),
    productsEnabled: false,
    customers: new Map(),
    customerStatuses: new Map(),
    segments: new Map(),
    transactions: new Map(),
    customerLinks: [],
    agents: new Map(),
    sources: new Map(),
    webhooks: new Map(),
    websiteButtons: new Map(),
    bots: new Map(),
    botRuns: [],
    botWaits: new Set(seed.botWaits),
    botReplies: [],
    chatTemplates: new Map(),
    talks: new Map(),
    talkMessages: [],
    contactChats: [],
    shortLinks: [],
    channel: seed.channel,
    amojo: { accounts: new Set(), chats: new Map(), messages: [] },
    // What a small paid plan allows.
    limits: { leads: 100, contacts: 100, users: 20, custom_fields: 200, pipelines: 50, ...seed.limits },
    links: [],
    tags: { leads: [], contacts: [], companies: [], customers: [] },
    elementLinks: (seed.elementLinks ?? []).map((one) => ({ ...one })),
    subscriptions: new Map(Object.entries(seed.subscriptions ?? {}).map(([id, list]) => [Number(id), list])),
    events: [],
    lastId: 1000,
    drive: createDrive(seed.drive),
  }

  // Ids that are given out come after every id of the seed.
  const scan = (value: unknown): void => {
    if (Array.isArray(value)) for (const one of value) scan(one)
    else if (typeof value === 'object' && value !== null)
      for (const [key, one] of Object.entries(value)) {
        if (key === 'id' && typeof one === 'number') world.lastId = Math.max(world.lastId, one)
        else scan(one)
      }
  }
  scan(seed)

  for (const [index, user] of (
    seed.users ?? [{ id: 1, name: 'Administrator', rights: { is_admin: true } }]
  ).entries()) {
    const id = user.id ?? nextId(world, world.users)
    if (world.users.has(id)) throw invalid(`user ${id} twice`)
    world.users.set(id, {
      name: `User ${index + 1}`,
      email: `user${id}@example.com`,
      lang: 'en',
      ...user,
      id,
      rights: { ...DEFAULT_RIGHTS, ...user.rights },
    })
  }
  if (seed.account?.current_user_id === undefined) {
    const users = [...world.users.values()]
    world.account.current_user_id = (users.find((user) => user.rights.is_admin) ?? users[0])?.id ?? 1
  }
  if (!world.users.has(world.account.current_user_id))
    throw invalid(`no user ${world.account.current_user_id} for the key`)
  // Before the cards: their fields may hold files.
  seedFiles(world.drive, seed.drive?.files ?? [], now, world.account.current_user_id)

  for (const [index, pipeline] of (seed.pipelines?.length ? seed.pipelines : [{ name: 'Sales' }]).entries())
    addPipeline(world, pipeline, index)

  for (const entity of ENTITY_TYPES) {
    for (const field of [...PREDEFINED[entity], ...(seed.fields?.[entity] ?? [])])
      world.fields[entity] = addField(world, world.fields[entity], entity, field)
  }
  addSetup(world, seed)

  for (const [index, reason] of (seed.lossReasons ?? []).entries()) {
    const id = reason.id ?? nextId(world, world.lossReasons)
    world.lossReasons.set(id, { name: `Reason ${id}`, sort: index, created_at: now, updated_at: now, ...reason, id })
  }

  for (const source of seed.sources ?? []) {
    const id = source.id ?? nextId(world, world.sources)
    const pipeline = mainPipeline(world).id
    const client = '00000000-0000-4000-8000-000000000002'
    world.sources.set(id, { name: `Source ${id}`, type: 16, pipeline_id: pipeline, client_uuid: client, ...source, id })
  }
  seedChannels(world, seed, now)

  // Ids of entities without one are written back, so that the links of the seed can name them.
  const entities: Seed = {
    leads: seed.leads?.map((one) => ({ ...one, id: one.id ?? nextId(world, new Set()) })),
    contacts: seed.contacts?.map((one) => ({ ...one, id: one.id ?? nextId(world, new Set()) })),
    companies: seed.companies?.map((one) => ({ ...one, id: one.id ?? nextId(world, new Set()) })),
    links: seed.links,
  }
  for (const type of ENTITY_TYPES) for (const record of entities[type] ?? []) addCard(world, type, record, now)
  addSeedLinks(world, entities)
  /* After the cards: an element or a buyer may name one. */
  seedStock(world, seed, now)

  for (const record of seed.unsorted ?? []) {
    const leadId = record._embedded?.leads[0]?.id
    const lead = leadId === undefined ? undefined : world.leads.get(leadId)
    if (!lead || !isIncoming(world, lead))
      throw invalid('an unsorted record names no deal of the seed in an incoming stage')
    addUnsorted(
      world,
      {
        pipeline_id: lead.pipeline_id,
        ...record,
        _embedded: { contacts: [], companies: [], ...record._embedded!, leads: [{ id: lead.id }] },
      },
      lead.created_at,
    )
  }
  for (const lead of world.leads.values()) {
    if (!isIncoming(world, lead)) continue
    const tied = linksOf(world, { type: 'leads', id: lead.id })
    const ids = (type: EntityType) => tied.filter((one) => one.type === type).map(({ id }) => ({ id }))
    if (![...world.unsorted.values()].some((record) => record._embedded.leads[0]?.id === lead.id))
      addUnsorted(
        world,
        {
          pipeline_id: lead.pipeline_id,
          _embedded: { leads: [{ id: lead.id }], contacts: ids('contacts'), companies: ids('companies') },
        },
        lead.created_at,
      )
    for (const { id } of ids('contacts')) world.contacts.get(id)!.is_unsorted = true
  }

  for (const task of seed.tasks ?? []) {
    const id = task.id ?? nextId(world, world.tasks)
    if (world.tasks.has(id)) throw invalid(`task ${id} twice`)
    const kind = task.entity_type ?? 'leads'
    if (task.entity_id && kind !== 'customers' && !world[kind].has(task.entity_id))
      throw invalid(`task ${id}: no ${kind} ${task.entity_id}`)
    const created = task.created_at ?? now
    world.tasks.set(id, {
      created_by: 0,
      updated_by: 0,
      created_at: created,
      updated_at: created,
      responsible_user_id: world.account.current_user_id,
      group_id: 0,
      entity_id: null,
      entity_type: task.entity_id ? 'leads' : null,
      duration: 0,
      is_completed: false,
      task_type_id: 1,
      text: '',
      result: [],
      complete_till: created + 86_400,
      account_id: world.account.id,
      ...task,
      id,
    })
  }

  for (const note of seed.notes ?? []) {
    const id = note.id ?? nextId(world, world.notes)
    if (world.notes.has(id)) throw invalid(`note ${id} twice`)
    const type = note.entity_type ?? 'leads'
    if (!world[type].has(note.entity_id!)) throw invalid(`note ${id}: no ${type} ${note.entity_id}`)
    const created = note.created_at ?? now
    world.notes.set(id, {
      entity_id: note.entity_id!,
      created_by: 0,
      updated_by: 0,
      created_at: created,
      updated_at: created,
      responsible_user_id: world.account.current_user_id,
      group_id: 0,
      note_type: 'common',
      params: {},
      account_id: world.account.id,
      ...note,
      entity_type: type,
      id,
    })
  }

  for (const event of seed.events ?? []) {
    emit(world, event.type ?? 'lead_added', { type: 'leads', id: event.entity_id ?? 0 }, now)
    Object.assign(world.events.at(-1)!, event)
  }

  return world
}

/** Webhooks, bots, templates of chats, talks and the chats of contacts of a seed. */
function seedChannels(world: World, seed: Seed, now: number): void {
  const own = world.account.current_user_id
  const times = { created_at: now, updated_at: now }
  for (const hook of seed.webhooks ?? []) {
    const id = hook.id ?? nextId(world, world.webhooks)
    world.webhooks.set(id, { settings: ['add_lead'], sort: 1, disabled: false, created_by: own, ...times, ...hook, id })
  }
  for (const bot of seed.bots ?? []) {
    const id = bot.id ?? nextId(world, world.bots)
    const fresh = { name: `Bot ${id}`, type_functionality: 'regular', active: true, is_favorite: false }
    world.bots.set(id, { ...fresh, ...bot, id })
  }
  for (const template of seed.chatTemplates ?? []) {
    const id = template.id ?? nextId(world, world.chatTemplates)
    world.chatTemplates.set(id, {
      type: 'amocrm',
      name: `Template ${id}`,
      content: 'Hello',
      buttons: [],
      attachment: null,
      is_editable: false,
      external_id: null,
      waba: {},
      reviews: [],
      ...times,
      ...template,
      id,
    })
  }
  for (const talk of seed.talks ?? []) {
    const talk_id = talk.talk_id ?? nextId(world, world.talks)
    world.talks.set(talk_id, {
      chat_id: `00000000-0000-4000-8000-${String(talk_id).padStart(12, '0')}`,
      contact_id: 0,
      entity_id: null,
      entity_type: null,
      status: 'in_work',
      is_in_work: true,
      is_read: false,
      rate: 0,
      origin: null,
      source_id: null,
      ...times,
      ...talk,
      talk_id,
    })
  }
  for (const message of seed.talkMessages ?? []) {
    const id = message.id ?? String(nextId(world, new Set()))
    const chat_id = world.talks.get(message.talk_id)?.chat_id ?? ''
    world.talkMessages.push({ chat_id, text: 'Hello', created_at: now, ...message, id })
  }
  for (const chat of seed.contactChats ?? [])
    world.contactChats.push({ ...chat, id: chat.id ?? nextId(world, new Set()) })
}
