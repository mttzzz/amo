import { afterEach, describe, expect, spyOn, test } from 'bun:test'

import { type AmoServer, keyMark, startAmo, type StartOptions, TRAPS, type TrapName } from '../src/test/index.ts'
import { transportCases } from './node/server.ts'

/* THE SERVER THAT PLAYS AMO: what portals, widgets and our client lean on, asked with plain fetch. */

const servers: AmoServer[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

const NOW = 1_790_000_000
let clock = NOW

async function start(seed: StartOptions = {}) {
  clock = NOW
  const server = await startAmo({
    now: () => clock,
    leads: [
      { id: 1001, name: 'First', _embedded: { contacts: [{ id: 5 }] } },
      { id: 1002, name: 'Second' },
    ],
    contacts: [
      {
        id: 5,
        name: 'Known Person',
        custom_fields_values: [{ field_code: 'PHONE', values: [{ value: '+375290000001' }] }],
      },
    ],
    ...seed,
  })
  servers.push(server)
  return server
}

/** What the cases read of an answer; which of it is there depends on the address. */
interface Item {
  id: number
  uid: string
  name: string | null
  request_id: string
  params: { text: string }
  values: { value: unknown }[]
  _embedded: Record<string, Item[]>
}

interface Body extends Item {
  detail: string
  errors: unknown
  status_id: number
  updated_at: number
  is_unsorted: boolean
  custom_fields_values: Item[] | null
  'validation-errors': { request_id: string; errors: { code: string; path: string; detail: string }[] }[]
  _links: { self: { href: string }; next?: { href: string } }
}

async function ask(server: AmoServer, method: string, path: string, body?: unknown) {
  const answer = await server.fetch(`https://example.amocrm.ru${path}`, {
    method,
    headers: { authorization: 'Bearer key' },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  })
  const text = await answer.text()
  const type = answer.headers.get('content-type') ?? ''
  const read: Body = JSON.parse(type.includes('json') ? text : 'null')
  return { status: answer.status, type, headers: answer.headers, text, body: read }
}

const get = (server: AmoServer, path: string) => ask(server, 'GET', path)
const idsOf = (answer: { body: Body }): unknown[] | undefined => answer.body._embedded.leads?.map((one) => one.id)

describe('the wire', () => {
  for (const [name, run] of Object.entries(transportCases)) test(name, run)

  test('two servers side by side know nothing of each other', async () => {
    const [one, two] = await Promise.all([start(), start({ leads: [{ id: 7, name: 'Other' }] })])
    one.trap('blocked')
    const [first, second] = await Promise.all([get(one, '/api/v4/leads'), get(two, '/api/v4/leads')])
    expect([first.status, second.status]).toEqual([403, 200])
    expect(idsOf(second)).toEqual([7])
    expect(one.origin).not.toBe(two.origin)
    expect(second.body._links.self.href).toStartWith('https://example.amocrm.ru/api/v4/leads?')
  })

  test('only the listed keys are accepted when keys are set', async () => {
    const server = await start()
    server.keys = ['another']
    expect((await get(server, '/api/v4/leads')).status).toBe(401)
    server.keys = ['key']
    expect((await get(server, '/api/v4/leads')).status).toBe(200)
  })

  test('above perSecond the answer is 429', async () => {
    const server = await start({ perSecond: 2 })
    const statuses = []
    for (let turn = 0; turn < 3; turn++) statuses.push((await get(server, '/api/v4/account')).status)
    expect(statuses).toEqual([200, 200, 429])
  })
})

describe('traps', () => {
  const leads = '/api/v4/leads'

  test('a misspelt trap or address is loud', async () => {
    const server = await start()
    expect(() => server.trap('empty200' as TrapName)).toThrow('empty200')
    expect(() => server.trap('empty_200', { on: 'GET /api/v4/leds' })).toThrow('/api/v4/leds')
    expect(Object.keys(TRAPS)).toContain('empty_200')
  })

  test('a trap spoils only its address, as many times as told, and can be taken away', async () => {
    const server = await start()
    server.trap('empty_200', { on: 'GET /api/v4/{entity_type}/{id}', times: 1 })
    expect((await get(server, leads)).text).not.toBe('')
    expect((await get(server, `${leads}/1001`)).text).toBe('')
    expect((await get(server, `${leads}/1001`)).body.id).toBe(1001)
    const remove = server.trap('html', { on: 'GET /api/v4/leads' })
    expect((await get(server, leads)).type).toStartWith('text/html')
    remove()
    expect((await get(server, leads)).type).toBe('application/hal+json')
  })

  test('null_200 does the work and answers with the word null', async () => {
    const server = await start()
    server.trap('null_200', { times: 1 })
    const answer = await ask(server, 'POST', leads, [{ name: 'New' }])
    expect([answer.status, answer.type, answer.text]).toEqual([200, 'application/json', 'null'])
    expect(server.world.leads.size).toBe(3)
  })

  test.each([
    ['html', 200],
    ['no_words', 400],
    ['unavailable', 502],
    ['limited', 429],
    ['blocked', 403],
    ['false_402', 402],
    ['not_paid', 402],
    ['try_again', 400],
    ['invalid_scope', 403],
  ] as const)('%s answers %d and does nothing', async (name, status) => {
    const server = await start()
    server.trap(name)
    const answer = await ask(server, 'POST', leads, [{ name: 'New' }])
    expect(answer.status).toBe(status)
    expect(server.world.leads.size).toBe(2)
    expect(answer.headers.get('retry-after')).toBeNull()
  })

  test('over_plan refuses writes in its own words and lets reads pass', async () => {
    const server = await start()
    server.trap('over_plan')
    expect((await get(server, leads)).status).toBe(200)
    expect((await ask(server, 'PATCH', `${leads}/1001`, { price: 1 })).body.detail).toBe('Not enough rights')
    expect((await ask(server, 'POST', leads, [{}])).body.detail).toBe('Payment Required')
    expect((await ask(server, 'POST', '/api/v4/contacts', [{}])).body.detail).toStartWith('Код ошибки 205.')
  })

  test('lists that are not to be believed', async () => {
    const server = await start()
    const page = `${leads}?limit=1`

    server.trap('no_list', { times: 1 })
    expect((await get(server, page)).body._embedded).toEqual({})

    server.trap('short_page', { times: 1 })
    const short = await get(server, `${leads}?limit=2&page=1`)
    expect(short.body._embedded.leads).toHaveLength(2)
    const cut = await get(server, page)
    expect([cut.body._embedded.leads, cut.body._links.next]).toEqual([[], undefined])

    server.trap('foreign_next', { times: 1 })
    expect((await get(server, page)).body._links.next?.href).toStartWith('https://foreign.invalid/api/v4/leads?')

    server.trap('same_page', { times: 1 })
    expect(idsOf(await get(server, `${page}&page=2`))).toEqual([1001])

    server.trap('filters_ignored', { times: 1 })
    expect(idsOf(await get(server, `${leads}?filter[id]=1002`))).toEqual([1001, 1002])

    server.trap('bad_element', { times: 1 })
    expect(idsOf(await get(server, leads))).toEqual([1001, '1002'])
    server.trap('bad_element', { times: 1, id: 'missing' })
    expect(idsOf(await get(server, leads))).toEqual([1001, undefined])
  })

  test('accepted_202 does the write after the next request, or never', async () => {
    const server = await start()
    server.trap('accepted_202', { times: 1, done: 'later' })
    const answer = await ask(server, 'PATCH', `${leads}/1001`, { name: 'Later' })
    expect([answer.status, answer.text]).toEqual([202, ''])
    expect((await get(server, `${leads}/1001`)).body.name).toBe('First')
    expect((await get(server, `${leads}/1001`)).body.name).toBe('Later')

    server.trap('accepted_202', { times: 1 })
    await ask(server, 'PATCH', `${leads}/1001`, { name: 'Never' })
    await get(server, leads)
    expect(server.world.leads.get(1001)?.name).toBe('Later')
  })

  test('renamed: the old address is gone, the common host tells the new one, and it works', async () => {
    const server = await start()
    server.trap('renamed')
    const gone = await get(server, leads)
    expect([gone.status, gone.text, gone.headers.get('x-error')]).toEqual([401, '', 'Account not found'])
    expect(gone.type).toStartWith('text/html')
    const headers = { authorization: 'Bearer key' }
    const told = await server.fetch('https://www.amocrm.ru/oauth2/account/subdomain', { headers })
    expect(await told.json()).toMatchObject({ subdomain: 'renamed', top_level_domain: 'ru' })
    const there = await server.fetch(`https://renamed.amocrm.ru${leads}`, { headers })
    expect(there.status).toBe(200)
  })
})

describe('incoming requests', () => {
  const unsorted = '/api/v4/leads/unsorted'
  const form = (source: string) => [
    {
      source_uid: source,
      source_name: 'Site',
      metadata: { form_id: 'f', form_name: 'Form' },
      _embedded: { contacts: [{ name: 'New Person' }] },
    },
  ]
  async function arrive(server: AmoServer, source = 'site-1') {
    const answer = await ask(server, 'POST', `${unsorted}/forms`, form(source))
    const made = answer.body._embedded.unsorted![0]!
    return { uid: made.uid, lead: made._embedded.leads![0]!.id, contact: made._embedded.contacts![0]!.id }
  }

  test('a note and a write to the contact leave the request, any PATCH of the deal accepts it', async () => {
    const server = await start()
    const { uid, lead, contact } = await arrive(server)
    const deal = () => get(server, `/api/v4/leads/${lead}`).then((answer) => answer.body)
    expect(await deal()).toMatchObject({ status_id: 101, responsible_user_id: 0, group_id: -1 })
    expect((await get(server, `/api/v4/contacts/${contact}`)).body.is_unsorted).toBe(true)

    await ask(server, 'POST', `/api/v4/leads/${lead}/notes`, [{ note_type: 'common', params: { text: 'hi' } }])
    const patched = await ask(server, 'PATCH', `/api/v4/contacts/${contact}`, { name: 'Renamed' })
    expect(patched.body).toMatchObject({ name: 'Renamed', is_unsorted: false, is_deleted: false })
    expect((await deal()).status_id).toBe(101)
    expect((await get(server, `${unsorted}/${uid}`)).status).toBe(200)

    await ask(server, 'PATCH', `/api/v4/leads/${lead}`, { name: 'Only a name' })
    expect(await deal()).toMatchObject({ status_id: 102, responsible_user_id: 1, group_id: 0 })
    expect((await get(server, `${unsorted}/${uid}`)).status).toBe(204)
    expect((await ask(server, 'PATCH', `/api/v4/leads/${lead}`, { status_id: 101 })).status).toBe(400)
  })

  test('a list of deals leaves the incoming ones out unless they are named by id or by stage', async () => {
    const server = await start()
    const { lead, contact } = await arrive(server)
    const listed = async (query: string) => {
      const answer = await get(server, `/api/v4/leads?${query}`)
      return answer.status === 204 ? [] : idsOf(answer)
    }
    for (const query of ['', 'query=%D0%A1%D0%B4%D0%B5%D0%BB', 'filter[pipeline_id]=100'])
      expect(await listed(query)).not.toContain(lead)
    expect((await get(server, '/api/v4/leads?filter[responsible_user_id][]=0')).status).toBe(204)
    expect(await listed(`filter[id][]=${lead}&filter[id][]=0&filter[id][]=-1`)).toEqual([lead])
    expect(await listed('filter[statuses][0][pipeline_id]=100&filter[statuses][0][status_id]=101')).toEqual([lead])
    expect((await get(server, '/api/v4/leads?filter[id][]=0')).status).toBe(204)
    const card = await get(server, `/api/v4/contacts/${contact}?with=leads`)
    expect(card.body._embedded.leads).toMatchObject([{ id: lead }])
    expect((await get(server, `/api/v4/leads/${lead}`)).status).toBe(200)

    // A write of nothing is a write: the request is accepted and its deal stands in the list.
    expect((await ask(server, 'PATCH', `/api/v4/leads/${lead}`, {})).status).toBe(200)
    expect(await listed('')).toContain(lead)
  })

  test('the lengths and the address that amo holds a form to', async () => {
    const server = await start()
    const long = 'x'.repeat(256)
    const [request] = form(long)
    const metadata = { form_id: long, form_name: 'x'.repeat(300), ip: 'nowhere' }
    const answer = await ask(server, 'POST', `${unsorted}/forms`, [{ ...request, source_name: long, metadata }])
    const faults = answer.body['validation-errors'][0]?.errors.map((error) => [error.path, error.code])
    expect(faults).toEqual([
      ['source_uid', 'TooLong'],
      ['source_name', 'TooLong'],
      ['metadata.form_id', 'TooLong'],
      ['metadata.ip', 'b1b427ae-9f6f-41b0-aa9b-84511fbb3c5b'],
    ])
  })

  test('a request like one still among the incoming is a duplicate, whatever its source_uid', async () => {
    const server = await start()
    const first = await arrive(server)
    const again = await ask(server, 'POST', `${unsorted}/forms`, form('site-2'))
    expect([again.status, again.body.detail]).toEqual([400, 'Duplicated data'])

    const accepted = await ask(server, 'POST', `${unsorted}/${first.uid}/accept`)
    expect(accepted.body._embedded.leads).toMatchObject([{ id: first.lead }])
    expect((await ask(server, 'POST', `${unsorted}/${first.uid}/accept`)).body.detail).toBe('Unsorted not found')

    // Accepted, declined or written to, the request is gone and the same is taken again, with the same uid.
    const second = await arrive(server)
    expect(second.uid).toBe(first.uid)
    expect((await ask(server, 'DELETE', `${unsorted}/${second.uid}/decline`)).status).toBe(200)
    expect((await get(server, `/api/v4/leads/${second.lead}`)).status).toBe(204)
    const bin = await get(server, '/api/v4/leads?with=only_deleted')
    expect(bin.body._embedded.leads).toMatchObject([{ id: second.lead, name: null, status_id: null, created_at: null }])
    expect((await arrive(server)).uid).toBe(first.uid)

    clock = NOW + 1
    expect((await arrive(server)).uid).not.toBe(first.uid)
  })
})

describe('reading', () => {
  test('a deal keeps fractions of a second, notes and tasks compare strictly', async () => {
    const server = await start({
      tasks: [{ id: 31, entity_id: 1001, text: 'Call', updated_at: NOW }],
      notes: [{ id: 41, entity_id: 1001, params: { text: 'a' }, updated_at: NOW }],
    })
    const found = async (path: string, from: number, to: number) => {
      const answer = await get(server, `/api/v4/${path}?filter[updated_at][from]=${from}&filter[updated_at][to]=${to}`)
      return answer.status === 200
    }
    const borders = async (path: string) =>
      Promise.all([
        found(path, NOW, NOW),
        found(path, NOW - 1, NOW),
        found(path, NOW, NOW + 1),
        found(path, NOW - 1, NOW + 1),
      ])
    expect(await borders('leads')).toEqual([false, false, true, true])
    expect(await borders('contacts')).toEqual([false, false, true, true])
    expect(await borders('tasks')).toEqual([false, false, false, true])
    expect(await borders('leads/notes')).toEqual([false, false, false, true])

    clock = NOW + 100
    await ask(server, 'PATCH', '/api/v4/leads/1001', { status_id: 103 })
    const events = async (from: number, to: number) => {
      const path = `/api/v4/events?filter[type]=lead_status_changed&filter[created_at][from]=${from}`
      return (await get(server, `${path}&filter[created_at][to]=${to}`)).status
    }
    expect([await events(clock, clock), await events(clock, clock + 1)]).toEqual([204, 200])
  })

  test('nothing found: 204 for entities, 404 with a text for dictionaries, a zero id is the list', async () => {
    const server = await start()
    for (const path of ['leads/9', 'contacts/9', 'companies/9', 'tasks/9', 'leads/notes/9', 'leads/unsorted/9'])
      expect([path, (await get(server, `/api/v4/${path}`)).status]).toEqual([path, 204])
    expect((await get(server, '/api/v4/leads?page=2')).status).toBe(204)
    for (const [path, detail] of [
      ['users/0', 'User not found'],
      ['leads/custom_fields/9', 'Custom field not found'],
      ['leads/pipelines/9', 'Pipeline not found'],
      ['leads/pipelines/100/statuses/9', 'Status not found'],
    ]) {
      const answer = await get(server, `/api/v4/${path}`)
      expect([answer.status, answer.type, answer.body.detail]).toEqual([404, 'application/problem+json', detail!])
    }
    expect(idsOf(await get(server, '/api/v4/leads/0'))).toEqual([1001, 1002])
    expect((await get(server, '/api/v4/leads/abc')).body.detail).toStartWith('Cannot GET')
  })

  test('what amo swallows is noted, what it knows is obeyed', async () => {
    const server = await start()
    const answer = await get(
      server,
      '/api/v4/leads?filter[usr]=1&order[price]=asc&with=contacts,wat&limitt=1&limit=999',
    )
    expect(idsOf(answer)).toEqual([1001, 1002])
    expect(answer.body._embedded.leads).toMatchObject([
      { _embedded: { contacts: [{ id: 5, is_main: true }] } },
      { _embedded: { contacts: [] } },
    ])
    expect(server.requests.at(-1)?.ignored.toSorted()).toEqual(['filter[usr]', 'limitt', 'order[price]', 'with=wat'])
    expect(answer.body._links.self.href).toContain('limit=250')

    await ask(server, 'PATCH', '/api/v4/leads/1001', { staus_id: 142 })
    expect(server.requests.at(-1)?.ignored).toEqual(['staus_id'])
    for (const form of ['filter[id]=1002', 'filter[id][]=1002', 'filter[id][0]=1002'])
      expect(idsOf(await get(server, `/api/v4/leads?${form}`))).toEqual([1002])
  })

  test('query finds a phone by its digits and its end, not by another prefix or two characters', async () => {
    const server = await start()
    const found = async (query: string) =>
      (await get(server, `/api/v4/contacts?query=${encodeURIComponent(query)}`)).status === 200
    expect(await Promise.all(['+375 29 000-00-01', '290000001', 'known'].map(found))).toEqual([true, true, true])
    expect(await Promise.all(['80290000001', 'Kn', '01'].map(found))).toEqual([false, false, false])
  })

  test('links of many: fifty ids at most, one unknown empties the answer', async () => {
    const server = await start()
    const links = (ids: number[]) =>
      get(server, `/api/v4/leads/links?${ids.map((id, place) => `filter[entity_id][${place}]=${id}`).join('&')}`)
    expect((await links([1001, 1002])).body._embedded.links).toMatchObject([{ entity_id: 1001, to_entity_id: 5 }])
    expect((await links([1001, 9])).body._embedded.links).toEqual([])
    expect((await links(Array.from({ length: 51 }, (_, index) => index + 1))).status).toBe(400)
    expect((await get(server, '/api/v4/leads/1002/links')).body._embedded.links).toEqual([])
  })

  test('a search by 0 is none: everything comes, as PHP takes it for nothing', async () => {
    const server = await start({
      leads: [{ id: 1, name: 'Deal' }],
      catalogs: [{ id: 7, name: 'List' }],
      catalogElements: [{ id: 70, catalog_id: 7, name: 'Thing' }],
    })
    await ask(server, 'POST', '/api/v4/leads/tags', [{ name: 'Hot' }])
    for (const path of ['leads', 'catalogs/7/elements', 'leads/tags']) {
      expect((await get(server, `/api/v4/${path}?query=0`)).status).toBe(200)
      expect((await get(server, `/api/v4/${path}?query=00`)).status).toBe(204)
    }
    expect(server.requests.at(-2)?.ignored).toEqual(['query=0'])
    expect((await get(server, '/api/v4/leads/tags?filter[name]=0')).status).toBe(200)
  })
})

describe('writing', () => {
  const seed: StartOptions = {
    account: { datetime_settings: { timezone: 'Europe/Moscow' } },
    fields: {
      leads: [
        {
          id: 501,
          type: 'multiselect',
          name: 'Colours',
          enums: [
            { id: 1, value: 'Red' },
            { id: 2, value: 'Green' },
          ],
        },
        { id: 502, type: 'date', name: 'Day' },
        { id: 503, type: 'text', name: 'Note', code: 'NOTE' },
      ],
    },
  }
  const one = '/api/v4/leads/1001'
  const set = (field_id: number, values: unknown) => ({ custom_fields_values: [{ field_id, values }] })

  test('options come back in the order of the list of the field, by `sort` and then by id, not as written', async () => {
    const enums = Object.entries({ Delta: 40, Alpha: 30, Bravo: 10, Charlie: 10 }).map(([value, sort], id) => ({
      id: id + 1,
      value,
      sort,
    }))
    const server = await start({
      ...seed,
      fields: { leads: [{ id: 501, type: 'multiselect', name: 'Colours', enums }] },
    })
    await ask(
      server,
      'PATCH',
      one,
      set(501, [{ value: 'Delta' }, { value: 'Charlie' }, { value: 'Alpha' }, { value: 'Bravo' }]),
    )
    const [field] = (await get(server, one)).body.custom_fields_values ?? []
    expect(field?.values.map(({ value }) => value)).toEqual(['Bravo', 'Charlie', 'Alpha', 'Delta'])
  })

  test('a PATCH replaces all values of a field, null removes the field, nothing else moves', async () => {
    const server = await start(seed)
    await ask(server, 'PATCH', one, set(501, [{ value: 'Red' }, { enum_id: 2 }]))
    await ask(server, 'PATCH', one, set(503, [{ value: 'keep 😀 this' }]))
    clock = NOW + 5
    await ask(server, 'PATCH', one, set(501, [{ value: 'Green' }]))
    const lead = (await get(server, one)).body
    expect(lead.updated_at).toBe(NOW + 5)
    expect(lead.custom_fields_values).toMatchObject([
      { field_id: 501, values: [{ value: 'Green', enum_id: 2, enum_code: null }], is_masked: false },
      { field_id: 503, values: [{ value: 'keep  this' }], is_computed: false },
    ])
    expect(lead.custom_fields_values?.[0]).not.toHaveProperty('is_computed')
    await ask(server, 'PATCH', one, set(501, null))
    await ask(server, 'PATCH', one, set(503, [{ value: '' }]))
    expect((await get(server, one)).body.custom_fields_values).toBeNull()
  })

  test('a character of four bytes cuts some texts and drops out of others', async () => {
    const server = await start(seed)
    await ask(server, 'PATCH', one, { name: 'deal 😀 end', ...set(503, [{ value: 'a ✅ 😀' }]) })
    const lead = (await get(server, one)).body
    expect(lead.name).toBe('deal ')
    expect(lead.custom_fields_values?.[0]?.values).toMatchObject([{ value: 'a ✅' }])
    await ask(server, 'PATCH', '/api/v4/contacts/5', { name: 'Ann 😀 Lee' })
    expect((await get(server, '/api/v4/contacts/5')).body.name).toBe('Ann  Lee')
    await ask(server, 'PATCH', one, { name: '' })
    expect((await get(server, one)).body.name).toBe('Сделка #1001')
  })

  test('a date is cut to midnight of the account', async () => {
    const server = await start(seed)
    await ask(server, 'PATCH', one, set(502, [{ value: '2026-12-31T22:00:00+00:00' }]))
    const day = (await get(server, one)).body.custom_fields_values?.[0]
    expect(day?.values[0]?.value).toBe(Date.parse('2027-01-01T00:00:00+03:00') / 1000)
    const codes = async (value: unknown) => {
      const answer = await ask(server, 'PATCH', one, set(502, [{ value }]))
      return answer.body['validation-errors'][0]?.errors.map((error) => error.code)
    }
    expect(await codes('2026-12-31T10:00:00')).toEqual(['InvalidDateFormat'])
    expect(await codes('1798761600')).toEqual(['InvalidDateFormat'])
    expect(await codes(null)).toEqual(['NotNullable', 'InvalidDateFormat'])
  })

  test('nulls, lengths and numbers are judged as amo judges them', async () => {
    const server = await start(seed)
    const answer = await ask(server, 'PATCH', one, { name: null, price: null })
    expect(answer.body['validation-errors'][0]?.errors.map((error) => [error.path, error.code])).toEqual([
      ['name', 'NotNullable'],
      ['price', 'NotNullable'],
      ['price', 'InvalidType'],
    ])
    const long = await ask(server, 'PATCH', one, set(503, [{ value: 'x'.repeat(257) }]))
    expect(long.body['validation-errors'][0]?.errors[0]?.detail).toBe(
      'This value is too long. It should have 256 characters or less.',
    )
    await ask(server, 'PATCH', '/api/v4/contacts/5', {
      custom_fields_values: [{ field_code: 'PHONE', values: [{ value: 375290000002 }] }],
    })
    expect(server.world.contacts.get(5)?.custom_fields_values?.[0]?.values).toMatchObject([{ value: '375290000002' }])
  })

  test('a body that is not a list is refused in words of amo', async () => {
    const server = await start()
    const post = (body: unknown) => ask(server, 'POST', '/api/v4/leads', body)
    expect((await post('[{')).body.detail).toBe('Invalid request data')
    expect((await post([])).body.detail).toBe('Request data can not be empty')
    expect((await post({ name: 'x' })).body['validation-errors'][0]?.errors[0]).toMatchObject({
      code: 'InvalidType',
      detail: 'This value should be of type array.',
    })
    expect(server.world.leads.size).toBe(2)
  })

  test('a refused element names its fault and nothing of the array is created', async () => {
    const server = await start(seed)
    const answer = await ask(server, 'POST', '/api/v4/leads', [
      { name: 'Good' },
      { request_id: 'bad', ...set(501, [{ value: 'red' }]) },
    ])
    expect(answer.status).toBe(400)
    expect(answer.body['validation-errors']).toEqual([
      {
        request_id: 'bad',
        errors: [
          { code: 'NotSupportedChoice', path: 'custom_fields_values.0.values.0.value', detail: expect.any(String) },
        ],
      },
    ])
    expect(server.world.leads.size).toBe(2)
    const unknown = await ask(server, 'PATCH', one, set(999, [{ value: 'x' }]))
    expect(unknown.body['validation-errors'][0]?.errors[0]?.path).toBe('custom_fields_values.0.field_id')
    const emptied = await ask(server, 'PATCH', one, set(501, []))
    expect(emptied.body['validation-errors'][0]?.errors[0]?.code).toBe('TooFew')
  })

  test('a deal that is not there: PATCH has its own answer, a note and a task their codes', async () => {
    const server = await start()
    const gone = await ask(server, 'PATCH', '/api/v4/leads/9', { name: 'x' })
    expect([gone.status, gone.body.errors]).toEqual([400, { 9: 'Lead not found' }])
    const note = [{ note_type: 'common', params: { text: 'x' } }]
    expect((await ask(server, 'POST', '/api/v4/leads/9/notes', note)).body).toMatchObject({
      detail: 'Invalid request',
      errors: [{ code: 226, source: { element_id: 9, element_type: 2, note_type: 4, text: 'x' } }],
    })
    const task = [{ text: 'x', complete_till: NOW, entity_id: 9, entity_type: 'leads' }]
    expect((await ask(server, 'POST', '/api/v4/tasks', task)).body.detail).toStartWith('Код ошибки 237.')
  })

  test('a deal with a missing contact is created without it, the text of a note comes back escaped', async () => {
    const server = await start()
    const made = await ask(server, 'POST', '/api/v4/leads', [{ _embedded: { contacts: [{ id: 9 }] } }])
    const lead = made.body._embedded.leads![0]!
    expect(lead.request_id).toBe('0')
    expect(server.requests.at(-1)?.ignored).toEqual(['_embedded.contacts.0'])
    expect((await get(server, `/api/v4/leads/${lead.id}?with=contacts`)).body._embedded.contacts).toEqual([])
    const note = [{ entity_id: lead.id, note_type: 'common', params: { text: 'a & <b>' } }]
    const sms = { entity_id: lead.id, note_type: 'sms_in', params: { text: 'a & <b>', phone: '375290000001' } }
    await ask(server, 'POST', '/api/v4/leads/notes', [...note, sms])
    const notes = await get(server, `/api/v4/leads/${lead.id}/notes`)
    expect(notes.body._embedded.notes?.map((found) => found.params.text)).toEqual(['a &amp; &lt;b&gt;', 'a & <b>'])
  })

  test('complex makes a deal, a contact and a company at once', async () => {
    const server = await start()
    const answer = await ask(server, 'POST', '/api/v4/leads/complex', [
      { name: 'All', _embedded: { contacts: [{ first_name: 'New' }], companies: [{ name: 'Firm' }] } },
    ])
    expect(answer.type).toBe('application/json')
    const made: { id: number; contact_id: number; company_id: number }[] = JSON.parse(answer.text)
    expect(made).toMatchObject([{ request_id: ['0'], merged: false }])
    const { id, contact_id, company_id } = made[0]!
    const lead = (await get(server, `/api/v4/leads/${id}?with=contacts`)).body
    expect(lead._embedded.contacts).toMatchObject([{ id: contact_id, is_main: true }])
    expect(lead._embedded.companies).toMatchObject([{ id: company_id }])
  })

  test('an invalid seed is an error at the start', async () => {
    await expect(startAmo({ leads: [{ id: 1, status_id: 999 }] })).rejects.toThrow('status_id')
  })
})

describe('page addresses of amo', () => {
  async function page(server: AmoServer, method: string, path: string, form?: string, more?: Record<string, string>) {
    const answer = await server.fetch(`https://example.amocrm.ru${path}`, {
      method,
      headers: {
        authorization: 'Bearer key',
        'x-requested-with': 'XMLHttpRequest',
        ...(form === undefined ? {} : { 'content-type': 'application/x-www-form-urlencoded' }),
        ...more,
      },
      body: form,
    })
    const type = answer.headers.get('content-type') ?? ''
    const text = await answer.text()
    const body: Record<string, unknown> = JSON.parse(type.includes('json') ? text : '{}')
    return { status: answer.status, type, body }
  }
  const post = (server: AmoServer, path: string, form: string) => page(server, 'POST', path, form)

  test('every refusal is a page: without the header of a page, with a bad key, at no address', async () => {
    const server = await start()
    server.keys = ['key']
    const told = await Promise.all([
      page(server, 'GET', '/ajax/v4/help/limits', undefined, { 'x-requested-with': '' }),
      page(server, 'GET', '/ajax/v4/help/limits', undefined, { authorization: 'Bearer other' }),
      page(server, 'GET', '/ajax/v4/nothing'),
      post(server, '/ajax/restore/companies/', 'IDS[]=1'),
      post(server, '/ajax/v1/catalogs/set/', 'request[catalogs][delete][]=1&request[catalogs][delete][]=2'),
    ])
    expect(told.map((one) => [one.status, one.type.split(';')[0]])).toEqual(
      [403, 401, 404, 404, 500].map((status) => [status, 'text/html']),
    )
    server.trap('unavailable', { on: 'POST /ajax/leads/multiple/delete/' })
    expect((await post(server, '/ajax/leads/multiple/delete/', 'ID[]=1001')).status).toBe(502)
    expect(server.world.leads.get(1001)?.is_deleted).toBeFalse()
  })

  test('the words of a deletion: all, some and none, deals and contacts', async () => {
    const server = await start()
    const remove = async (section: string, ...ids: number[]) =>
      (await post(server, `/ajax/${section}/multiple/delete/`, ids.map((id) => `ID[]=${id}`).join('&'))).body
    expect(await remove('leads', 1001, 9)).toEqual({
      status: 'fail',
      errors: ['Для удаления остальных недостаточно прав'],
      message: 'Удаление прошло успешно для 1 сделки. Для удаления остальных недостаточно прав',
    })
    expect(await remove('leads', 1001)).toEqual({ status: 'fail', errors: ['Недостаточно прав для удаления сделки'] })
    expect(await remove('companies', 5)).toEqual({
      status: 'success',
      message: 'Удаление прошло успешно для 1 контакта',
    })
    expect(server.world.contacts.get(5)?.is_deleted).toBeTrue()
    const none = await remove('contacts', 5, 9)
    expect([none.message, none.errors]).toEqual([
      'Недостаточно прав для удаления',
      ['Недостаточно прав для удаления контакта', 'Недостаточно прав для удаления контакта'],
    ])
    expect((await post(server, '/ajax/todo/multiple/delete/', 'ID[]=9')).body.message).toBe('Действие не выполнено')
  })

  test('edit2 tells a note that is not there by 200 and a task by 400', async () => {
    const server = await start()
    const edit = (action: string) => post(server, '/private/notes/edit2.php', `ID=9&ACTION=${action}`)
    expect(await edit('NOTE_DELETE')).toMatchObject({ status: 200, body: { status: 'no note', id: 9 } })
    expect(await edit('TASK_DELETE')).toMatchObject({ status: 400, body: { status: 'fail', id: 9 } })
  })

  test('a sum of a stage that is not there has no status, a stage named twice comes once', async () => {
    const server = await start()
    const sums = async (pipeline: number, ...stages: number[]) => {
      const filter = stages.map((stage) => `filter[pipe][${pipeline}][]=${stage}`).join('&')
      const answer = await post(server, `/ajax/leads/sum/${pipeline}/`, `leads_by_status=Y&${filter}`)
      expect(answer.status).toBe(200)
      return answer.body.leads_by_status
    }
    expect(await sums(100, 102, 102, 999)).toMatchObject([
      { status: 102, count: 2 },
      { leads_numeral: 'сделок', price_formated: '0 ₽' },
    ])
    expect(await sums(100, 999)).toEqual([{ leads_numeral: 'сделок', price_formated: '0 ₽' }])
    expect(await sums(7, 102)).toEqual([])
    expect(await sums(100)).toEqual([])
  })
})

test('a request tells which key it came with, and not the key', async () => {
  await using server = await startAmo()
  await fetch(`${server.origin}/api/v4/leads`, { headers: { authorization: 'Bearer secret-1' } })
  await fetch(`${server.origin}/api/v4/leads`)
  expect(server.requests.map(({ key }) => key)).toEqual([keyMark('secret-1'), null])
  expect(JSON.stringify(server.requests)).not.toContain('secret-1')
})

test('an address amo has and this server has not yet is no 404', async () => {
  await using server = await startAmo()
  const said = spyOn(console, 'error').mockImplementation(() => undefined)
  const headers = { authorization: 'Bearer key' }
  /* The exchange of the keys of before OAuth: nobody needs it any more. */
  const old = await fetch(`${server.origin}/oauth2/exchange_api_key`, { method: 'POST', headers })
  expect(old.status).toBe(501)
  expect((await fetch(`${server.origin}/api/v4/nothing`, { headers })).status).toBe(404)
  expect(said).toHaveBeenCalledTimes(1)
  said.mockRestore()
})
