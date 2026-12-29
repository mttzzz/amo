import { describe, expect, test } from 'bun:test'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { collect, type Page, renderTypes } from '../scripts/reference.ts'
import { METHODS, RUSSIAN_METHODS } from '../src/reference/index.ts'

const SRC = join(import.meta.dirname, '../src')

/** Documented methods the library does not call: the list of what is missing. */
const UNSUPPORTED: string[] = [
  'POST /api/v2/agent/knowledges/products/import',
  'POST /api/v2/events',
  'POST /api/v2/sources/file',
  'POST /api/v2/sources/text',
  'POST /api/v2/sources/url',
  'GET /api/v4/bots',
  'POST /api/v4/bots/run',
  'GET /api/v4/bots/{id}',
  'POST /api/v4/bots/{id}/run',
  'POST /api/v4/bots/{id}/stop',
  'POST /api/v4/calls',
  'GET /api/v4/catalogs',
  'PATCH /api/v4/catalogs',
  'POST /api/v4/catalogs',
  'GET /api/v4/catalogs/{id}',
  'PATCH /api/v4/catalogs/{id}',
  'PATCH /api/v4/catalogs/{id}/custom_fields',
  'GET /api/v4/catalogs/{list_id}/custom_fields',
  'POST /api/v4/catalogs/{list_id}/custom_fields',
  'PATCH /api/v4/catalogs/{list_id}/custom_fields/{cf_id}',
  'GET /api/v4/catalogs/{list_id}/custom_fields/{custom_field_id}',
  'GET /api/v4/catalogs/{list_id}/elements',
  'PATCH /api/v4/catalogs/{list_id}/elements',
  'POST /api/v4/catalogs/{list_id}/elements',
  'GET /api/v4/catalogs/{list_id}/elements/{element_id}',
  'PATCH /api/v4/catalogs/{list_id}/elements/{element_id}',
  'DELETE /api/v4/chats/templates',
  'GET /api/v4/chats/templates',
  'PATCH /api/v4/chats/templates',
  'POST /api/v4/chats/templates',
  'DELETE /api/v4/chats/templates/{id}',
  'GET /api/v4/chats/templates/{id}',
  'POST /api/v4/chats/templates/{id}/review',
  'POST /api/v4/chats/templates/{id}/review/{review_id}',
  'PATCH /api/v4/companies',
  'PATCH /api/v4/contacts',
  'GET /api/v4/contacts/chats',
  'POST /api/v4/contacts/chats',
  'GET /api/v4/events',
  'GET /api/v4/events/types',
  'GET /api/v4/events/{id}',
  'GET /api/v4/files/{file_uuid}/links',
  'PATCH /api/v4/leads',
  'GET /api/v4/leads/loss_reasons',
  'GET /api/v4/leads/loss_reasons/{id}',
  'POST /api/v4/leads/pipelines',
  'DELETE /api/v4/leads/pipelines/{id}',
  'GET /api/v4/leads/pipelines/{id}',
  'PATCH /api/v4/leads/pipelines/{id}',
  'GET /api/v4/leads/pipelines/{pipeline_id}/statuses',
  'POST /api/v4/leads/pipelines/{pipeline_id}/statuses',
  'DELETE /api/v4/leads/pipelines/{pipeline_id}/statuses/{id}',
  'GET /api/v4/leads/pipelines/{pipeline_id}/statuses/{id}',
  'PATCH /api/v4/leads/pipelines/{pipeline_id}/statuses/{id}',
  'GET /api/v4/leads/unsorted/summary',
  'POST /api/v4/leads/unsorted/{uid}/link',
  'GET /api/v4/leads/{id}/subscriptions',
  'GET /api/v4/roles',
  'POST /api/v4/roles',
  'DELETE /api/v4/roles/{id}',
  'GET /api/v4/roles/{id}',
  'PATCH /api/v4/roles/{id}',
  'DELETE /api/v4/sources',
  'GET /api/v4/sources',
  'PATCH /api/v4/sources',
  'POST /api/v4/sources',
  'DELETE /api/v4/sources/{id}',
  'GET /api/v4/sources/{id}',
  'PATCH /api/v4/sources/{id}',
  'GET /api/v4/talks',
  'GET /api/v4/talks/{id}',
  'POST /api/v4/talks/{id}/close',
  'GET /api/v4/talks/{talk_id}/messages',
  'POST /api/v4/talks/{talk_id}/send_message',
  'PATCH /api/v4/tasks',
  'GET /api/v4/tasks/{id}',
  'PATCH /api/v4/tasks/{id}',
  'POST /api/v4/users',
  'POST /api/v4/users/activate',
  'POST /api/v4/users/deactivate',
  'DELETE /api/v4/webhooks',
  'GET /api/v4/webhooks',
  'POST /api/v4/webhooks',
  'GET /api/v4/website_buttons',
  'POST /api/v4/website_buttons',
  'GET /api/v4/website_buttons/{source_id}',
  'PATCH /api/v4/website_buttons/{source_id}',
  'POST /api/v4/website_buttons/{source_id}/online_chat',
  'GET /api/v4/widgets',
  'DELETE /api/v4/widgets/{widget_code}',
  'GET /api/v4/widgets/{widget_code}',
  'POST /api/v4/widgets/{widget_code}',
  'POST /api/v4/{bot}/{bot_id}/continue/{continue_id}',
  'PATCH /api/v4/{entity_type}',
  'PATCH /api/v4/{entity_type}/custom_fields',
  'POST /api/v4/{entity_type}/custom_fields',
  'GET /api/v4/{entity_type}/custom_fields/groups',
  'POST /api/v4/{entity_type}/custom_fields/groups',
  'DELETE /api/v4/{entity_type}/custom_fields/groups/{id}',
  'GET /api/v4/{entity_type}/custom_fields/groups/{id}',
  'PATCH /api/v4/{entity_type}/custom_fields/groups/{id}',
  'GET /api/v4/{entity_type}/custom_fields/{id}',
  'PATCH /api/v4/{entity_type}/custom_fields/{id}',
  'GET /api/v4/{entity_type}/notes',
  'PATCH /api/v4/{entity_type}/notes',
  'GET /api/v4/{entity_type}/notes/{id}',
  'PATCH /api/v4/{entity_type}/notes/{id}',
  'POST /api/v4/{entity_type}/notes/{id}/pin',
  'POST /api/v4/{entity_type}/notes/{id}/unpin',
  'GET /api/v4/{entity_type}/tags',
  'POST /api/v4/{entity_type}/tags',
  'PATCH /api/v4/{entity_type}/{id}',
  'DELETE /api/v4/{entity}/custom_fields/{id}',
  'DELETE /api/v4/{entity}/{entity_id}/files',
  'GET /api/v4/{entity}/{entity_id}/files',
  'PUT /api/v4/{entity}/{entity_id}/files',
  'GET /api/v4/{entity}/{entity_id}/links',
  'POST /api/v4/{entity}/{entity_id}/unlink',
  'POST /oauth2/access_token',
  'POST /upload/{session_token}',
  'DELETE /v1.0/files',
  'GET /v1.0/files',
  'POST /v1.0/files/restore',
  'GET /v1.0/files/{file_uuid}',
  'PATCH /v1.0/files/{file_uuid}',
  'GET /v1.0/files/{file_uuid}/versions',
  'POST /v1.0/sessions',
  'POST /{channel_id}/connect',
  'DELETE /{channel_id}/disconnect',
  'POST /{scope_id}',
  'POST /{scope_id}/chats',
  'GET /{scope_id}/chats/{conversation_id}/history',
  'POST /{scope_id}/react',
  'POST /{scope_id}/typing',
  'POST /{scope_id}/{msgid}/delivery_status',
  'GET /api/v2/products_settings',
  'POST /api/v2/products_settings',
  'GET /api/v4/amma/agents',
  'POST /api/v4/amma/agents',
  'DELETE /api/v4/amma/agents/{id}',
  'GET /api/v4/amma/agents/{id}',
  'PATCH /api/v4/amma/agents/{id}',
  'DELETE /api/v4/catalogs/{catalog_id}/custom_fields/{id}',
  'PATCH /api/v4/chats/templates/{id}',
  'GET /api/v4/customers',
  'PATCH /api/v4/customers',
  'POST /api/v4/customers',
  'PATCH /api/v4/customers/mode',
  'GET /api/v4/customers/segments',
  'POST /api/v4/customers/segments',
  'GET /api/v4/customers/segments/custom_fields',
  'PATCH /api/v4/customers/segments/custom_fields',
  'POST /api/v4/customers/segments/custom_fields',
  'DELETE /api/v4/customers/segments/custom_fields/{id}',
  'GET /api/v4/customers/segments/custom_fields/{id}',
  'PATCH /api/v4/customers/segments/custom_fields/{id}',
  'DELETE /api/v4/customers/segments/{id}',
  'GET /api/v4/customers/segments/{id}',
  'PATCH /api/v4/customers/segments/{id}',
  'GET /api/v4/customers/statuses',
  'POST /api/v4/customers/statuses',
  'DELETE /api/v4/customers/statuses/{id}',
  'GET /api/v4/customers/statuses/{id}',
  'PATCH /api/v4/customers/statuses/{id}',
  'GET /api/v4/customers/transactions',
  'DELETE /api/v4/customers/transactions/{id}',
  'GET /api/v4/customers/transactions/{id}',
  'GET /api/v4/customers/{customer_id}/transactions',
  'POST /api/v4/customers/{customer_id}/transactions',
  'DELETE /api/v4/customers/{customer_id}/transactions/{id}',
  'GET /api/v4/customers/{customer_id}/transactions/{id}',
  'GET /api/v4/customers/{id}',
  'PATCH /api/v4/customers/{id}',
  'POST /api/v4/customers/{id}/bonus_points',
  'GET /api/v4/customers/{id}/subscriptions',
  'POST /api/v4/short_links',
  'POST /api/v4/{entity_type}/link',
  'GET /api/v4/{entity_type}/links',
  'POST /api/v4/{entity_type}/unlink',
  'PATCH /api/v4/{entity_type}/{entity_id}/notes',
  'POST /api/v4/{entity_type}/{entity_id}/notes',
  'GET /api/v4/{entity_type}/{entity_id}/notes/{id}',
  'PATCH /api/v4/{entity_type}/{entity_id}/notes/{id}',
  'GET /oauth2/account/current/subdomain',
  'GET /oauth2/account/subdomain',
  'POST /oauth2/exchange_api_key',
]

