// The account's data in amo's own shape. What is derived (`_links`, linked entities, `closest_task_at`) is not stored.

export type EntityType = 'leads' | 'contacts' | 'companies'

export interface FieldValue {
  value: unknown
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
}

export interface Contact extends Card {
  first_name: string
  last_name: string
  is_unsorted: boolean
}

export type Company = Card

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
  entity_type: EntityType | null
  duration: number
  is_completed: boolean
  task_type_id: number
  text: string
  /** amo is PHP: an empty result is an empty list, not an empty object. */
  result: { text: string } | never[]
  complete_till: number
  account_id: number
}

export interface Note {
  id: number
  entity_type: EntityType
  entity_id: number
  created_by: number
  updated_by: number
  created_at: number
  updated_at: number
  responsible_user_id: number
  group_id: number
  note_type: string
  params: Record<string, unknown>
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

export interface Enum {
  id: number
  value: string
  sort: number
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
  entity_type: EntityType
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
  rights: Record<string, unknown> & { is_admin: boolean; is_active: boolean; group_id: number | null }
  /** Told by amo's own page addresses, and by the API only when asked by `with`. */
  phone_number?: string
  amojo_id?: string
}

export interface Catalog {
  id: number
  name: string
  type: string
}

export interface CatalogElement {
  id: number
  catalog_id: number
  name: string
}

export interface Source {
  id: number
  name: string
  type: number
  pipeline_id: number
  client_uuid: string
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
  entity_type: 'lead' | 'contact' | 'company'
  created_by: number
  created_at: number
  value_after: unknown[]
  value_before: unknown[]
  account_id: number
}

export interface World {
  account: Account
  users: Map<number, User>
  pipelines: Map<number, Pipeline>
  fields: Record<EntityType, CustomField[]>
  lossReasons: Map<number, LossReason>
  leads: Map<number, Lead>
  contacts: Map<number, Contact>
  companies: Map<number, Company>
  tasks: Map<number, Task>
  notes: Map<number, Note>
  unsorted: Map<string, Unsorted>
  catalogs: Map<number, Catalog>
  catalogElements: Map<number, CatalogElement>
  sources: Map<number, Source>
  limits: Limits
  links: Link[]
  tags: Record<EntityType, Tag[]>
  events: AmoEvent[]
  /** The last id given out. */
  lastId: number
}
