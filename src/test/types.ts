// The account's data in amo's own shape. What is derived (`_links`, linked entities, `closest_task_at`) is not stored.

export type EntityType = 'leads' | 'contacts' | 'companies'

export interface FieldValue {
  /** Absent of a chain of lists, which has the two ids instead. */
  value: unknown
  catalog_id?: number
  catalog_element_id?: number
  enum_id?: number
  enum_code?: string | null
}

export interface CustomFieldValue {
  field_id: number
  field_name: string
  field_code: string | null
  field_type: string
  values: FieldValue[]
  is_masked: boolean
  is_computed?: boolean
}

export interface Tag {
  id: number
  name: string
  /** Of the tags of deals only. */
  color?: string | null
}

export interface Card {
  id: number
  name: string
  responsible_user_id: number
  group_id: number
  created_by: number
  updated_by: number
  created_at: number
  updated_at: number
  custom_fields_values: CustomFieldValue[] | null
  is_deleted: boolean
  account_id: number
  _embedded: { tags: Tag[] }
}

export interface Lead extends Card {
  price: number
  status_id: number
  pipeline_id: number
  loss_reason_id: number | null
  closed_at: number | null
  /** The source it came from, when amo knows one. */
  source_id?: number
}

export interface Contact extends Card {
  first_name: string
  last_name: string
  is_unsorted: boolean
}

export type Company = Card

/** A tie of a buyer: to a contact, a company or an element of a list. */
export interface CustomerLink {
  customer_id: number
  to_entity_type: 'contacts' | 'companies' | 'catalog_elements'
  to_entity_id: number
  metadata: Record<string, unknown> | null
}

/** An element of a list tied to a card. */
export interface ElementLink {
  entity_type: EntityType
  entity_id: number
  element_id: number
  catalog_id: number
  quantity?: number
  price_id?: number
}

export interface Subscriber {
  subscriber_id: number
  type: 'user' | 'group'
}

/** Every pair is kept once, the lead before the contact before the company. */
export interface Link {
  entity_type: EntityType
  entity_id: number
  to_entity_type: EntityType
  to_entity_id: number
  metadata: { main_contact: boolean } | null
}

export interface Task {
  id: number
  created_by: number
  updated_by: number
  created_at: number
  updated_at: number
  responsible_user_id: number
  group_id: number
  entity_id: number | null
  entity_type: EntityType | 'customers' | null
  duration: number
  is_completed: boolean
  task_type_id: number
  text: string
  /** amo is PHP: an empty result is an empty list, not an empty object. */
  result: { text: string | null } | never[]
  complete_till: number
  account_id: number
}

export interface Note {
  id: number
  entity_type: CardType
  entity_id: number
  created_by: number
  updated_by: number
  created_at: number
  updated_at: number
  responsible_user_id: number
  group_id: number
  note_type: string
  params: Record<string, unknown>
  /** An ordinary note may be pinned. */
  is_pinned?: boolean
  account_id: number
}

export interface Unsorted {
  uid: string
  source_uid: string | null
  source_name: string | null
  category: 'forms' | 'sip' | 'chats' | 'mail'
  pipeline_id: number
  created_at: number
  metadata: Record<string, unknown>
  account_id: number
  _embedded: { leads: { id: number }[]; contacts: { id: number }[]; companies: { id: number }[] }
}

export interface CardLook {
  show_avatar: boolean
  show_last_message: boolean
  /** Seven places; an empty one is two nulls. */
  positions: { entity_type: number | null; field_name: string | null }[]
}

export interface Enum {
  id: number
  value: string
  sort: number
  code?: string
}

export interface CustomField {
  id: number
  name: string
  type: string
  code: string | null
  sort: number
  is_api_only: boolean
  is_predefined: boolean
  group_id: string | null
  settings: unknown
  remind: string | null
  enums: Enum[] | null
  required_statuses: { status_id: number; pipeline_id: number }[]
  /** `customers`, `segments`, `catalogs` too: see `World.otherFields`. */
  entity_type: EntityType | 'customers' | 'segments' | 'catalogs'
  hidden_statuses?: { status_id: number; pipeline_id: number }[]
  currency?: string | null
  tracking_callback?: string | null
  chained_lists?: { title: string | null; catalog_id: number; parent_catalog_id: number | null }[] | null
  /* Of a list's field. */
  catalog_id?: number
  is_visible?: boolean
  is_required?: boolean
  search_in?: number | string | null
  nested?: { id: number; parent_id: number | null; value: string; sort: number }[] | null
}

