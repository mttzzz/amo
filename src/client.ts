import { type AccountResource, createAccount } from './account.ts'
import { type Agents, type Ai, AI_ORIGIN, createAgents, createAi } from './agents.ts'
import { type Bots, createBots } from './bots.ts'
import { type Budget, createBudget, type Priority } from './budget.ts'
import { type Calls, createCalls } from './calls.ts'
import { type Catalogs, createCatalogs } from './catalogs.ts'
import { type ChatTemplates, createChatTemplates } from './chat-templates.ts'
import { createCustomFields, type CustomFields } from './custom-fields.ts'
import { createCustomers, type Customers } from './customers.ts'
import { type Cache, createDictionaries, createDirectory, createMemoryCache, type Directory } from './directory.ts'
import { type ByPhone, createEntities, createTurns, type Entities, type EntityKind, withPhones } from './entities.ts'
import { createEvents, type Events } from './events.ts'
import {
  companyChange,
  type CompanyChange,
  companyInput,
  type CompanyInput,
  contactChange,
  type ContactChange,
  contactInput,
  type ContactInput,
} from './inputs.ts'
import { createLeads, type Leads } from './leads.ts'
import { createNotesOfKind, type NoteEntity, type NotesOfKind } from './notes.ts'
import { createRoles, createUsers, type Roles, type Users } from './people.ts'
import { createLossReasons, createPipelines, type LossReasons, type Pipelines } from './pipelines.ts'
import type { Answer as AnswerOf, Operation, Reference } from './reference/index.ts'
import type { FieldsOf } from './shapes.ts'
import { type Company, companyShape, type Contact, contactShape } from './shapes.ts'
import { createShortLinks, type ShortLinks } from './short-links.ts'
import { createSources, type Sources } from './sources.ts'
import { createTags, type Tags, type TagsOf } from './tags.ts'
import { type ContactChats, createContactChats, createTalks, type Talks } from './talks.ts'
import { createTasks, type Tasks } from './tasks.ts'
import {
  type AmoFetch,
  createTransport,
  type Observation,
  type Parts,
  type Tokens,
  type Transport,
} from './transport.ts'
import { createUnsorted, type Unsorted } from './unsorted.ts'
import { createWebhooks, type Webhooks } from './webhooks.ts'
import { createWebsiteButtons, type WebsiteButtons } from './website-buttons.ts'
import { createWidgets, type Widgets } from './widgets.ts'

export interface AmoOptions {
  /** The address of the account: `https://example.amocrm.ru`, `https://example.kommo.com`. */
  origin: string
  tokens: Tokens
  /** 7 requests a second for this client by default: what amo allows one integration in all. Clients on one key share one
   *  budget, and several programs on one key share the seven between them. */
  budget?: Budget
  /** Where fields, stages and people are remembered; in this client by default. */
  cache?: Cache
  /** The way out; the global `fetch` by default. */
  fetch?: AmoFetch
  /** `off` by default: a copy of production holds live keys. */
  writes?: 'on' | 'off'
  /** Hears of every attempt. */
  observe?: (observation: Observation) => void
}

export interface CallOptions {
  /** How often a request may be tried, 4 by default. A write is repeated only when amo has surely not done it. */
  attempts?: number
  /** `high` by default: somebody waits, a read that gets no answer is asked anew after 10, then 20 seconds. `low` gives it 30
   *  at once, and does not wait after a 429 but fails with `limited`. */
  priority?: Priority
  /** Other limits for the attempts of a read, in milliseconds: `[6_000, 6_000, 15_000]`. */
  timeoutsMs?: readonly number[]
  /** With the rights of this person: for the key of an administrator only, and amo refuses an unknown or free one
   *  (`forbidden`). A new card gets him for its responsible person; its author stays nobody (`created_by` 0) all the same. */
  asUser?: number
  /** One deadline for everything asked through this client. When it comes, a read and a write that has not left fail with
   *  its reason (no `AmoError`), a write under way with `unknown_outcome`. Without it a request takes up to 30 seconds. */
  signal?: AbortSignal
}

