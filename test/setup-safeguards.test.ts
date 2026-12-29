import { afterEach, expect, jest, test } from 'bun:test'

import { type AmoOptions, type Cache, type Cached, createMemoryCache } from '../src/index.ts'
import { type AmoServer, startAmo, type StartOptions } from '../src/test/index.ts'
import { clientOf, json, pass, refusalOf } from './support.ts'

/* WHAT GUARDS THE SETUP OF AN ACCOUNT, one safeguard a test: writes in a chain, what amo keeps silently otherwise, and the
   memory of the directory between clients. */

const servers: AmoServer[] = []
afterEach(async () => {
  jest.useRealTimers()
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

async function start(seed: StartOptions = {}, options: Partial<AmoOptions> = {}) {
  const server = await startAmo(seed)
  servers.push(server)
  const client = (more: Partial<AmoOptions> = {}) => clientOf({ fetch: server.fetch, ...options, ...more })
  return { server, client, amo: client() }
}

const writes = (server: AmoServer) => server.requests.filter((request) => request.method !== 'GET')

const PIPES: StartOptions = {
  pipelines: [
    {
      id: 1,
      name: 'Sales',
      is_main: true,
      _embedded: {
        statuses: [
          { id: 11, name: 'New', color: '#fffeb2' },
          { id: 12, name: 'Talk', color: '#98cbff' },
          { id: 13, name: 'Offer', color: '#99ccff' },
        ],
      },
    },
    { id: 2, name: 'Spare', _embedded: { statuses: [{ id: 21, name: 'Only', color: '#fffeb2' }] } },
  ],
  leads: [{ id: 10, pipeline_id: 1, status_id: 12 }],
}

const text = (id: number, name = 'A') => ({ id, type: 'text', name })
const select = (id: number, ...values: string[]) => ({
  id,
  type: 'select',
  name: `S${id}`,
  enums: values.map((value, index) => ({ id: id * 10 + index, value })),
})

const enumsOf = (server: AmoServer, id: number) =>
  server.world.fields.leads.find((field) => field.id === id)?.enums?.map((option) => [option.id, option.value])

/** A request nobody answers: it ends with its own signal. */
function silence(signal: AbortSignal | null | undefined): Promise<never> {
  const { promise, reject } = Promise.withResolvers<never>()
  signal?.addEventListener('abort', () => reject(signal.reason))
  return promise
}

/* FIELDS. */

test('options of a batch keep their ids by text, and one id named twice is refused', async () => {
  const { server, amo } = await start({ fields: { leads: [select(501, 'A', 'B')] } })
  await amo.fields('leads').updateMany([{ id: 501, enums: [{ value: 'B' }, { value: 'C' }] }])
  expect(enumsOf(server, 501)).toEqual([
    [5011, 'B'],
    [expect.any(Number), 'C'],
  ])
  const sent = writes(server).length
  const twice = amo.fields('leads').update(501, {
    enums: [
      { id: 5011, value: 'B' },
      { id: 5011, value: 'D' },
    ],
  })
  expect((await refusalOf(twice)).kind).toBe('invalid')
  expect(writes(server)).toHaveLength(sent)
})

test('no write carries over a thousand new options, kept ones do not count', async () => {
  const many = Array.from({ length: 1200 }, (_, index) => `v${index}`)
  const { server, amo } = await start({ fields: { leads: [select(501, ...many), select(502, 'A')] } })
  const fields = amo.fields('leads')
  const added = (count: number, from = 0) => Array.from({ length: count }, (_, i) => ({ value: `n${from + i}` }))
  const faults = [{ path: 'enums', code: 'too_many', max: 1000 }]
  expect((await refusalOf(fields.update(502, { enums: added(1001) }))).faults).toEqual(faults)
  const batch = [
    { id: 501, enums: added(600) },
    { id: 502, enums: added(600, 600) },
  ]
  expect((await refusalOf(fields.updateMany(batch))).faults).toEqual(faults)
  expect(writes(server)).toHaveLength(0)
  const kept = server.world.fields.leads.find((field) => field.id === 501)!.enums!
  await fields.update(501, { enums: [...kept.map(({ id, value }) => ({ id, value })), { value: 'one more' }] })
  expect(enumsOf(server, 501)).toHaveLength(1201)
})

test('a required closed stage that leaves takes the others, and the write once more keeps them', async () => {
  const required = [
    { pipeline_id: 1, status_id: 142 },
    { pipeline_id: 1, status_id: 12 },
  ]
  const { server, amo } = await start({
    ...PIPES,
    fields: {
      leads: [
        { ...text(501), required_statuses: required },
        { ...text(502), required_statuses: required },
      ],
    },
  })
  const only = [{ pipeline_id: 1, status_id: 12 }]
  const one = await amo.fields('leads').update(501, { required_statuses: only })
  expect(one?.required_statuses).toEqual(only)
  await amo.fields('leads').updateMany([{ id: 502, required_statuses: only }])
  expect(server.world.fields.leads.find((field) => field.id === 502)?.required_statuses).toEqual(only)
  const sent = writes(server).length
  const twoPipelines = [
    { pipeline_id: 1, status_id: 142 },
    { pipeline_id: 2, status_id: 142 },
  ]
  const refused = await refusalOf(amo.fields('leads').update(501, { required_statuses: twoPipelines }))
  expect(refused.kind).toBe('invalid')
  expect(writes(server)).toHaveLength(sent)
})

test('hidden stages are written after a creation, by one change and by a batch, and an empty list clears them', async () => {
  const { server, amo } = await start({ ...PIPES, fields: { leads: [text(501), text(502)] } })
  const fields = amo.fields('leads')
  const hidden = (id: number) =>
    server.world.fields.leads.find((field) => field.id === id)?.hidden_statuses?.map((stage) => stage.status_id)
  const made = await fields.create({ name: 'H', type: 'text', hidden_statuses: [{ status_id: 12 }] })
  expect(hidden(made.id)).toEqual([12])
  await fields.update(501, { hidden_statuses: [{ status_id: 12 }] })
  expect(hidden(501)).toEqual([12])
  await fields.updateMany([{ id: 502, hidden_statuses: [{ status_id: 11 }] }])
  expect(hidden(502)).toEqual([11])
  await fields.update(501, { hidden_statuses: [] })
  expect(hidden(501)).toEqual([])
})

test('a closed stage is hidden in the main pipeline alone, and once', async () => {
  const { server, amo } = await start({ ...PIPES, fields: { leads: [text(501)] } })
  const fields = amo.fields('leads')
  const spare = await refusalOf(fields.update(501, { hidden_statuses: [{ pipeline_id: 2, status_id: 142 }] }))
  expect(spare.faults).toEqual([{ path: 'hidden_statuses.0.pipeline_id', code: 'not_main' }])
  const both = [
    { pipeline_id: 1, status_id: 142 },
    { pipeline_id: 2, status_id: 142 },
  ]
  expect((await refusalOf(fields.update(501, { hidden_statuses: both }))).kind).toBe('invalid')
  const twice = [{ status_id: 12 }, { status_id: 12 }]
  expect((await refusalOf(fields.update(501, { hidden_statuses: twice }))).kind).toBe('invalid')
  expect(writes(server)).toHaveLength(0)
  await fields.update(501, { hidden_statuses: [{ pipeline_id: 1, status_id: 142 }] })
  expect(writes(server)).toHaveLength(1)
})

test('a field of a list is refused the keys amo drops', async () => {
  const { server, amo } = await start({
    catalogs: [{ id: 5, name: 'List' }],
    otherFields: { 'catalog:5': [text(601)] },
  })
  const list = amo.fields({ catalog: 5 })
  const stages = [{ pipeline_id: 1, status_id: 12 }]
  const create = list.create({ name: 'L', type: 'text', required_statuses: stages, group_id: 'x' })
  expect((await refusalOf(create)).faults.map((fault) => fault.path)).toEqual(['required_statuses', 'group_id'])
  expect((await refusalOf(list.update(601, { group_id: 'x' }))).faults[0]?.code).toBe('not_for_lists')
  const batch = list.updateMany([{ id: 601, required_statuses: stages }])
  expect((await refusalOf(batch)).faults[0]?.code).toBe('not_for_lists')
  expect(writes(server)).toHaveLength(0)
})

test('what amo takes and does not keep is unknown_outcome, key by key, after one change and a batch', async () => {
  const { amo } = await start({ fields: { leads: [text(501)] } })
  const change = {
    search_in: 'contacts' as const,
    tracking_callback: 'x',
    is_visible: false,
    remind: 'day' as const,
    currency: 'USD',
    enums: [{ value: 'A' }],
    nested: [{ value: 'A' }],
    chained_lists: [{ catalog_id: 5 }],
  }
  const one = await refusalOf(amo.fields('leads').update(501, change))
  expect(one.kind).toBe('unknown_outcome')
  expect(
    one.faults
      .filter((fault) => fault.code === 'not_kept')
      .map((fault) => fault.path)
      .toSorted(),
  ).toEqual(Object.keys(change).toSorted())
  const batch = await refusalOf(amo.fields('leads').updateMany([{ id: 501, search_in: 'contacts' }]))
  expect(batch.faults).toContainEqual({ path: '0.search_in', code: 'not_kept' })
})

test('hidden and required stages amo drops are told, after a creation too', async () => {
  const { server, client } = await start({ ...PIPES, fields: { leads: [text(501)] } })
  const forgetful = client({
    fetch: async (url, init) => {
      const answer = await server.fetch(url, init)
      if (init.method === 'GET') return answer
      const body = (await answer.text()).replaceAll(/"(?:hidden|required)_statuses":\[[^\]]*\]/gu, '"x":0')
      return new Response(body, { status: answer.status, headers: answer.headers })
    },
  })
  const hidden = { hidden_statuses: [{ status_id: 12 }] }
  const made = await refusalOf(forgetful.fields('leads').create({ name: 'H', type: 'text', ...hidden }))
  expect(made.faults).toContainEqual({ path: '0.hidden_statuses', code: 'not_kept' })
  const changed = await refusalOf(forgetful.fields('leads').update(501, hidden))
  expect(changed.faults).toContainEqual({ path: 'hidden_statuses', code: 'not_kept' })
  const required = { required_statuses: [{ pipeline_id: 1, status_id: 12 }] }
  const needed = await refusalOf(forgetful.fields('leads').update(501, required))
  expect(needed.faults).toContainEqual({ path: 'required_statuses', code: 'not_kept' })
})

test('a name, a place, a code, a group or a mark amo does not keep is told', async () => {
  const { server, client } = await start({
    fields: { leads: [text(501)] },
    fieldGroups: [{ entity: 'leads', name: 'G' }],
  })
  const other = client({
    fetch: async (url, init) => {
      const answer = await server.fetch(url, init)
      if (init.method === 'GET') return answer
      const body = (await answer.text())
        .replaceAll(/"name":"[^"]*"/gu, '"name":"zz"')
        .replaceAll(/"sort":\d+/gu, '"sort":1')
        .replaceAll(/"code":(?:null|"[^"]*")/gu, '"code":"ZZ"')
        .replaceAll(/"group_id":(?:null|"[^"]*")/gu, '"group_id":"zz"')
        .replaceAll(/"is_api_only":(?:true|false)/gu, '"is_api_only":false')
      return new Response(body, { status: answer.status, headers: answer.headers })
    },
  })
  const group_id = server.world.fieldGroups[0]!.id
  const asked = { name: 'H', sort: 5, is_api_only: true, group_id }
  const made = await refusalOf(other.fields('leads').create({ type: 'text', code: 'CODE', ...asked }))
  expect(
    made.faults
      .filter((fault) => fault.code === 'not_kept')
      .map((fault) => fault.path)
      .toSorted(),
  ).toEqual(['0.code', '0.group_id', '0.is_api_only', '0.name', '0.sort'])
})

test('a new group of a batch is read back: the batch answers the old one', async () => {
  const { server, amo } = await start({ fields: { leads: [text(501)] }, fieldGroups: [{ entity: 'leads', name: 'G' }] })
  const group = server.world.fieldGroups[0]!.id
  const told = await amo.fields('leads').updateMany([{ id: 501, group_id: group }])
  expect(told[0]?.outcome).toBe('written')
})

test('a batch for a list carries the names it needs', async () => {
  const { server, amo } = await start({
    catalogs: [{ id: 5, name: 'List' }],
    otherFields: { 'catalog:5': [text(601)] },
  })
  await amo.fields({ catalog: 5 }).updateMany([{ id: 601, sort: 7 }])
  expect(server.world.otherFields.get('catalog:5')?.[0]).toMatchObject({ name: 'A', sort: 7 })
})

test('a wrong value beside a missing id is refused whole, not sent again', async () => {
  const { server, amo } = await start({ fields: { leads: [select(501, 'A')] } })
  const changes = [
    { id: 999, name: 'Gone' },
    { id: 501, enums: [{ id: 1, value: 'B' }] },
  ]
  expect((await refusalOf(amo.fields('leads').updateMany(changes))).kind).toBe('invalid')
  expect(writes(server)).toHaveLength(1)
})

test('the directory knows of a change, a batch, a removal and a group at once', async () => {
  const { amo } = await start({ fields: { leads: [text(501), text(502)] } })
  const read = async (id: number) => amo.directory.field('leads', id)
  await read(501)
  await amo.fields('leads').update(501, { name: 'B' })
  expect((await read(501))?.name).toBe('B')
  await amo.fields('leads').updateMany([{ id: 501, name: 'C' }])
  expect((await read(501))?.name).toBe('C')
  const group = await amo.fields('leads').groups.create({ name: 'G' })
  await amo.fields('leads').groups.update(group.id, { fields: [501] })
  expect((await read(501))?.group_id).toBe(group.id)
  await amo.fields('leads').remove(502)
  expect(await read(502)).toBeNull()
})

test('who leaves a group is written too; marks of advertising stay, lists and segments have no groups', async () => {
  const { server, amo } = await start({
    fields: { leads: [text(501), text(502), { id: 503, type: 'tracking_data', name: 'utm', code: 'X' }] },
    catalogs: [{ id: 5, name: 'List' }],
  })
  const group = await amo.fields('leads').groups.create({ name: 'G' })
  await amo.fields('leads').groups.update(group.id, { fields: [501, 502] })
  await amo.fields('leads').groups.update(group.id, { fields: [501] })
  expect(server.world.fields.leads.find((field) => field.id === 502)?.group_id).not.toBe(group.id)
  await amo.fields('leads').groups.update(group.id, { fields: [] })
  expect(server.world.fields.leads.find((field) => field.id === 501)?.group_id).not.toBe(group.id)
  const marks = await refusalOf(amo.fields('leads').groups.update(group.id, { fields: [503] }))
  expect(marks.faults).toEqual([{ path: 'fields.0', code: 'statistic_only' }])
  for (const of of ['segments', { catalog: 5 }] as const) {
    expect((await refusalOf(amo.fields(of).groups.all())).faults[0]?.code).toBe('no_groups')
  }
})

test('the types asked for are sorted out when amo ignores the filter', async () => {
  const { server, amo } = await start({ fields: { leads: [text(501), select(502, 'A')] } })
  server.trap('filters_ignored', { on: 'GET /api/v4/{entity_type}/custom_fields' })
  const found = await amo.fields('leads').all({ type: ['select'] })
  expect(found.map((field) => field.type)).toEqual(['select'])
})

test('the options of a category keep their ids by text under the same parent', async () => {
  const nested = [
    { id: 71, parent_id: null, value: 'Food', sort: 1 },
    { id: 72, parent_id: 71, value: 'Fruit', sort: 2 },
    { id: 73, parent_id: null, value: 'Drink', sort: 3 },
    { id: 74, parent_id: 73, value: 'Fruit', sort: 4 },
  ]
  const { server, amo } = await start({
    catalogs: [{ id: 5, name: 'List' }],
    otherFields: { 'catalog:5': [{ id: 601, type: 'category', name: 'Group', nested }] },
  })
  const kept = () => server.world.otherFields.get('catalog:5')?.[0]?.nested?.map((option) => option.id)
  await amo.fields({ catalog: 5 }).update(601, {
    nested: [
      { value: 'Food' },
      { value: 'Drink' },
      { value: 'Fruit', parent_id: 73 },
      { value: 'Fruit', parent_id: 71 },
    ],
  })
  expect(kept()).toEqual([71, 73, 74, 72])
  await amo.fields({ catalog: 5 }).updateMany([
    {
      id: 601,
      nested: [
        { value: 'Drink', request_id: 'd' },
        { value: 'Food', request_id: 'f' },
        { value: 'Fruit', parent_request_id: 'f' },
        { value: 'Fruit', parent_request_id: 'd' },
      ],
    },
  ])
  expect(kept()).toEqual([73, 71, 72, 74])
})

/* WRITES IN A CHAIN. */

test('a failure after the first write of a field or a pipeline is unknown_outcome and names what stands', async () => {
  const { server, client } = await start({ ...PIPES, fields: { leads: [text(501), text(502)] } })
  const amo = client().with({ attempts: 1 })
  const off = server.trap('limited', { on: 'PATCH /api/v4/leads/custom_fields/{id}' })
  const made = await refusalOf(
    amo.fields('leads').create({ name: 'H', type: 'text', hidden_statuses: [{ status_id: 12 }] }),
  )
  const id = server.world.fields.leads.find((field) => field.name === 'H')!.id
  expect([made.kind, made.faults[0]]).toEqual(['unknown_outcome', { path: 'id', code: String(id) }])
  off()
  let patches = 0
  const second = client({
    fetch: async (url, init) => {
      if (init.method === 'PATCH' && url.endsWith('/custom_fields/501') && (patches += 1) === 2) {
        return json({ status: 429 }, 429)
      }
      return server.fetch(url, init)
    },
  }).with({ attempts: 1 })
  const one = await refusalOf(second.fields('leads').update(501, { name: 'B', hidden_statuses: [{ status_id: 12 }] }))
  expect([one.kind, one.faults[0]]).toEqual(['unknown_outcome', { path: 'id', code: '501' }])
  server.trap('limited', { on: 'PATCH /api/v4/leads/custom_fields/{id}' })
  const batch = [{ id: 501, name: 'C', hidden_statuses: [{ status_id: 12 }] }]
  expect((await refusalOf(amo.fields('leads').updateMany([...batch, { id: 502, name: 'D' }]))).kind).toBe(
    'unknown_outcome',
  )
  server.trap('limited', { on: 'PATCH /api/v4/leads/pipelines/{id}/statuses/{id}' })
  const described = amo.pipelines.create({
    name: 'P',
    statuses: [{ name: 'A', descriptions: [{ level: 'newbie', description: 'x' }] }],
  })
  const pipeline = await refusalOf(described)
  const stands = [...server.world.pipelines.values()].find((one_) => one_.name === 'P')!.id
  expect([pipeline.kind, pipeline.faults[0]]).toEqual(['unknown_outcome', { path: 'id', code: String(stands) }])
})

test('a group removal or change that stops half way is unknown_outcome, and a second removal finishes it', async () => {
  const { server, client } = await start({ fields: { leads: [text(501), text(502)] } })
  const amo = client().with({ attempts: 1 })
  const groups = amo.fields('leads').groups
  const group = await groups.create({ name: 'G' })
  await groups.update(group.id, { fields: [501] })
  let off = server.trap('limited', { on: 'PATCH /api/v4/leads/custom_fields' })
  expect((await refusalOf(groups.update(group.id, { fields: [501, 502] }))).kind).toBe('unknown_outcome')
  expect((await refusalOf(groups.remove(group.id))).kind).toBe('unknown_outcome')
  off()
  expect(await groups.remove(group.id)).toBeFalse()
  expect(server.world.fields.leads.map((field) => field.group_id)).not.toContain(group.id)
  off = server.trap('limited', { on: 'PATCH /api/v4/leads/custom_fields' })
  expect(await groups.remove(group.id)).toBeFalse()
  off()
})

/* PIPELINES AND STAGES. */

test('closed and incoming stages and a colour no write takes are refused before anything is sent', async () => {
  const { server, amo } = await start(PIPES)
  const stages = amo.pipelines.stages(1)
  const incoming = (await stages.all()).find((stage) => stage.type === 1)!.id
  expect((await refusalOf(stages.update(142, { name: 'x' }))).faults[0]?.code).toBe('not_editable')
  expect((await refusalOf(stages.remove(143))).faults[0]?.code).toBe('not_editable')
  expect((await refusalOf(stages.update(incoming, { name: 'x' }))).faults[0]?.code).toBe('not_editable')
  expect((await refusalOf(stages.update(13, { name: 'x' }))).faults[0]?.code).toBe('unwritable')
  expect(writes(server)).toHaveLength(0)
})

test('a description is found by its level, null takes it away, and a creation writes them after', async () => {
  const { amo } = await start()
  const made = await amo.pipelines.create({
    name: 'P',
    statuses: [{ name: 'A', descriptions: [{ level: 'newbie', description: 'one' }] }],
  })
  const stage = made._embedded.statuses.find((one) => one.name === 'A')!
  const stages = amo.pipelines.stages(made.id)
  const read = async () =>
    (await stages.get(stage.id, { descriptions: true }))?.descriptions?.map((one) => one.description)
  expect(await read()).toEqual(['one'])
  await stages.update(stage.id, { descriptions: [{ level: 'newbie', description: 'two' }] })
  expect(await read()).toEqual(['two'])
  await stages.update(stage.id, { descriptions: [{ level: 'newbie', description: null }] })
  await stages.update(stage.id, { descriptions: [{ level: 'master', description: null }] })
  expect(await read()).toEqual([])
})

test('the stages of a new pipeline go in the order of their places', async () => {
  const { amo } = await start()
  const made = await amo.pipelines.create({
    name: 'P',
    statuses: [
      { name: 'B', sort: 20 },
      { name: 'A', sort: 10 },
    ],
  })
  const names = made._embedded.statuses.filter((one) => one.name.length === 1).map((one) => one.name)
  expect(names).toEqual(['A', 'B'])
})

test('two changes of one stage wait for each other and both stay', async () => {
  const { server, amo } = await start(PIPES)
  const stages = amo.pipelines.stages(1)
  await Promise.all([stages.update(12, { name: 'Called' }), stages.update(12, { color: '#ff8f92' })])
  const kept = server.world.pipelines.get(1)!._embedded.statuses.find((stage) => stage.id === 12)!
  expect([kept.name, kept.color]).toEqual(['Called', '#ff8f92'])
})

test('the deals of a removed stage go to the first ordinary one', async () => {
  const { server, amo } = await start({ ...PIPES, leads: [{ id: 10, pipeline_id: 1, status_id: 13 }] })
  await amo.pipelines.stages(1).remove(12)
  await amo.pipelines.stages(1).remove(13)
  expect(server.world.leads.get(10)?.status_id).toBe(11)
})

test('the directory knows of every write of a pipeline and a stage at once', async () => {
  const { amo } = await start(PIPES)
  const names = async () => (await amo.directory.pipelines()).map((pipeline) => pipeline.name)
  const stage = async (id: number) => (await amo.directory.stage(1, id))?.name
  await names()
  const made = await amo.pipelines.create({ name: 'Made', statuses: [{ name: 'A' }] })
  expect(await names()).toContain('Made')
  await amo.pipelines.update(made.id, { name: 'Renamed' })
  expect(await names()).toContain('Renamed')
  await amo.pipelines.remove(made.id)
  expect(await names()).not.toContain('Renamed')
  const added = await amo.pipelines.stages(1).create({ name: 'Extra' })
  expect(await stage(added.id)).toBe('Extra')
  await amo.pipelines.stages(1).update(added.id, { name: 'Other' })
  expect(await stage(added.id)).toBe('Other')
  await amo.pipelines.stages(1).remove(added.id)
  expect(await stage(added.id)).toBeUndefined()
})

test('a pipeline with deals and the last one are refused by name; one that is not there is told so', async () => {
  const { amo } = await start(PIPES)
  expect((await refusalOf(amo.pipelines.remove(1))).faults).toEqual([{ path: '', code: 'has_leads' }])
  expect(await amo.pipelines.remove(999)).toBeFalse()
  expect((await refusalOf(amo.pipelines.update(999, { name: 'x' }))).kind).toBe('not_found')
  const alone = await start()
  const [only] = await alone.amo.pipelines.all()
  const last = await refusalOf(alone.amo.pipelines.remove(only!.id))
  expect(last.faults).toEqual([{ path: '', code: 'last_pipeline' }])
})

test('a list of no pipelines or no stages is amo failing, not an empty answer', async () => {
  const { server, amo } = await start(PIPES)
  server.world.pipelines.get(2)!._embedded.statuses = []
  expect((await refusalOf(amo.pipelines.stages(2).all())).kind).toBe('unavailable')
  server.world.pipelines.clear()
  expect((await refusalOf(amo.pipelines.all())).kind).toBe('unavailable')
})

test('a change of a reason that is not there sends nothing when its name is not given', async () => {
  const { server, amo } = await start()
  expect((await refusalOf(amo.lossReasons.update(999, { sort: 3 }))).kind).toBe('not_found')
  expect(writes(server)).toHaveLength(0)
  expect((await refusalOf(amo.lossReasons.update(999, { name: 'x' }))).kind).toBe('not_found')
})

/* PEOPLE. */

test('ten people at once, real ids, and nobody means nothing sent', async () => {
  const { server, amo } = await start()
  const eleven = Array.from({ length: 11 }, (_, index) => index + 1)
  expect((await refusalOf(amo.users.deactivate(eleven))).faults[0]?.code).toBe('too_many')
  expect((await refusalOf(amo.users.create(eleven.map((n) => ({ email: `p${n}@example.com` }))))).kind).toBe('invalid')
  expect((await refusalOf(amo.users.activate([0]))).kind).toBe('invalid')
  await amo.users.activate([])
  expect(server.requests).toHaveLength(0)
})

test('a person is created, switched off and on, and the directory follows', async () => {
  const { amo } = await start({ users: [{ id: 1, rights: { is_admin: true } }] })
  const active = async (id: number) =>
    (await amo.directory.people()).find((person) => person.id === id)?.rights.is_active
  await amo.directory.people()
  const [made] = await amo.users.create([{ email: 'new@example.com', name: 'New', password: 'Passw0rd' }])
  expect(await active(made!.id)).toBeTrue()
  await amo.users.deactivate([made!.id])
  expect(await active(made!.id)).toBeFalse()
  await amo.users.activate([made!.id])
  expect(await active(made!.id)).toBeTrue()
})

test('a write of a role makes the people old', async () => {
  const { server, amo } = await start()
  const asked = () => server.requests.filter((request) => request.path === '/api/v4/users').length
  const rights = { view: 'A', edit: 'A', add: 'A', delete: 'D', export: 'D' } as const
  const full = {
    leads: rights,
    contacts: rights,
    companies: rights,
    tasks: { edit: 'A', delete: 'A' },
    mail_access: false,
    catalog_access: false,
  } as const
  const look = async () => {
    const before = asked()
    await amo.directory.people()
    return asked() > before
  }
  await look()
  const role = await amo.roles.create({ name: 'R', rights: full })
  expect(await look()).toBeTrue()
  await amo.roles.update(role.id, { name: 'S' })
  expect(await look()).toBeTrue()
  await amo.roles.remove(role.id)
  expect(await look()).toBeTrue()
})

test('a 202 is nothing done until it is seen done: a removal and a switching off', async () => {
  const { server, amo } = await start({
    users: [{ id: 1, rights: { is_admin: true } }, { id: 77 }],
    fields: { leads: [text(501)] },
  })
  server.trap('accepted_202', { on: 'DELETE /api/v4/leads/custom_fields/{id}' })
  expect((await refusalOf(amo.fields('leads').remove(501))).kind).toBe('unknown_outcome')
  server.trap('accepted_202', { on: 'POST /api/v4/users/deactivate' })
  const off = await refusalOf(amo.users.deactivate([77]))
  expect([off.kind, off.faults]).toEqual(['unknown_outcome', [{ path: '77', code: 'not_switched' }]])
})

test('the list of people is given half a minute for one try', async () => {
  jest.useFakeTimers()
  let tries = 0
  const amo = clientOf({
    fetch: (_, init) => {
      tries += 1
      const { promise, resolve, reject } = Promise.withResolvers<Response>()
      init.signal?.addEventListener('abort', () => reject(init.signal!.reason))
      /* A faked timer: the clock below goes by hand. */
      setTimeout(() => resolve(json({ _embedded: { users: [] } })), 25_000)
      return promise
    },
  })
  const people = amo.directory.people()
  await pass(12_000)
  await pass(13_000)
  expect(await people).toEqual([])
  expect(tries).toBe(1)
})

test('a list of people with roles or groups gets half a minute as well', async () => {
  jest.useFakeTimers()
  let tries = 0
  const amo = clientOf({
    fetch: (_, init) => {
      tries += 1
      const { promise, resolve, reject } = Promise.withResolvers<Response>()
      init.signal?.addEventListener('abort', () => reject(init.signal!.reason))
      /* A faked timer: the clock below goes by hand. */
      setTimeout(() => resolve(json({ _embedded: { users: [] } })), 25_000)
      return promise
    },
  })
  const people = amo.users.all({ with: ['role'] })
  await pass(12_000)
  await pass(13_000)
  expect(await people).toEqual([])
  expect(tries).toBe(1)
})

test('the limits of a plan are named: pipelines, fields, people', async () => {
  const { amo } = await start({ limits: { pipelines: 2, custom_fields: 0, users: 1 } })
  const pipeline = amo.pipelines.create({ name: 'P', statuses: [{ name: 'A' }] })
  expect((await refusalOf(pipeline)).faults[0]?.code).toBe('limit_reached')
  expect((await refusalOf(amo.fields('leads').create({ name: 'F', type: 'text' }))).faults[0]?.code).toBe(
    'limit_reached',
  )
  const person = amo.users.create([{ email: 'a@example.com', name: 'A' }])
  expect((await refusalOf(person)).faults[0]?.code).toBe('limit_reached')
})

/* THE DIRECTORY. */

test('an answer asked before a write is not kept, by this client or those who share the cache', async () => {
  const cache = createMemoryCache()
  const { server, client } = await start({ fields: { leads: [text(501, 'Old')] } }, { cache })
  const arrived = Promise.withResolvers<void>()
  const held = Promise.withResolvers<void>()
  const slow = client({
    fetch: async (url, init) => {
      const answer = await server.fetch(url, init)
      const body = await answer.text()
      arrived.resolve()
      await held.promise
      return new Response(body, { status: answer.status, headers: answer.headers })
    },
  })
  const older = slow.directory.fields('leads')
  await arrived.promise
  const writer = client()
  await writer.fields('leads').update(501, { name: 'New' })
  expect((await writer.directory.field('leads', 501))?.name).toBe('New')
  held.resolve()
  await older
  expect((await writer.directory.field('leads', 501))?.name).toBe('New')
  expect((await client().directory.field('leads', 501))?.name).toBe('New')
})

test('an older answer does not take the place of a newer one, without any write', async () => {
  const cache = createMemoryCache()
  const { server, client } = await start({ fields: { leads: [text(501, 'Old')] } }, { cache })
  const arrived = Promise.withResolvers<void>()
  const held = Promise.withResolvers<void>()
  const slow = client({
    fetch: async (url, init) => {
      const answer = await server.fetch(url, init)
      const body = await answer.text()
      arrived.resolve()
      await held.promise
      return new Response(body, { status: answer.status, headers: answer.headers })
    },
  })
  const older = slow.directory.fields('leads')
  await arrived.promise
  server.world.fields.leads.find((field) => field.id === 501)!.name = 'Changed by another program'
  await client().directory.fields('leads')
  held.resolve()
  await older
  expect((await client().directory.field('leads', 501))?.name).toBe('Changed by another program')
})

test('the answer to a question asked before a write never reaches the cache', async () => {
  const rows = new Map<string, Cached>()
  const cache: Cache = { get: (key) => rows.get(key), set: (key, entry) => void rows.set(key, entry) }
  const { server, client } = await start({ fields: { leads: [text(501, 'Old')] } }, { cache })
  const arrived = Promise.withResolvers<void>()
  const held = Promise.withResolvers<void>()
  const slow = client({
    fetch: async (url, init) => {
      const answer = await server.fetch(url, init)
      const body = await answer.text()
      arrived.resolve()
      await held.promise
      return new Response(body, { status: answer.status, headers: answer.headers })
    },
  })
  const older = slow.directory.fields('leads')
  await arrived.promise
  await client().fields('leads').update(501, { name: 'New' })
  held.resolve()
  await older
  expect([...rows.values()].some((entry) => JSON.stringify(entry.value).includes('"Old"'))).toBeFalse()
})

test('who asks after a write does not join the question asked before it', async () => {
  const { server, client } = await start({ fields: { leads: [text(501, 'Old')] } })
  const arrived = Promise.withResolvers<void>()
  const held = Promise.withResolvers<void>()
  let isFirst = true
  const amo = client({
    fetch: async (url, init) => {
      const answer = await server.fetch(url, init)
      const body = await answer.text()
      if (init.method === 'GET' && isFirst) {
        isFirst = false
        arrived.resolve()
        await held.promise
      }
      return new Response(body, { status: answer.status, headers: answer.headers })
    },
  })
  const older = amo.directory.fields('leads')
  await arrived.promise
  await amo.fields('leads').update(501, { name: 'New' })
  /* A question joined to the held one would never come back. */
  const newer = await amo.directory.fields('leads')
  expect(newer.find((field) => field.id === 501)?.name).toBe('New')
  held.resolve()
  await older
})

test('the answer of before a write serves a silent amo', async () => {
  const { server, client } = await start({ fields: { leads: [text(501, 'Old')] } })
  let isSilent = false
  const amo = client({
    fetch: (url, init) => (isSilent ? silence(init.signal) : server.fetch(url, init)),
  })
  await amo.directory.fields('leads')
  await amo.directory.forget('fields', 'leads')
  isSilent = true
  jest.useFakeTimers()
  const answer = amo.directory.fields('leads')
  await pass(2100)
  expect((await answer).find((field) => field.id === 501)?.name).toBe('Old')
})

/* Keeps what it is given, and can be told to refuse. */
function flaky(refuses: (operation: 'get' | 'set', key: string) => boolean): Cache {
  const rows = new Map<string, Cached>()
  return {
    get(key) {
      if (refuses('get', key)) throw new Error('table gone')
      return rows.get(key)
    },
    set(key, entry) {
      if (refuses('set', key)) throw new Error('locked')
      rows.set(key, entry)
    },
  }
}

test('a cache that cannot be read stops nothing', async () => {
  const { server, client } = await start({ leads: [{ id: 10 }], fields: { leads: [text(501)] } })
  const amo = client({ cache: flaky((operation) => operation === 'get') })
  await amo.leads.update(10, { fields: { 501: 'x' } })
  await amo.fields('leads').update(501, { name: 'B' })
  expect((await amo.directory.field('leads', 501))?.name).toBe('B')
  expect(server.world.leads.get(10)?.custom_fields_values?.[0]?.values[0]?.value).toBe('x')
})

test('a cache that cannot be written does not bring the old answer back', async () => {
  let isLocked = false
  const { server, client } = await start({ fields: { leads: [text(501, 'Old')] } })
  const amo = client({ cache: flaky((operation) => operation === 'set' && isLocked) })
  await amo.directory.fields('leads')
  isLocked = true
  await amo.fields('leads').update(501, { name: 'New' })
  expect((await amo.directory.field('leads', 501))?.name).toBe('New')
  const asked = server.requests.length
  expect((await amo.directory.field('leads', 501))?.name).toBe('New')
  expect(server.requests).toHaveLength(asked)
})

test('a write is known to the client that did it even if the cache never takes the note of it', async () => {
  const { client } = await start({ fields: { leads: [text(501, 'Old')] } })
  const amo = client({ cache: flaky((operation, key) => operation === 'set' && key.includes('forgotten')) })
  await amo.directory.fields('leads')
  await amo.fields('leads').update(501, { name: 'New' })
  expect((await amo.directory.field('leads', 501))?.name).toBe('New')
})

test('who cannot read the note of a write does not take its old answer for a new one', async () => {
  const rows = new Map<string, Cached>()
  let isBlind = false
  const shared = (blind: () => boolean): Cache => ({
    get(key) {
      if (blind() && key.includes('forgotten')) throw new Error('table gone')
      return rows.get(key)
    },
    set: (key, entry) => void rows.set(key, entry),
  })
  const { client } = await start({ fields: { leads: [text(501, 'Old')] } })
  const reader = client({ cache: shared(() => isBlind) })
  await reader.directory.fields('leads')
  await client({ cache: shared(() => false) })
    .fields('leads')
    .update(501, { name: 'New' })
  isBlind = true
  expect((await reader.directory.field('leads', 501))?.name).toBe('New')
})

test('those who share the cache hear of a write: of fields, lists, persons and all at once', async () => {
  const cache = createMemoryCache()
  const { server, client } = await start(
    {
      users: [{ id: 1, rights: { is_admin: true } }, { id: 77 }],
      catalogs: [{ id: 5, name: 'List' }],
      otherFields: { 'catalog:5': [text(601, 'Old')] },
      fields: { leads: [text(501, 'Old')] },
    },
    { cache },
  )
  const reader = client()
  await reader.directory.field('leads', 501)
  await reader.directory.field({ catalog: 5 }, 601)
  await reader.directory.person(77)
  const writer = client()
  await writer.fields('leads').update(501, { name: 'New' })
  expect((await reader.directory.field('leads', 501))?.name).toBe('New')
  await writer.users.deactivate([77])
  expect((await reader.directory.person(77))?.rights.is_active).toBeFalse()
  server.world.otherFields.get('catalog:5')![0]!.name = 'New'
  await writer.directory.forget()
  expect((await reader.directory.field({ catalog: 5 }, 601))?.name).toBe('New')
})

test('a directory shared by two keys does not say whose key it is; the account does', async () => {
  const cache = createMemoryCache()
  const { server, client } = await start({}, { cache })
  const as = (id: number) =>
    client({
      fetch: async (url, init) => {
        const answer = await server.fetch(url, init)
        return json({ ...((await answer.json()) as object), current_user_id: id }, answer.status)
      },
    })
  await as(7).directory.account()
  expect(await as(8).directory.account()).not.toHaveProperty('current_user_id')
  expect((await as(8).account.get()).current_user_id).toBe(8)
})

test('a widget takes settings as an object alone', async () => {
  const { server, amo } = await start({ widgets: [{ code: 'mail' }] })
  // @ts-expect-error: amo installs on a list as well
  expect((await refusalOf(amo.widgets.install('mail', ['a']))).kind).toBe('invalid')
  expect(server.requests).toHaveLength(0)
})