export interface FieldGroup {
  /** `leads_…`; the predefined ones are not kept here. */
  id: string
  entity: EntityType | 'customers'
  name: string
  sort: number
  /** What the group lists. amo tells a field its `group_id` only after a write of a field. */
  fields: number[]
}

export interface Status {
  id: number
  name: string
  sort: number
  is_editable: boolean
  pipeline_id: number
  color: string
  /** 1: the stage of incoming requests. */
  type: number
  account_id: number
  /** Told only when asked by `with=descriptions`. */
  descriptions?: { id: number; level: string; description: string }[]
}

export interface Pipeline {
  id: number
  name: string
  sort: number
  is_main: boolean
  is_unsorted_on: boolean
  is_archive: boolean
  account_id: number
  _embedded: { statuses: Status[] }
}

export interface User {
  id: number
  name: string
  email: string
  lang: string
  /** The address of the picture, `/v3/users/{uuid}/avatar/`. */
  avatar?: string
  rights: Record<string, unknown> & { is_admin: boolean; is_active: boolean; group_id: number | null }
  /** Told by amo's own page addresses, and by the API only when asked by `with`. */
  phone_number?: string
  amojo_id?: string
  uuid?: string
  user_rank?: string
}

export interface Role {
  id: number
  name: string
  rights: Record<string, unknown>
}

export interface Widget {
  id: number
  code: string
  version: number | string
  rating: number | string
  settings_template: { key: string; name: string; type: string; is_required: boolean }[]
  is_lead_source: boolean
  is_work_with_dp: boolean
  is_crm_template: boolean
  client_uuid: string | null
  is_active_in_account: boolean
  pipeline_id: number | null
  /** As the installation has set them. */
  settings: Record<string, unknown>
}

export interface Catalog {
  id: number
  name: string
  type: string
  sort: number
  can_add_elements: boolean
  can_show_in_cards: boolean
  can_link_multiple: boolean
  can_be_deleted: boolean
  created_by: number
  updated_by: number
  created_at: number
  updated_at: number
}

export interface CatalogElement {
  id: number
  catalog_id: number
  name: string
  created_by: number
  updated_by: number
  created_at: number
  updated_at: number
  custom_fields_values: CustomFieldValue[] | null
}

export interface Customer {
  id: number
  name: string
  next_price: number | null
  next_date: number | null
  responsible_user_id: number
  /** `null` of a buyer made while they were off. */
  status_id: number | null
  periodicity: number
  created_by: number
  updated_by: number
  created_at: number
  updated_at: number
  is_deleted: boolean
  custom_fields_values: CustomFieldValue[] | null
  /** Bonus points; `null` until any have been given. */
  points: number | null
  account_id: number
  _embedded: { tags: Tag[]; segments: { id: number }[] }
}

export interface CustomerStatus {
  id: number
  name: string
  sort: number
  /** One amo has made itself: it can be neither changed nor taken away. */
  is_default: boolean
  color: string
  /** 0 an ordinary one, 1 a purchase is expected, 2 no purchase, 3 closed, 4 bought lately. */
  type: number
  conditions: unknown[] | null
  account_id: number
}

export interface Segment {
  id: number
  name: string
  color: string
  created_at: number
  updated_at: number
  available_products_price_types: number[]
  bonus_points_conversion_rate: number
  bonus_points_max_discount: number
  custom_fields_values: CustomFieldValue[] | null
  account_id: number
}

export interface Transaction {
  id: number
  customer_id: number
  price: number
  comment: string | null
  completed_at: number
  created_by: number
  updated_by: number
  created_at: number
  updated_at: number
  account_id: number
  catalog_elements: { id: number; metadata: { catalog_id: number; quantity: number } }[]
}

/** An agent of Amma, amoCRM's assistant. */
export interface Agent {
  id: string
  name: string
  description: string
  system_prompt: string
  ai_instructions: string
  avatar: string
  model_size: string
  mcp: { url: string; transport: string; headers: Record<string, string> }
  is_active: boolean
  client_uuid: string
  created_by: number
  created_at: number
  updated_at: number
}