type AllParts<O extends Operation> = Omit<Reference[O], 'answer'>
/* A query of filters nobody has to give need not be given itself. */
type Needed<T> = { [K in keyof T as Partial<T[K]> extends T[K] ? never : K]: T[K] }
type PartsOf<O extends Operation> = Needed<AllParts<O>> & Partial<AllParts<O>>
type Rest<O extends Operation> = keyof Needed<AllParts<O>> extends never ? [PartsOf<O>?] : [PartsOf<O>]

export interface Amo {
  leads: Leads
  contacts: Entities<Contact, 'leads' | 'catalog_elements' | 'customers', ContactInput, ContactChange> &
    ByPhone<Contact>
  companies: Entities<Company, 'contacts' | 'leads' | 'catalog_elements' | 'customers', CompanyInput, CompanyChange> &
    ByPhone<Company>
  /** The tags of a kind of cards; those of one card come with it. */
  tags: (entity_type: TagsOf) => Tags
  tasks: Tasks
  /** The notes of all cards of a kind; those of one card: `leads.notes(id)`. */
  notes: (entity_type: NoteEntity) => NotesOfKind
  /** Calls of a telephony, by the phone alone. */
  calls: Calls
  /** What has happened in the account. */
  events: Events
  unsorted: Unsorted
  /** Lists and their elements: goods, invoices, lists of one's own. */
  catalogs: Catalogs
  /** Buyers, their purchases, statuses and segments. */
  customers: Customers
  /** Agents of Amma. */
  agents: Agents
  /** What Kommo's AI agent reads; on a host of its own. */
  ai: Ai
  sources: Sources
  websiteButtons: WebsiteButtons
  bots: Bots
  chatTemplates: ChatTemplates
  talks: Talks
  contactChats: ContactChats
  shortLinks: ShortLinks
  webhooks: Webhooks
  /** The setup of custom fields and their groups: `fields('leads')`, `fields({ catalog: 5 })`. The quick way to read
   *  them is `directory`. */
  fields: (of: FieldsOf) => CustomFields
  /** Pipelines and their stages: `pipelines.stages(5)`. */
  pipelines: Pipelines
  lossReasons: LossReasons
  users: Users
  roles: Roles
  widgets: Widgets
  /** The account with every `with`; `directory.account()` is the remembered short way. */
  account: AccountResource
  /** Fields, stages, people, the account: asked when needed, remembered for minutes. */
  directory: Directory
  /** Any other method of the reference, typed by it; what comes back is not checked. `null`: an answer without a body. */
  call: <O extends Operation>(operation: O, ...parts: Rest<O>) => Promise<AnswerOf<O> | null>
  /** The same account, key, budget and memory with other manners. */
  with: (options: CallOptions) => Amo
  /** What the other entries stand on (`createPrivate(amo)`), and the way to an address nobody has wrapped. */
  transport: Transport
}

/** Ten requests that meet one refusal exchange the key once: a refresh key works a single time. */
function renewingOnce({ get, renew }: Tokens): Tokens {
  if (!renew) return { get }
  const renewals = new Map<string, Promise<string | null>>()
  return {
    get,
    renew(stale) {
      const known = renewals.get(stale)
      if (known) return known
      const renewal = Promise.resolve(renew(stale)).finally(() => renewals.delete(stale))
      renewals.set(stale, renewal)
      return renewal
    },
  }
}

const CONTACTS: EntityKind<Contact, ContactInput, ContactChange> = {
  type: 'contacts',
  operations: {
    list: 'GET /api/v4/contacts',
    get: 'GET /api/v4/contacts/{id}',
    add: 'POST /api/v4/contacts',
    edit: 'PATCH /api/v4/contacts/{id}',
    editMany: 'PATCH /api/v4/contacts',
  },
  shape: contactShape,
  newShape: contactInput,
  changeShape: contactChange,
}
const COMPANIES: EntityKind<Company, CompanyInput, CompanyChange> = {
  type: 'companies',
  operations: {
    list: 'GET /api/v4/companies',
    get: 'GET /api/v4/companies/{id}',
    add: 'POST /api/v4/companies',
    edit: 'PATCH /api/v4/companies/{id}',
    editMany: 'PATCH /api/v4/companies',
  },
  shape: companyShape,
  newShape: companyInput,
  changeShape: companyChange,
}

