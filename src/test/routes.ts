// Every address the server knows. A new section of the API is one more handler file and its lines here.

import { METHODS, RUSSIAN_METHODS } from '../reference/index.ts'
import {
  createCalls,
  createNotes,
  createTasks,
  getNote,
  getTask,
  listEvents,
  listNotes,
  listTasks,
  updateTasks,
} from './activity.ts'
import { createCards, createComplex, getCard, listCards, updateCards } from './cards.ts'
import {
  getAccount,
  getField,
  getLossReason,
  getPipeline,
  getStatus,
  getSubdomain,
  getUser,
  listFields,
  listLossReasons,
  listPipelines,
  listStatuses,
  listUsers,
} from './directory.ts'
import { createLinks, getLinks, getManyLinks, removeLinks } from './links.ts'
import {
  deleteCards,
  deleteCatalog,
  deleteElements,
  deleteTags,
  deleteTasks,
  editOne,
  getCurrent,
  getLimits,
  getManagers,
  renameSource,
  restoreCards,
  searchAll,
  sumStages,
} from './private.ts'
import type { Handler } from './reply.ts'
import { acceptUnsorted, createUnsorted, declineUnsorted, getUnsorted, linkUnsorted, listUnsorted } from './unsorted.ts'

export type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE'

/** `'*'` or a method and a path pattern: `'GET /api/v4/{entity_type}/notes'`, `'POST /ajax/leads/multiple/delete/'`. */
export type TrapOn = '*' | `${Method} /${'api/v4' | 'ajax' | 'private' | 'oauth2'}/${string}`

/** A slash at the end of a path means nothing. */
export const withoutSlash = (path: string) => path.replace(/(?<=.)\/$/, '')

const PLACEHOLDERS: Record<string, RegExp> = {
  '{entity}': /^(?:leads|contacts|companies)$/,
  '{id}': /^\d+$/,
  '{uid}': /^[\da-z]+$/,
}

export interface Route {
  method: Method
  segments: string[]
  handler: Handler
}

const route = (method: Method, path: string, handler: Handler): Route => ({
  method,
  segments: path.split('/'),
  handler,
})

const ROUTES: Route[] = [
  route('GET', '/api/v4/account', getAccount),
  route('GET', '/api/v4/users', listUsers),
  route('GET', '/api/v4/users/{id}', getUser),
  route('GET', '/api/v4/leads/pipelines', listPipelines),
  route('GET', '/api/v4/leads/pipelines/{id}', getPipeline),
  route('GET', '/api/v4/leads/pipelines/{id}/statuses', listStatuses),
  route('GET', '/api/v4/leads/pipelines/{id}/statuses/{id}', getStatus),
  route('GET', '/api/v4/leads/loss_reasons', listLossReasons),
  route('GET', '/api/v4/leads/loss_reasons/{id}', getLossReason),
  route('GET', '/api/v4/{entity}/custom_fields', listFields),
  route('GET', '/api/v4/{entity}/custom_fields/{id}', getField),

  route('GET', '/api/v4/leads/unsorted', listUnsorted),
  route('GET', '/api/v4/leads/unsorted/{uid}', getUnsorted),
  route('POST', '/api/v4/leads/unsorted/forms', (ctx) => createUnsorted(ctx, 'forms')),
  route('POST', '/api/v4/leads/unsorted/sip', (ctx) => createUnsorted(ctx, 'sip')),
  route('POST', '/api/v4/leads/unsorted/{uid}/accept', acceptUnsorted),
  route('DELETE', '/api/v4/leads/unsorted/{uid}/decline', declineUnsorted),
  route('POST', '/api/v4/leads/unsorted/{uid}/link', linkUnsorted),
  route('POST', '/api/v4/leads/complex', createComplex),

  route('GET', '/api/v4/{entity}/notes', listNotes),
  route('POST', '/api/v4/{entity}/notes', createNotes),
  route('GET', '/api/v4/{entity}/notes/{id}', getNote),
  route('GET', '/api/v4/{entity}/{id}/notes', listNotes),
  route('POST', '/api/v4/{entity}/{id}/notes', createNotes),
  route('GET', '/api/v4/{entity}/{id}/notes/{id}', getNote),

  route('GET', '/api/v4/{entity}/links', getManyLinks),
  route('GET', '/api/v4/{entity}/{id}/links', getLinks),
  route('POST', '/api/v4/{entity}/{id}/link', createLinks),
  route('POST', '/api/v4/{entity}/{id}/unlink', removeLinks),

  route('GET', '/api/v4/tasks', listTasks),
  route('POST', '/api/v4/tasks', createTasks),
  route('PATCH', '/api/v4/tasks', updateTasks),
  route('GET', '/api/v4/tasks/{id}', getTask),
  route('PATCH', '/api/v4/tasks/{id}', updateTasks),
  route('POST', '/api/v4/calls', createCalls),
  route('GET', '/api/v4/events', listEvents),

  route('GET', '/api/v4/{entity}', listCards),
  route('POST', '/api/v4/{entity}', createCards),
  route('PATCH', '/api/v4/{entity}', updateCards),
  route('GET', '/api/v4/{entity}/{id}', getCard),
  route('PATCH', '/api/v4/{entity}/{id}', updateCards),

  route('GET', '/oauth2/account/subdomain', getSubdomain),

  route('POST', '/ajax/todo/multiple/delete', deleteTasks),
  route('POST', '/ajax/{entity}/multiple/delete', deleteCards),
  route('POST', '/ajax/restore/{entity}', restoreCards),
  route('POST', '/private/notes/edit2.php', editOne),
  route('POST', '/ajax/v1/catalog_elements/set', deleteElements),
  route('POST', '/ajax/v1/catalogs/set', deleteCatalog),
  route('DELETE', '/ajax/v3/tags', deleteTags),
  route('GET', '/ajax/v1/elements/list', searchAll),
  route('POST', '/ajax/leads/sum/{id}', sumStages),
  route('GET', '/ajax/v4/help/limits', getLimits),
  route('GET', '/ajax/get_managers_with_group', getManagers),
  route('GET', '/private/api/v2/json/accounts/current', getCurrent),
  route('PATCH', '/ajax/v4/sources/{id}', renameSource),
]