export interface Source {
  id: number
  name: string
  type: number
  pipeline_id: number
  client_uuid: string
  /** Only of a source the integration has made: the others `/sources` does not tell. */
  external_id?: string
  default?: boolean
  origin_code?: string | null
  services?: unknown[]
  /** Kept after its removal: the same `external_id` brings it back. */
  is_removed?: boolean
}

export interface Webhook {
  id: number
  destination: string
  settings: string[]
  sort: number
  disabled: boolean
  created_by: number
  created_at: number
  updated_at: number
}

export interface WebsiteButton {
  source_id: number
  button_id: number
  pipeline_id: number
  trusted_websites: string[]
  has_online_chat: boolean
}

export interface Bot {
  id: number
  name: string
  type_functionality: string
  active: boolean
  is_favorite: boolean
}

export interface BotRun {
  bot_id: number
  entity_id: number
  entity_type: 'leads' | 'contacts' | 'customers'
}

export interface ChatTemplate {
  id: number
  type: string
  name: string
  content: string
  created_at: number
  updated_at: number
  buttons: unknown[]
  attachment: Record<string, unknown> | null
  is_editable: boolean
  external_id: string | null
  /** The fields of a WhatsApp template, as given. */
  waba: Record<string, unknown>
  reviews: { id: number; source_id: number; status: string; reject_reason: string }[]
}

export interface Talk {
  talk_id: number
  chat_id: string
  contact_id: number
  entity_id: number | null
  entity_type: 'lead' | 'customer' | null
  status: string
  is_in_work: boolean
  is_read: boolean
  rate: number
  origin: string | null
  source_id: number | null
  created_at: number
  updated_at: number
}

export interface TalkMessage {
  talk_id: number
  id: string
  chat_id: string
  text: string
  created_at: number
  [field: string]: unknown
}

export interface ContactChat {
  id: number
  contact_id: number
  chat_id: string
}

export interface ShortLink {
  /** The short address. */
  url: string
  /** Where it leads. */
  target: string
  contact_id: number
}

/** The channel of chats of the integration: with it the chats of contacts, the messages of talks and amojo work. */
export interface Channel {
  id: string
  secret: string
}

/** A thread of mail: its letters as amo's mail host writes them; `closed`: its owner shows it to nobody else. */
export interface MailBox {
  closed?: boolean
  messages: Record<string, unknown>[]
}

export interface AmojoMessage {
  scope: string
  /** Of amo. */
  msgid: string
  /** The sender's own. */
  ref_id: string
  conversation_id: string
  /** Of the chat, amo's: `history` asks by it. */
  chat_id: string
  sender: Record<string, unknown>
  receiver?: Record<string, unknown>
  message: Record<string, unknown>
  timestamp: number
  msec_timestamp: number
  silent: boolean
  delivery_status?: Record<string, unknown>
}

export interface Amojo {
  /** Accounts connected to the channel. */
  accounts: Set<string>
  chats: Map<string, { id: string; conversation_id: string; user: Record<string, unknown> }>
  messages: AmojoMessage[]
}

/** What the plan allows; -1: no limit. */
export interface Limits {
  /** Open deals. */
  leads: number
  /** Contacts and companies together. */
  contacts: number
  users: number
  custom_fields: number
  pipelines: number
}

export interface Account {
  id: number
  name: string
  subdomain: string
  language: string
  created_by: number
  updated_by: number
  current_user_id: number
  country: string
  currency: string
  currency_symbol: string
  customers_mode: string
  is_api_filter_enabled: boolean
  is_helpbot_enabled: boolean
  is_technical_account: boolean
  mobile_feature_version: number
  invoices_settings: { lang: string; invoices_catalog_id: number | null }
  is_unsorted_on: boolean
  is_loss_reason_enabled: boolean
  contact_name_display_order: number
  amojo_id: string
  version: number
  drive_url: string
  datetime_settings: Record<string, string>
  task_types: { id: number; name: string; color: string | null; icon_id: number | null; code: string }[]
  users_groups: { id: number; name: string }[]
}

export interface LossReason {
  id: number
  name: string
  sort: number
  created_at: number
  updated_at: number
}