test('names every documented method the library does not call', async () => {
  const files = await readdir(SRC, { recursive: true })
  const sources = await Promise.all(
    files
      .filter((file) => file.endsWith('.ts') && !/^(?:reference|test)\//.test(file))
      .map((file) => readFile(join(SRC, file), 'utf8')),
  )
  const code = sources.join('\n')
  const unsupported = Object.keys({ ...METHODS, ...RUSSIAN_METHODS }).filter(
    (key) => !["'", '"', '`'].some((quote) => code.includes(`${quote}${key}${quote}`)),
  )
  expect(unsupported).toEqual(UNSUPPORTED)
})

function page(slug: string, description: string, properties: object, answer: object = {}): Page {
  const definition = {
    openapi: '3.1.0',
    servers: [{ url: 'https://{subdomain}.kommo.com' }],
    paths: {
      '/api/v4/things': {
        post: {
          description,
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    RAW_BODY: { type: 'array', items: { required: ['name'], properties, type: 'object' } },
                  },
                },
              },
            },
          },
          responses: { '200': { content: { 'application/json': { schema: answer } } } },
        },
      },
    },
  }
  const example = '```json\n{ "id": 1 }\n```'
  return { slug, text: `${example}\n\n\`\`\`json\n${JSON.stringify(definition, null, 2)}\n\`\`\`\n` }
}

