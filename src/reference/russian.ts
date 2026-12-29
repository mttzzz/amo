// Kept by hand: methods the Russian reference has and Kommo's lacks. No types: its pages are prose.
import type { Method } from './methods.ts'

interface RussianMethod extends Pick<Method, 'host'> {
  page: string
}

const DOCS = 'https://www.amocrm.ru/developers/content'
const AGENTS = `${DOCS}/amma/amma-agents-api`
const CUSTOM_FIELDS = `${DOCS}/crm_platform/custom-fields`
const CUSTOMERS = `${DOCS}/crm_platform/customers-api`
const CUSTOMER_STATUSES = `${DOCS}/crm_platform/customers-statuses-api`
const LINKS = `${DOCS}/crm_platform/entity-links-api`
const NOTES = `${DOCS}/crm_platform/events-and-notes`
const PRODUCTS = `${DOCS}/catalogs/products`

export const RUSSIAN_METHODS = {
  'GET /api/v2/products_settings': { page: PRODUCTS },
  'POST /api/v2/products_settings': { page: PRODUCTS },
  'GET /api/v4/amma/agents': { page: AGENTS },
  'POST /api/v4/amma/agents': { page: AGENTS },
  'DELETE /api/v4/amma/agents/{id}': { page: AGENTS },
  'GET /api/v4/amma/agents/{id}': { page: AGENTS },
  'PATCH /api/v4/amma/agents/{id}': { page: AGENTS },
  'DELETE /api/v4/catalogs/{catalog_id}/custom_fields/{id}': { page: CUSTOM_FIELDS },
  'PATCH /api/v4/chats/templates/{id}': { page: `${DOCS}/crm_platform/chat-templates-api` },
  'GET /api/v4/customers': { page: CUSTOMERS },
  'PATCH /api/v4/customers': { page: CUSTOMERS },
  'POST /api/v4/customers': { page: CUSTOMERS },
  'PATCH /api/v4/customers/mode': { page: CUSTOMERS },
  'GET /api/v4/customers/segments': { page: CUSTOMER_STATUSES },
  'POST /api/v4/customers/segments': { page: CUSTOMER_STATUSES },
  'GET /api/v4/customers/segments/custom_fields': { page: CUSTOM_FIELDS },
  'PATCH /api/v4/customers/segments/custom_fields': { page: CUSTOM_FIELDS },
  'POST /api/v4/customers/segments/custom_fields': { page: CUSTOM_FIELDS },
  'DELETE /api/v4/customers/segments/custom_fields/{id}': { page: CUSTOM_FIELDS },
  'GET /api/v4/customers/segments/custom_fields/{id}': { page: CUSTOM_FIELDS },
  'PATCH /api/v4/customers/segments/custom_fields/{id}': { page: CUSTOM_FIELDS },
  'DELETE /api/v4/customers/segments/{id}': { page: CUSTOMER_STATUSES },
  'GET /api/v4/customers/segments/{id}': { page: CUSTOMER_STATUSES },
  'PATCH /api/v4/customers/segments/{id}': { page: CUSTOMER_STATUSES },
  'GET /api/v4/customers/statuses': { page: CUSTOMER_STATUSES },
  'POST /api/v4/customers/statuses': { page: CUSTOMER_STATUSES },
  'DELETE /api/v4/customers/statuses/{id}': { page: CUSTOMER_STATUSES },
  'GET /api/v4/customers/statuses/{id}': { page: CUSTOMER_STATUSES },
  'PATCH /api/v4/customers/statuses/{id}': { page: CUSTOMER_STATUSES },
  'GET /api/v4/customers/transactions': { page: CUSTOMERS },
  'DELETE /api/v4/customers/transactions/{id}': { page: CUSTOMERS },
  'GET /api/v4/customers/transactions/{id}': { page: CUSTOMERS },
  'GET /api/v4/customers/{customer_id}/transactions': { page: CUSTOMERS },
  'POST /api/v4/customers/{customer_id}/transactions': { page: CUSTOMERS },
  'DELETE /api/v4/customers/{customer_id}/transactions/{id}': { page: CUSTOMERS },
  'GET /api/v4/customers/{customer_id}/transactions/{id}': { page: CUSTOMERS },
  'GET /api/v4/customers/{id}': { page: CUSTOMERS },
  'PATCH /api/v4/customers/{id}': { page: CUSTOMERS },
  'POST /api/v4/customers/{id}/bonus_points': { page: CUSTOMERS },
  'GET /api/v4/customers/{id}/subscriptions': { page: `${DOCS}/crm_platform/subscriptions-api` },
  'POST /api/v4/short_links': { page: `${DOCS}/crm_platform/short_links` },
  'POST /api/v4/{entity_type}/link': { page: LINKS },
  'GET /api/v4/{entity_type}/links': { page: LINKS },
  'POST /api/v4/{entity_type}/unlink': { page: LINKS },
  'PATCH /api/v4/{entity_type}/{entity_id}/notes': { page: NOTES },
  'POST /api/v4/{entity_type}/{entity_id}/notes': { page: NOTES },
  'GET /api/v4/{entity_type}/{entity_id}/notes/{id}': { page: NOTES },
  'PATCH /api/v4/{entity_type}/{entity_id}/notes/{id}': { page: NOTES },
  'GET /oauth2/account/current/subdomain': { page: `${DOCS}/oauth/account-subdomain-info` },
  'GET /oauth2/account/subdomain': { page: `${DOCS}/oauth/account-subdomain-info` },
  'POST /oauth2/exchange_api_key': { page: `${DOCS}/oauth/exchange-api-key` },
} as const satisfies Record<string, RussianMethod>