export interface AmoEvent {
  id: string
  type: string
  entity_id: number
  entity_type: 'lead' | 'contact' | 'company' | 'customer' | 'task' | 'catalog_element'
  created_by: number
  created_at: number
  value_after: unknown[]
  value_before: unknown[]
  account_id: number
  /** Of an event of an element: its list. */
  catalog_id?: number
  /** Of a chat message whose event names the deal of the talk: the contact. */
  linked_talk_contact_id?: number
}

export type CardType = EntityType | 'customers'

export interface DriveRecordVersion {
  uuid: string
  /** Without the extension. */
  name: string
  extension: string
  mime_type: string
  content: Uint8Array
  created_at: number
  created_by: { id: number; type: string }
  has_preview: boolean
}

export interface DriveRecord {
  uuid: string
  id: number
  /** The latest first. */
  versions: DriveRecordVersion[]
  main: string
  created_at: number
  created_by: { id: number; type: string }
  updated_at: number
  updated_by: { id: number; type: string }
  /** In the bin since. */
  deleted_at: number | null
  deleted_by: { id: number; type: string } | null
  source_id: number | null
}

/** An upload that has been opened. */
export interface DriveSession {
  id: number
  /** What its part addresses carry. */
  secret: string
  file_name: string
  size: number
  mime_type: string
  file_uuid: string | undefined
  with_preview: boolean
  chunks: Uint8Array[]
  received: number
  created_at: number
}

export interface Drive {
  files: Map<string, DriveRecord>
  sessions: Map<number, DriveSession>
  /** Which card holds which file. */
  ties: { entity: CardType; entity_id: number; file_uuid: string; id: number }[]
  limit: number
  max_file_size: number
  max_part_size: number
  lastId: number
  /** The tokens amo's page has been given for Drive, each with the second it dies in. */
  pageTokens: Map<string, number>
}

export interface World {
  account: Account
  drive: Drive
  users: Map<number, User>
  pipelines: Map<number, Pipeline>
  fields: Record<EntityType, CustomField[]>
  /** Of buyers (`customers`), their `segments` and lists (`catalog:<id>`). */
  otherFields: Map<string, CustomField[]>
  fieldGroups: FieldGroup[]
  roles: Map<number, Role>
  widgets: Map<string, Widget>
  lossReasons: Map<number, LossReason>
  /** Looks of the board's card a pipeline was given; the others have amo's usual one. */
  cardLooks: Map<number, CardLook>
  /** Threads of mail, by their id. */
  mail: Map<number, MailBox>
  leads: Map<number, Lead>
  contacts: Map<number, Contact>
  companies: Map<number, Company>
  tasks: Map<number, Task>
  notes: Map<number, Note>
  unsorted: Map<string, Unsorted>
  catalogs: Map<number, Catalog>
  catalogElements: Map<number, CatalogElement>
  /** The switch of products in the settings: the list of them stays when it is off. */
  productsEnabled: boolean
  customers: Map<number, Customer>
  customerStatuses: Map<number, CustomerStatus>
  segments: Map<number, Segment>
  transactions: Map<number, Transaction>
  agents: Map<string, Agent>
  sources: Map<number, Source>
  webhooks: Map<number, Webhook>
  /** By the id of their source. */
  websiteButtons: Map<number, WebsiteButton>
  bots: Map<number, Bot>
  /** What the runs of bots have started. */
  botRuns: BotRun[]
  /** The ids of waiting steps a `continue` may answer, and the answers given. */
  botWaits: Set<number>
  botReplies: { continue_id: number; body: unknown }[]
  chatTemplates: Map<number, ChatTemplate>
  talks: Map<number, Talk>
  talkMessages: TalkMessage[]
  contactChats: ContactChat[]
  shortLinks: ShortLink[]
  channel: Channel | undefined
  amojo: Amojo
  limits: Limits
  links: Link[]
  elementLinks: ElementLink[]
  /** The ties of buyers, kept apart from those of the cards. */
  customerLinks: CustomerLink[]
  /** Of deals, by their id. */
  subscriptions: Map<number, Subscriber[]>
  /** Contacts and companies share one list, that of `contacts`. */
  tags: Record<EntityType | 'customers', Tag[]>
  events: AmoEvent[]
  /** The last id given out. */
  lastId: number
}
