import { type Budget, createBudget, type Priority } from './budget.ts'
import { type Cache, createDictionaries, createDirectory, createMemoryCache, type Directory } from './directory.ts'
import { createEntities, type Entities, type EntityKind } from './entities.ts'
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
import type { Answer as AnswerOf, Operation, Reference } from './reference/index.ts'
import { type Company, companyShape, type Contact, contactShape } from './shapes.ts'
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
  /** `high` by default. `low` does not wait after a 429 but fails with `limited`. */
  priority?: Priority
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
  contacts: Entities<Contact, 'leads' | 'catalog_elements', ContactInput, ContactChange>
  companies: Entities<Company, 'contacts' | 'leads' | 'catalog_elements', CompanyInput, CompanyChange>
  tasks: Tasks
  unsorted: Unsorted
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

  function build(manners: CallOptions): Amo {
    const { attempts = 4, priority = 'high', signal } = manners
    const transport = createTransport({ ...common, attempts, priority, signal })
    const directory = createDirectory(dictionaries, signal)
    /* Made when asked for: a project uses few of them. */
    return {
      get leads() {
        return createLeads(transport, directory)
      },
      get contacts() {
        return createEntities(transport, directory, CONTACTS)
      },
      get companies() {
        return createEntities(transport, directory, COMPANIES)
      },
      get tasks() {
        return createTasks(transport)
      },
      get unsorted() {
        return createUnsorted(transport, directory)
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