export function createAmo(options: AmoOptions): Amo {
  const { origin, tokens, writes = 'off', observe } = options
  if (new URL(origin).origin !== origin) throw new TypeError(`origin must be bare, like https://example.amocrm.ru`)
  const budget = options.budget ?? createBudget({ perSecond: 7 })
  const cache = options.cache ?? createMemoryCache()
  /* The global one is looked up at every request: a project may wrap it later. */
  const fetch: AmoFetch = options.fetch ?? ((url, init) => globalThis.fetch(url, init))

  const common = { origin, tokens: renewingOnce(tokens), budget, fetch, writes, observe }
  /* Asked by whoever comes first, for all: without his deadline. */
  const dictionaries = createDictionaries(createTransport({ ...common, attempts: 4, priority: 'high' }), cache, origin)
  /* One queue for every manner of this client: two reads and writes of one card must not pass each other. */
  const turns = createTurns()

  function build(manners: CallOptions): Amo {
    const { attempts = 4, priority = 'high', ...rest } = manners
    const transport = createTransport({ ...common, attempts, priority, ...rest })
    const directory = createDirectory(dictionaries, manners.signal)
    /* Made when asked for: a project uses few of them. */
    return {
      get leads() {
        return createLeads(transport, directory, turns)
      },
      get contacts() {
        return withPhones(CONTACTS.operations.list, createEntities(transport, directory, CONTACTS, turns))
      },
      get companies() {
        return withPhones(COMPANIES.operations.list, createEntities(transport, directory, COMPANIES, turns))
      },
      get tasks() {
        return createTasks(transport)
      },
      tags: (entity_type) => createTags(transport, entity_type),
      notes: (entity_type) => createNotesOfKind(transport, entity_type),
      get calls() {
        return createCalls(transport)
      },
      get events() {
        return createEvents(transport)
      },
      get unsorted() {
        return createUnsorted(transport, directory)
      },
      get catalogs() {
        return createCatalogs(transport, directory)
      },
      get customers() {
        return createCustomers(transport, directory)
      },
      get agents() {
        return createAgents(transport)
      },
      get ai() {
        return createAi(createTransport({ ...common, origin: AI_ORIGIN, home: origin, attempts, priority, ...rest }))
      },
      get sources() {
        return createSources(transport)
      },
      get websiteButtons() {
        return createWebsiteButtons(transport)
      },
      get bots() {
        return createBots(transport)
      },
      get chatTemplates() {
        return createChatTemplates(transport)
      },
      get talks() {
        return createTalks(transport)
      },
      get contactChats() {
        return createContactChats(transport)
      },
      get shortLinks() {
        return createShortLinks(transport)
      },
      get webhooks() {
        return createWebhooks(transport)
      },
      fields: (of) => createCustomFields(transport, directory, of),
      get pipelines() {
        return createPipelines(transport, directory)
      },
      get lossReasons() {
        return createLossReasons(transport)
      },
      get users() {
        return createUsers(transport, directory)
      },
      get roles() {
        return createRoles(transport, directory)
      },
      get widgets() {
        return createWidgets(transport)
      },
      get account() {
        return createAccount(transport)
      },
      directory,
      async call<O extends Operation>(operation: O, ...[parts]: Rest<O>) {
        const { path, query, body }: Parts = parts ?? {}
        const answer = await transport.send(operation, { path, query, body })
        return answer.body
      },
      with: (changed) => build({ ...manners, ...changed }),
      transport,
    }
  }

  return build({})
}
