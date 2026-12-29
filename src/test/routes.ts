// Every address the server knows. A new section of the API is one more handler file and its lines here.

import { METHODS, RUSSIAN_METHODS } from '../reference/index.ts'
import {
  createCalls,
  createNotes,
  createTasks,
  getEvent,
  getNote,
  getTask,
  listEvents,
  listEventTypes,
  listNotes,
  listTasks,
  notifyCall,
  pinNote,
  unpinNote,
  updateNotes,
  updateTasks,
} from './activity.ts'
import { addSource, createAgents, getAgent, importProducts, listAgents, removeAgent, updateAgent } from './agents.ts'
import {
  connectChannel,
  createChat,
  deliveryStatus,
  disconnectChannel,
  history,
  postMessage,
  react,
  typing,
} from './amojo.ts'
import { continueBot, getBot, listBots, runBot, runBots, runBotsOld, stopBot } from './bots.ts'
import { pageList } from './card-pages.ts'
import { createCards, createComplex, getCard, listCards, updateCards } from './cards.ts'
import {
  createCatalogs,
  createElements,
  getCatalog,
  getElement,
  getProducts,
  listCatalogs,
  listElements,
  setProducts,
  updateCatalogs,
  updateElements,
} from './catalogs.ts'
import {
  createTemplates,
  decideReview,
  getTemplate,
  listTemplates,
  removeTemplate,
  removeTemplates,
  submitTemplate,
  updateTemplate,
  updateTemplates,
} from './chat-templates.ts'
import {
  createFields,
  createGroups,
  getField,
  getGroup,
  listFields,
  listGroups,
  removeField,
  removeGroup,
  updateField,
  updateFields,
  updateGroup,
} from './custom-fields.ts'
import {
  createCustomerLinks,
  createCustomers,
  createSegments,
  createStatuses as createCustomerStatuses,
  createTransactions,
  deleteCustomers,
  getCustomer,
  getCustomerLinks,
  getCustomerSubscriptions,
  getSegment,
  getStatus as getCustomerStatus,
  getTransaction,
  givePoints,
  listCustomers,
  listSegments,
  listStatuses as listCustomerStatuses,
  listTransactions,
  removeCustomerLinks,
  removeSegment,
  removeStatus as removeCustomerStatus,
  removeTransaction,
  setMode,
  updateCustomers,
  updateSegment,
  updateStatus as updateCustomerStatus,
} from './customers.ts'
import {
  getAccount,
  getLossReason,
  getPipeline,
  getStatus,
  getSubdomain,
  getUser,
  listCurrencies,
  listLossReasons,
  listPipelines,
  listStatuses,
  listUsers,
} from './directory.ts'
import {
  attachFiles,
  countFiles,
  deleteFiles,
  detachFiles,
  download,
  editDriveFile,
  getCardFiles,
  getDriveFile,
  getFileLinks,
  getManyFileLinks,
  issueToken,
  listDriveFiles,
  listVersions,
  openSession,
  restoreFiles,
  statsFiles,
  storage,
  uploadPart,
} from './drive.ts'
import { createLinks, getLinks, getManyLinks, getSubscriptions, removeLinks } from './links.ts'
import { createRoles, createUsers, getRole, listRoles, removeRole, switchUsers, updateRole } from './people.ts'
import {
  createPipelines,
  createReasons,
  createStatuses,
  removePipeline,
  removeReason,
  removeStatus,
  updatePipeline,
  updateReason,
  updateStatus,
} from './pipelines.ts'
import { getCurrent, getLimits, getManagers, renameSource, searchAll, sumStages } from './private-account.ts'
import { avatar, chatHistory, chatSend, chatSession, mailThread } from './private-chats.ts'
import { acceptMany, closeTasks, declineMany, jobState, leadsList, setJob } from './private-jobs.ts'
import { calendarDay, oldList } from './private-lists.ts'
import { contactDoubles, leadDoubles, mergeInfo, mergeSave, setLinks, timeline, unmerge } from './private-merge.ts'
import {
  addDepartment,
  archivePipeline,
  getCardLook,
  removeDepartment,
  renameDepartment,
  setCardLook,
  setTaskTypes,
} from './private-setup.ts'
import { listTabs, setTabs } from './private-tabs.ts'
import {
  deleteCards,
  deleteCatalog,
  deleteElements,
  deleteTags,
  deleteTasks,
  editOne,
  restoreCards,
} from './private.ts'
import type { Handler } from './reply.ts'
import { isSignIn } from './sign-in.ts'
import {
  addOnlineChat,
  createButton,
  createShortLinks,
  createSources,
  getButton,
  getSource,
  listButtons,
  listSources,
  removeSource,
  removeSources,
  updateButton,
  updateSource,
  updateSources,
} from './sources.ts'
import { createTags, listTags } from './tags.ts'
import {
  closeTalk,
  getTalk,
  linkContactChats,
  listContactChats,
  listMessages,
  listTalks,
  sendMessage,
} from './talks.ts'
import { acceptUnsorted, createUnsorted, declineUnsorted, getUnsorted, linkUnsorted, listUnsorted } from './unsorted.ts'
import { listWebhooks, subscribe, unsubscribe } from './webhooks.ts'
import { getWidget, installWidget, listWidgets, removeWidget } from './widgets.ts'

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