const isPlaceholder = (segment: string) => segment.startsWith('{')

/** The route of a request and the values of its placeholders. */
export function findRoute(method: string, path: string): { route: Route; params: string[] } | undefined {
  const actual = path.split('/')
  const found = ROUTES.find(
    (one) =>
      one.method === method &&
      one.segments.length === actual.length &&
      one.segments.every((segment, place) =>
        isPlaceholder(segment) ? PLACEHOLDERS[segment]!.test(actual[place]!) : segment === actual[place],
      ),
  )
  if (!found) return undefined
  return { route: found, params: actual.filter((_, place) => isPlaceholder(found.segments[place]!)) }
}

const DOCUMENTED = [...Object.keys(METHODS), ...Object.keys(RUSSIAN_METHODS)].map((operation) => {
  const [method, path = ''] = operation.split(' ')
  const pattern = path.replaceAll(/\{(?<name>\w+)\}/g, (_, name: string) =>
    /(?:^|_)id$/.test(name) ? '\\d+' : '[^/]+',
  )
  return { method, path: new RegExp(`^${pattern}$`) }
})

/** Whether amo has such an address by its reference. */
export const isDocumented = (method: string, path: string): boolean =>
  DOCUMENTED.some((one) => one.method === method && one.path.test(path))

/** Refuses a pattern that no address of the server could ever meet: a trap must not do nothing in silence. */
export function checkPattern(on: string): void {
  if (on === '*') return
  const [method, path, more] = on.split(' ')
  const parts = path === undefined ? [] : withoutSlash(path).split('/')
  const meets = (one: Route) =>
    one.method === method &&
    one.segments.length === parts.length &&
    parts.every((part, place) => {
      const segment = one.segments[place]!
      if (isPlaceholder(part)) return isPlaceholder(segment)
      return isPlaceholder(segment) ? PLACEHOLDERS[segment]!.test(part) : part === segment
    })
  if (more !== undefined || !ROUTES.some(meets)) throw new Error(`no address of the server meets '${on}'`)
}

/** Whether a trap set `on` a pattern is for this request. */
export function covers(on: TrapOn, method: string, path: string, met: Route | undefined): boolean {
  if (on === '*') return true
  const [wanted, pattern] = on.split(' ')
  const parts = withoutSlash(pattern!).split('/')
  const actual = path.split('/')
  return (
    wanted === method &&
    parts.length === actual.length &&
    parts.every((part, place) =>
      isPlaceholder(part) ? met !== undefined && isPlaceholder(met.segments[place]!) : part === actual[place],
    )
  )
}
