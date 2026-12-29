import { describe, expect, test } from 'bun:test'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { collect, type Page, renderTypes } from '../scripts/reference.ts'
import { METHODS, RUSSIAN_METHODS } from '../src/reference/index.ts'

const SRC = join(import.meta.dirname, '../src')

/** Documented methods the library does not call: the list of what is missing. */
const UNSUPPORTED: string[] = [
  'GET /api/v4/leads/unsorted/summary',
  'POST /api/v4/leads/unsorted/{uid}/link',
  'GET /api/v4/leads/{id}/subscriptions',
  'PATCH /api/v4/{entity_type}',
  'PATCH /api/v4/{entity_type}/{id}',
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
