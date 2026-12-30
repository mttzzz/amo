import { z } from '#zod'

import { type AccountResource, createAccount } from '../account.ts'
import { readBody } from '../answers.ts'
import { type Budget, createBudget } from '../budget.ts'
import { type Calls, createCalls } from '../calls.ts'
import { type Catalogs, createCatalogs } from '../catalogs.ts'
import type { AmoOptions, CallOptions } from '../client.ts'
import { type Companies, type Contacts, createCompanies, createContacts } from '../contacts.ts'
import { createCustomFields, type CustomFields } from '../custom-fields.ts'
import { createCustomers, type Customers } from '../customers.ts'
import { createBuyersSwitch } from '../customers/switch.ts'
import {
  type Cache,
  createDictionaries,
  createDirectory,
  createMemoryCache,
  type Dictionaries,
  type Directory,
  type FieldEncoder,
} from '../directory.ts'
import { createTurns, type Turns } from '../entities.ts'
import { createEvents, type Events } from '../events.ts'
import { createFiles, type Files } from '../files/index.ts'
import { createLeads, type Leads } from '../leads.ts'
import { createNotesOfKind, type NoteEntity, type NotesOfKind } from '../notes.ts'
import { createUsers, type Users } from '../people.ts'
import { createPipelines, type Pipelines } from '../pipelines.ts'
import type { FieldsOf } from '../shapes/common.ts'
import { createSources, type Sources } from '../sources.ts'
import { createTags, type Tags, type TagsOf } from '../tags.ts'
import { createTalks, type Talks } from '../talks.ts'
import { createTasks, type Tasks } from '../tasks.ts'
import { createTransport, type Tokens, type Transport } from '../transport.ts'
import { createUnsorted, type Unsorted } from '../unsorted.ts'
import { pageToken } from './drive.ts'

/* THE CLIENT IN AMO'S OWN PAGE, for a widget. There the cookies of the employee stand for a key, and every kilobyte is loaded
   by every employee. So the client is not one object with everything in it but a small stem, and each section is a function
   of its own that a bundler leaves out when nobody calls it:

       const amo = createPage({ budget, fetch })
       for await (const { items } of contacts(amo).pages({ query })) …

   The checks of answers are the same, without the weight of zod: see `zod.ts`. */

export interface PageOptions extends Omit<AmoOptions, 'origin' | 'tokens'> {
  /** The account of this page by default. */
  origin?: string
}

/** What the sections of one page share: one memory, one queue. Each is made by whoever needs it first. */
interface Shared {
  /** The way of the page's own manners, for what is asked on behalf of all: not those of whoever happened to come first,
   *  or a background job would leave a person its patience. No deadline of one caller either. */
  own: Transport
  cache?: Cache
  dictionaries?: Dictionaries
  turns?: Turns
  driveToken?: Tokens
}

export interface PageAmo {
  /** The way to an address nobody has wrapped. */
  transport: Transport
  /** The same page with other manners. */
  with: (manners: Omit<CallOptions, 'asUser'>) => PageAmo
  /** Of the library itself. */
  readonly shared: Shared
}

export function createPage(options: PageOptions = {}): PageAmo {
  const { origin = globalThis.location.origin, writes = 'off', observe, ended, pausesMs, cache } = options
  const budget: Budget = options.budget ?? createBudget({ perSecond: 7 })
  const fetch = options.fetch ?? ((url: string, init: RequestInit) => globalThis.fetch(url, init))
  const common = { origin, tokens: { get: () => '' }, isPage: true, budget, fetch, writes, observe, ended, pausesMs }
  const way = (manners: CallOptions): Transport =>
    createTransport({ ...common, ...manners, attempts: manners.attempts ?? 4, priority: manners.priority ?? 'high' })
  const shared: Shared = { own: way({}), cache }
  const build = (manners: CallOptions): PageAmo => ({
    transport: way(manners),
    with: (changed) => build({ ...manners, ...changed }),
    shared,
  })
  return build({})
}