/** `'*'` or a method and a path pattern: `'GET /api/v4/{entity_type}/notes'`, `'POST /ajax/leads/multiple/delete/'`. */
export type TrapOn =
  | '*'
  | `${Method} /${'api/v4' | 'api/v2' | 'ajax' | 'private' | 'oauth2' | 'v1.0' | 'v1' | 'v2' | 'v3' | 'upload' | 'download' | 'storage'}/${string}`

/** A slash at the end of a path means nothing. */
export const withoutSlash = (path: string) => path.replace(/(?<=.)\/$/, '')

const PLACEHOLDERS: Record<string, RegExp> = {
  '{entity}': /^(?:leads|contacts|companies)$/,
  '{id}': /^\d+$/,
  '{uid}': /^[\da-z]+$/,
  '{card}': /^(?:leads|contacts|companies|customers)$/,
  '{part}': /^[^/]+$/,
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
  route('GET', '/api/v4/currencies', listCurrencies),
  route('GET', '/api/v4/users', listUsers),
  route('GET', '/api/v4/users/{id}', getUser),
  route('GET', '/api/v4/leads/pipelines', listPipelines),
  route('GET', '/api/v4/leads/pipelines/{id}', getPipeline),
  route('GET', '/api/v4/leads/pipelines/{id}/statuses', listStatuses),
  route('GET', '/api/v4/leads/pipelines/{id}/statuses/{id}', getStatus),
  route('GET', '/api/v4/leads/loss_reasons', listLossReasons),
  route('GET', '/api/v4/leads/loss_reasons/{id}', getLossReason),
  route('POST', '/api/v4/users', createUsers),
  route('POST', '/api/v4/users/activate', switchUsers(true)),
  route('POST', '/api/v4/users/deactivate', switchUsers(false)),
  route('GET', '/api/v4/roles', listRoles),
  route('POST', '/api/v4/roles', createRoles),
  route('GET', '/api/v4/roles/{id}', getRole),
  route('PATCH', '/api/v4/roles/{id}', updateRole),
  route('DELETE', '/api/v4/roles/{id}', removeRole),
  route('POST', '/api/v4/leads/pipelines', createPipelines),
  route('PATCH', '/api/v4/leads/pipelines/{id}', updatePipeline),
  route('DELETE', '/api/v4/leads/pipelines/{id}', removePipeline),
  route('POST', '/api/v4/leads/pipelines/{id}/statuses', createStatuses),
  route('PATCH', '/api/v4/leads/pipelines/{id}/statuses/{id}', updateStatus),
  route('DELETE', '/api/v4/leads/pipelines/{id}/statuses/{id}', removeStatus),
  route('POST', '/api/v4/leads/loss_reasons', createReasons),
  route('PATCH', '/api/v4/leads/loss_reasons/{id}', updateReason),
  route('DELETE', '/api/v4/leads/loss_reasons/{id}', removeReason),
  route('GET', '/api/v4/widgets', listWidgets),
  route('GET', '/api/v4/widgets/{part}', getWidget),
  route('POST', '/api/v4/widgets/{part}', installWidget),
  route('DELETE', '/api/v4/widgets/{part}', removeWidget),

  route('GET', '/api/v4/{card}/custom_fields', listFields('card')),
  route('POST', '/api/v4/{card}/custom_fields', createFields('card')),
  route('PATCH', '/api/v4/{card}/custom_fields', updateFields('card')),
  route('GET', '/api/v4/{card}/custom_fields/groups', listGroups),
  route('POST', '/api/v4/{card}/custom_fields/groups', createGroups),
  route('GET', '/api/v4/{card}/custom_fields/groups/{part}', getGroup),
  route('PATCH', '/api/v4/{card}/custom_fields/groups/{part}', updateGroup),
  route('DELETE', '/api/v4/{card}/custom_fields/groups/{part}', removeGroup),
  route('GET', '/api/v4/{card}/custom_fields/{id}', getField('card')),
  route('PATCH', '/api/v4/{card}/custom_fields/{id}', updateField('card')),
  route('DELETE', '/api/v4/{card}/custom_fields/{id}', removeField('card')),
  route('GET', '/api/v4/customers/segments/custom_fields', listFields('segments')),
  route('POST', '/api/v4/customers/segments/custom_fields', createFields('segments')),
  route('PATCH', '/api/v4/customers/segments/custom_fields', updateFields('segments')),
  route('GET', '/api/v4/customers/segments/custom_fields/{id}', getField('segments')),
  route('PATCH', '/api/v4/customers/segments/custom_fields/{id}', updateField('segments')),
  route('DELETE', '/api/v4/customers/segments/custom_fields/{id}', removeField('segments')),
  route('GET', '/api/v4/catalogs/{id}/custom_fields', listFields('catalog')),
  route('POST', '/api/v4/catalogs/{id}/custom_fields', createFields('catalog')),
  route('PATCH', '/api/v4/catalogs/{id}/custom_fields', updateFields('catalog')),
  route('GET', '/api/v4/catalogs/{id}/custom_fields/{id}', getField('catalog')),
  route('PATCH', '/api/v4/catalogs/{id}/custom_fields/{id}', updateField('catalog')),
  route('DELETE', '/api/v4/catalogs/{id}/custom_fields/{id}', removeField('catalog')),

  route('GET', '/api/v4/leads/unsorted', listUnsorted),
  route('GET', '/api/v4/leads/unsorted/{uid}', getUnsorted),
  route('POST', '/api/v4/leads/unsorted/forms', (ctx) => createUnsorted(ctx, 'forms')),
  route('POST', '/api/v4/leads/unsorted/sip', (ctx) => createUnsorted(ctx, 'sip')),
  route('POST', '/api/v4/leads/unsorted/{uid}/accept', acceptUnsorted),
  route('DELETE', '/api/v4/leads/unsorted/{uid}/decline', declineUnsorted),
  route('POST', '/api/v4/leads/unsorted/{uid}/link', linkUnsorted),
  route('POST', '/api/v4/leads/complex', createComplex),

  route('GET', '/api/v4/{card}/notes', listNotes),
  route('POST', '/api/v4/{card}/notes', createNotes),
  route('GET', '/api/v4/{card}/notes/{id}', getNote),
  route('GET', '/api/v4/{card}/{id}/notes', listNotes),
  route('POST', '/api/v4/{card}/{id}/notes', createNotes),
  route('GET', '/api/v4/{card}/{id}/notes/{id}', getNote),
  route('PATCH', '/api/v4/{card}/notes', updateNotes),
  route('PATCH', '/api/v4/{card}/notes/{id}', updateNotes),
  route('PATCH', '/api/v4/{card}/{id}/notes', updateNotes),
  route('PATCH', '/api/v4/{card}/{id}/notes/{id}', updateNotes),
  route('POST', '/api/v4/{card}/notes/{id}/pin', pinNote),
  route('POST', '/api/v4/{card}/notes/{id}/unpin', unpinNote),

  route('GET', '/api/v4/{entity}/links', getManyLinks),
  route('GET', '/api/v4/{entity}/{id}/links', getLinks),
  route('POST', '/api/v4/{entity}/{id}/link', createLinks),
  route('POST', '/api/v4/{entity}/{id}/unlink', removeLinks),
  route('POST', '/api/v4/{entity}/link', createLinks),
  route('POST', '/api/v4/{entity}/unlink', removeLinks),
  route('GET', '/api/v4/{card}/tags', listTags),
  route('POST', '/api/v4/{card}/tags', createTags),
  /* Before the generic one: a buyer is followed by rules of its own. */
  route('GET', '/api/v4/customers/{id}/subscriptions', getCustomerSubscriptions),
  route('GET', '/api/v4/{card}/{id}/subscriptions', getSubscriptions),

  route('GET', '/api/v4/catalogs', listCatalogs),
  route('POST', '/api/v4/catalogs', createCatalogs),
  route('PATCH', '/api/v4/catalogs', updateCatalogs),
  route('GET', '/api/v4/catalogs/{id}', getCatalog),
  route('PATCH', '/api/v4/catalogs/{id}', updateCatalogs),
  route('GET', '/api/v4/catalogs/{id}/elements', listElements),
  route('POST', '/api/v4/catalogs/{id}/elements', createElements),
  route('PATCH', '/api/v4/catalogs/{id}/elements', updateElements),
  route('GET', '/api/v4/catalogs/{id}/elements/{id}', getElement),
  route('PATCH', '/api/v4/catalogs/{id}/elements/{id}', updateElements),
  route('GET', '/api/v2/products_settings', getProducts),
  route('POST', '/api/v2/products_settings', setProducts),

  route('PATCH', '/api/v4/customers/mode', setMode),
  route('GET', '/api/v4/customers', listCustomers),
  route('POST', '/api/v4/customers', createCustomers),
  route('PATCH', '/api/v4/customers', updateCustomers),
  route('GET', '/api/v4/customers/{id}', getCustomer),
  route('PATCH', '/api/v4/customers/{id}', updateCustomers),
  route('POST', '/api/v4/customers/{id}/bonus_points', givePoints),
  route('GET', '/api/v4/customers/links', getCustomerLinks),
  route('POST', '/api/v4/customers/link', createCustomerLinks),
  route('POST', '/api/v4/customers/unlink', removeCustomerLinks),
  route('GET', '/api/v4/customers/{id}/links', getCustomerLinks),
  route('POST', '/api/v4/customers/{id}/link', createCustomerLinks),
  route('POST', '/api/v4/customers/{id}/unlink', removeCustomerLinks),
  route('GET', '/api/v4/customers/transactions', listTransactions),
  route('GET', '/api/v4/customers/transactions/{id}', getTransaction),
  route('DELETE', '/api/v4/customers/transactions/{id}', removeTransaction),
  route('GET', '/api/v4/customers/{id}/transactions', listTransactions),
  route('POST', '/api/v4/customers/{id}/transactions', createTransactions),
  route('GET', '/api/v4/customers/{id}/transactions/{id}', getTransaction),
  route('DELETE', '/api/v4/customers/{id}/transactions/{id}', removeTransaction),
  route('GET', '/api/v4/customers/statuses', listCustomerStatuses),
  route('POST', '/api/v4/customers/statuses', createCustomerStatuses),
  route('GET', '/api/v4/customers/statuses/{id}', getCustomerStatus),
  route('PATCH', '/api/v4/customers/statuses/{id}', updateCustomerStatus),
  route('DELETE', '/api/v4/customers/statuses/{id}', removeCustomerStatus),
  route('GET', '/api/v4/customers/segments', listSegments),
  route('POST', '/api/v4/customers/segments', createSegments),
  route('GET', '/api/v4/customers/segments/{id}', getSegment),
  route('PATCH', '/api/v4/customers/segments/{id}', updateSegment),
  route('DELETE', '/api/v4/customers/segments/{id}', removeSegment),

  route('GET', '/api/v4/amma/agents', listAgents),
  route('POST', '/api/v4/amma/agents', createAgents),
  route('GET', '/api/v4/amma/agents/{part}', getAgent),
  route('PATCH', '/api/v4/amma/agents/{part}', updateAgent),
  route('DELETE', '/api/v4/amma/agents/{part}', removeAgent),
  route('POST', '/api/v2/sources/text', addSource),
  route('POST', '/api/v2/sources/url', addSource),
  route('POST', '/api/v2/sources/file', addSource),
  route('POST', '/api/v2/agent/knowledges/products/import', importProducts),
  route('POST', '/ajax/leads/list', leadsList),
  route('POST', '/ajax/contacts/list/contacts', pageList),
  route('POST', '/ajax/contacts/list/companies', pageList),

  route('GET', '/api/v4/tasks', listTasks),
  route('POST', '/api/v4/tasks', createTasks),
  route('PATCH', '/api/v4/tasks', updateTasks),
  route('GET', '/api/v4/tasks/{id}', getTask),
  route('PATCH', '/api/v4/tasks/{id}', updateTasks),
  route('POST', '/api/v4/calls', createCalls),
  route('GET', '/api/v4/events', listEvents),
  // The word comes before the id of an event, which it would be taken for.
  route('GET', '/api/v4/events/types', listEventTypes),
  route('GET', '/api/v4/events/{uid}', getEvent),
  route('POST', '/api/v2/events', notifyCall),

  route('GET', '/api/v4/{entity}', listCards),
  route('POST', '/api/v4/{entity}', createCards),
  route('PATCH', '/api/v4/{entity}', updateCards),
  route('GET', '/api/v4/{entity}/{id}', getCard),
  route('PATCH', '/api/v4/{entity}/{id}', updateCards),

  route('GET', '/oauth2/account/subdomain', getSubdomain),

  route('GET', '/api/v4/sources', listSources),
  route('POST', '/api/v4/sources', createSources),
  route('PATCH', '/api/v4/sources', updateSources),
  route('DELETE', '/api/v4/sources', removeSources),
  route('GET', '/api/v4/sources/{id}', getSource),
  route('PATCH', '/api/v4/sources/{id}', updateSource),
  route('DELETE', '/api/v4/sources/{id}', removeSource),
  route('GET', '/api/v4/website_buttons', listButtons),
  route('POST', '/api/v4/website_buttons', createButton),
  route('GET', '/api/v4/website_buttons/{id}', getButton),
  route('PATCH', '/api/v4/website_buttons/{id}', updateButton),
  route('POST', '/api/v4/website_buttons/{id}/online_chat', addOnlineChat),
  route('GET', '/api/v4/bots', listBots),
  route('GET', '/api/v4/bots/{id}', getBot),
  route('POST', '/api/v4/bots/run', runBots),
  route('POST', '/api/v4/bots/{id}/run', runBot),
  route('POST', '/api/v4/bots/{id}/stop', stopBot),
  route('POST', '/api/v2/salesbot/run', runBotsOld),
  route('POST', '/api/v4/salesbot/{id}/continue/{id}', continueBot),
  route('POST', '/api/v4/marketingbot/{id}/continue/{id}', continueBot),
  route('GET', '/api/v4/chats/templates', listTemplates),
  route('POST', '/api/v4/chats/templates', createTemplates),
  route('PATCH', '/api/v4/chats/templates', updateTemplates),
  route('DELETE', '/api/v4/chats/templates', removeTemplates),
  route('GET', '/api/v4/chats/templates/{id}', getTemplate),
  route('PATCH', '/api/v4/chats/templates/{id}', updateTemplate),
  route('DELETE', '/api/v4/chats/templates/{id}', removeTemplate),
  route('POST', '/api/v4/chats/templates/{id}/review', submitTemplate),
  route('POST', '/api/v4/chats/templates/{id}/review/{id}', decideReview),
  route('GET', '/api/v4/talks', listTalks),
  route('GET', '/api/v4/talks/{id}', getTalk),
  route('POST', '/api/v4/talks/{id}/close', closeTalk),
  route('GET', '/api/v4/talks/{id}/messages', listMessages),
  route('POST', '/api/v4/talks/{id}/send_message', sendMessage),
  route('GET', '/api/v4/contacts/chats', listContactChats),
  route('POST', '/api/v4/contacts/chats', linkContactChats),
  route('POST', '/api/v4/short_links', createShortLinks),
  route('GET', '/api/v4/webhooks', listWebhooks),
  route('POST', '/api/v4/webhooks', subscribe),
  route('DELETE', '/api/v4/webhooks', unsubscribe),

  // The chats of amo: signed, without a key.
  route('POST', '/v2/origin/custom/{part}/connect', connectChannel),
  route('DELETE', '/v2/origin/custom/{part}/disconnect', disconnectChannel),
  route('POST', '/v2/origin/custom/{part}/chats', createChat),
  route('POST', '/v2/origin/custom/{part}', postMessage),
  route('POST', '/v2/origin/custom/{part}/typing', typing),
  route('POST', '/v2/origin/custom/{part}/react', react),
  route('POST', '/v2/origin/custom/{part}/{part}/delivery_status', deliveryStatus),
  route('GET', '/v2/origin/custom/{part}/chats/{part}/history', history),

  route('GET', '/api/v4/{card}/{id}/files', getCardFiles),
  route('PUT', '/api/v4/{card}/{id}/files', attachFiles),
  route('DELETE', '/api/v4/{card}/{id}/files', detachFiles),
  route('GET', '/api/v4/files/links', getManyFileLinks),
  route('GET', '/api/v4/files/{part}/links', getFileLinks),

  // Drive. What stands for one file comes after the addresses with a word of their own.
  route('POST', '/v1.0/sessions', openSession),
  route('POST', '/ajax/v4/files/issue_token', issueToken),
  route('POST', '/upload/{part}', uploadPart),
  route('GET', '/v1.0/files', listDriveFiles),
  route('DELETE', '/v1.0/files', deleteFiles),
  route('GET', '/v1.0/files/count', countFiles),
  route('GET', '/v1.0/files/stats', statsFiles),
  route('POST', '/v1.0/files/restore', restoreFiles),
  route('GET', '/v1.0/files/{part}', getDriveFile),
  route('PATCH', '/v1.0/files/{part}', editDriveFile),
  route('GET', '/v1.0/files/{part}/versions', listVersions),
  route('GET', '/download/{part}/{part}/{part}', download),
  route('GET', '/download/{part}/{part}/{part}/{part}', download),
  route('GET', '/download/{part}/{part}/{part}/{part}/{part}', download),
  route('GET', '/storage/{part}', storage),

  route('POST', '/ajax/todo/multiple/delete', deleteTasks),
  route('POST', '/ajax/{entity}/multiple/delete', deleteCards),
  route('POST', '/ajax/restore/{entity}', restoreCards),
  route('POST', '/private/notes/edit2.php', editOne),
  route('POST', '/ajax/v1/catalog_elements/set', deleteElements),
  route('POST', '/ajax/v1/catalogs/set', deleteCatalog),
  route('POST', '/ajax/v1/customers/set', deleteCustomers),
  route('DELETE', '/ajax/v3/tags', deleteTags),
  route('GET', '/ajax/v1/elements/list', searchAll),
  route('POST', '/ajax/leads/sum/{id}', sumStages),
  route('GET', '/ajax/v4/help/limits', getLimits),
  route('GET', '/ajax/get_managers_with_group', getManagers),
  route('GET', '/private/api/v2/json/accounts/current', getCurrent),
  route('PATCH', '/ajax/v4/sources/{id}', renameSource),
  route('POST', '/ajax/groups/add', addDepartment),
  route('POST', '/ajax/groups/set/{id}', renameDepartment),
  route('POST', '/ajax/groups/del/{id}', removeDepartment),
  route('POST', '/ajax/tasks/types', setTaskTypes),
  route('PATCH', '/ajax/leads/pipelines/{id}', archivePipeline),
  route('GET', '/ajax/v2/pipeline/{id}/settings/tile', getCardLook),
  route('POST', '/ajax/v2/pipeline/{id}/settings/tile', setCardLook),
  route('GET', '/ajax/v4/doubles/contacts', contactDoubles),
  route('GET', '/ajax/v4/leads/doubles/{id}', leadDoubles),
  route('POST', '/ajax/merge/{entity}/info', mergeInfo),
  route('POST', '/ajax/merge/{entity}/save', mergeSave),
  route('POST', '/ajax/v2/double/unmerge', unmerge),
  route('POST', '/ajax/v1/links/set', setLinks),
  route('GET', '/ajax/v3/{entity}/{id}/events_timeline', timeline),
  route('POST', '/ajax/v1/multiactions/set', setJob),
  route('GET', '/ajax/v1/multiactions/status', jobState),
  route('POST', '/ajax/unsorted/accept', acceptMany),
  route('POST', '/ajax/unsorted/decline', declineMany),
  route('POST', '/ajax/todo/multiple/close', closeTasks),
  route('POST', '/ajax/todo/calendar/day', calendarDay),
  route('GET', '/api/v2/leads', oldList),
  route('GET', '/api/v2/contacts', oldList),
  route('GET', '/api/v2/companies', oldList),
  route('GET', '/api/v2/tasks', oldList),
  route('GET', '/api/v2/notes', oldList),
  route('POST', '/ajax/v1/chats/session', chatSession),
  route('GET', '/v1/chats/{part}/{part}/messages', chatHistory),
  route('POST', '/ajax/v2/multiple/leads/chat_send', chatSend),
  route('GET', '/api/v2/{id}/threads/{id}/messages', mailThread),
  route('GET', '/v3/users/{part}/avatar', avatar),
  route('GET', '/ajax/v1/linked_types/list', listTabs),
  route('POST', '/ajax/v1/linked_types/set', setTabs),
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
  const [method = '', path, more] = on.split(' ')
  if (more === undefined && isSignIn(method, path ?? '')) return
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