const properties = { name: { type: 'string' }, price: { type: 'integer' } }

function written(...pages: Page[]): string {
  return renderTypes(collect(pages).operations).replace(/\s+/g, ' ')
}

describe('generator', () => {
  test('a RAW_BODY body is the bare value, with its required list', () => {
    expect(written(page('add', '', properties))).toContain('body: { name: string price?: number }[]')
  })

  test('a property Kommo saw as null is unknown, every other one of an answer may be absent or null', () => {
    const answer = { type: 'object', required: ['id'], properties: { id: { type: 'integer' }, closed_at: {} } }
    expect(written(page('add', '', properties, answer))).toContain('answer: { id?: number | null closed_at?: unknown }')
  })

  test('of two pages with one method the first wins, and both are named', () => {
    const { operations, duplicates } = collect([page('first', '', properties), page('second', '', properties)])
    expect(operations.map((operation) => operation.slug)).toEqual(['first'])
    expect(duplicates).toEqual(['POST /api/v4/things: kept page first, dropped page second'])
  })

  test('the digest ignores rewritten prose, not a new field, even one called description', () => {
    const digest = (description: string, fields: object) =>
      collect([page('add', description, fields)]).operations[0]?.digest
    const before = digest('Adds things', properties)
    const prose = { ...properties, name: { type: 'string', description: 'Its name' } }
    expect(digest('Adds several things', prose)).toBe(before)
    expect(digest('Adds things', { ...properties, description: { type: 'string' } })).not.toBe(before)
  })
})