const DISPOSABLE = 'GET /ajax/v2/integrations/{uuid}/disposable_token'
const disposable = z.object({ token: z.string().min(1) })

/**
 * A fresh token of the page for your integration, what `$authorizedAjax` puts into `X-Auth-Token` of a request to your
 * server, which reads it with `readPageToken` of `/oauth`. It lives half an hour. amo's page keeps one for 25 minutes and
 * may hand out one that your server already finds dead: after its 401 ask here, past that cache, and send the request once
 * more. An integration that is not installed in the account is `invalid`, and so is a request with a key instead of cookies.
 * What amo answers a browser was not seen by ourselves: it is read as `{ token }`.
 */
export async function disposableToken({ transport }: PageAmo, uuid: string): Promise<string> {
  const answer = await transport.send(DISPOSABLE, { path: { uuid } })
  return readBody(disposable, DISPOSABLE, answer).token
}

/** Fields, stages, people, the account: asked when needed, remembered for minutes. */
export function directory({ transport, shared }: PageAmo): Directory & FieldEncoder {
  shared.dictionaries ??= createDictionaries(shared.own, shared.cache ?? createMemoryCache(), transport.origin)
  return createDirectory(shared.dictionaries, transport.signal)
}

const turnsOf = ({ shared }: PageAmo): Turns => (shared.turns ??= createTurns())

export const leads = (amo: PageAmo): Leads => createLeads(amo.transport, directory(amo), turnsOf(amo))
export const contacts = (amo: PageAmo): Contacts => createContacts(amo.transport, directory(amo), turnsOf(amo))
export const companies = (amo: PageAmo): Companies => createCompanies(amo.transport, directory(amo), turnsOf(amo))
export const customers = (amo: PageAmo): Customers => createCustomers(amo.transport, directory(amo))
export const catalogs = (amo: PageAmo): Catalogs => createCatalogs(amo.transport, directory(amo))
export const unsorted = (amo: PageAmo): Unsorted => createUnsorted(amo.transport, directory(amo))
export const tasks = ({ transport }: PageAmo): Tasks => createTasks(transport)
/* Those of buyers go over their transport: while buyers are off amo answers with nothing. */
const buyersOr = (amo: PageAmo, of: string) =>
  of === 'customers'
    ? createBuyersSwitch(amo.transport, directory(amo), { at: Number.NEGATIVE_INFINITY }).transport
    : amo.transport
export const notes = (amo: PageAmo, of: NoteEntity): NotesOfKind => createNotesOfKind(buyersOr(amo, of), of)
export const tags = (amo: PageAmo, of: TagsOf): Tags => createTags(buyersOr(amo, of), of)
export const calls = ({ transport }: PageAmo): Calls => createCalls(transport)
export const events = ({ transport }: PageAmo): Events => createEvents(transport)
export const talks = ({ transport }: PageAmo): Talks => createTalks(transport)
export const sources = ({ transport }: PageAmo): Sources => createSources(transport)
export const account = ({ transport }: PageAmo): AccountResource => createAccount(transport)
export const users = (amo: PageAmo): Users => createUsers(amo.transport, directory(amo))
export const pipelines = (amo: PageAmo): Pipelines => createPipelines(amo.transport, directory(amo), turnsOf(amo))
export const fields = (amo: PageAmo, of: FieldsOf): CustomFields =>
  createCustomFields(amo.transport, directory(amo), of)

/** Drive and the files of cards, with the rights of the employee and no right of an integration: see `drive.ts`. **His
 *  uploads stop at the quota** (`over_plan`), unlike those of a key. */
export const files = (amo: PageAmo): Files => {
  amo.shared.driveToken ??= pageToken(amo.shared.own)
  return createFiles({ transport: amo.transport, directory: directory(amo) }, { pageToken: amo.shared.driveToken })
}

export { AmoError, isAmoError } from '../errors.ts'
export { fileValue } from '../files/index.ts'
export { dayOf, emailsOf, fieldValue, fieldValues, phonesOf, startOfDay } from '../fields.ts'
