import { afterEach, expect, jest, test } from 'bun:test'

import type { AmoFetch } from '../src/index.ts'
import { hostOf } from '../src/private/hosts.ts'
import { createPrivate } from '../src/private/index.ts'
import type { MergeReceipt } from '../src/private/index.ts'
import { momentReader } from '../src/private/moments.ts'
import { type AmoServer, startAmo, type StartOptions } from '../src/test/index.ts'
import { addLink } from '../src/test/world.ts'
import { clientOf, flush, refusalOf } from './support.ts'

/* THE SAFEGUARDS OF `/private`: what keeps a write from being half told, a changed answer from passing for an empty one. */

const servers: AmoServer[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

type Bend = (fetch: AmoFetch) => AmoFetch

async function start(seed: StartOptions = {}, bend?: Bend) {
  const server = await startAmo(seed)
  servers.push(server)
  const amo = clientOf({ fetch: bend ? bend(server.fetch) : server.fetch })
  return { server, amo, own: createPrivate(amo.with({ attempts: 1 })) }
}

/** Answers `made()` in amo's place to the requests of this method and address; `after` of them go through first. */
const instead =
  (method: string, part: string, made: () => Response, after = 0): Bend =>
  (fetch) => {
    let passed = 0
    return async (url, init) => {
      if (init.method !== method || !url.includes(part)) return fetch(url, init)
      passed += 1
      return passed > after ? made() : fetch(url, init)
    }
  }

/** The answer as amo gave it, rewritten; the caller says what he takes it for. */
const rewritten =
  <T>(part: string, rewrite: (body: T) => unknown): Bend =>
  (fetch) =>
  async (url, init) => {
    const response = await fetch(url, init)
    if (!url.includes(part) || response.status === 204) return response
    return Response.json(rewrite((await response.json()) as T), { status: response.status })
  }

interface JobAnswer {
  response: { multiactions: { status: { data: { status: number; total: number; processed_count: number }[] } } }
}
interface CalendarAnswer {
  response: { items: { date: string; params: { main_user: { id: number } } }[]; count_by_days: unknown }
}

const broken = () => new Response('{"title":"x","status":500}', { status: 500 })

const PIPELINE = {
  id: 100,
  is_main: true,
  _embedded: {
    statuses: [
      { id: 101, type: 1, name: 'Incoming' },
      { id: 102, name: 'First' },
      { id: 103, name: 'Second' },
    ],
  },
}
const SEED: StartOptions = {
  users: [
    { id: 1, name: 'Admin', rights: { is_admin: true } },
    { id: 2, name: 'Other' },
  ],
  pipelines: [PIPELINE],
  lossReasons: [{ id: 800, name: 'Dear' }],
  fields: {
    contacts: [{ id: 601, name: 'Position', type: 'text' }],
    leads: [{ id: 500, name: 'Note', type: 'text' }],
  },
  contacts: [
    { id: 1, name: 'Ann Lee', first_name: 'Ann', last_name: 'Lee', created_at: 1_600_000_000 },
    {
      id: 2,
      name: 'Bob Ray',
      first_name: 'Bob',
      last_name: 'Ray',
      created_at: 1_500_000_000,
      custom_fields_values: [{ field_id: 601, values: [{ value: 'boss' }] }] as never,
      _embedded: { tags: [{ id: 72, name: 'b' }] },
    },
  ],
  companies: [{ id: 30, name: 'Firm' }],
  leads: [
    { id: 10, name: 'A', pipeline_id: 100, status_id: 102, price: 100 },
    { id: 11, name: 'B', pipeline_id: 100, status_id: 103, price: 0, responsible_user_id: 2 },
    { id: 12, name: 'In', pipeline_id: 100, status_id: 101 },
  ],
}
const writes = (server: AmoServer) =>
  server.requests.filter((request) => request.method !== 'GET' && request.path.startsWith('/api/v4/'))

test('a merge gives its receipt before it writes back, and nothing that fails after is told as nothing written', async () => {
  const { server, own } = await start(SEED, instead('PATCH', '/api/v4/contacts/1', broken))
  let receipt: MergeReceipt | undefined
  const merging = own.duplicates.merge('contacts', [1, 2], {
    prefer: { name: 2 },
    onMerged: (given) => {
      receipt = given
      expect(writes(server)).toEqual([])
    },
  })
  expect(await refusalOf(merging)).toMatchObject({ kind: 'unknown_outcome' })
  expect(receipt).toMatchObject({ id: 1, merged: [2], before: [{ first_name: 'Ann' }, { first_name: 'Bob' }] })
  const gone = await start(SEED, instead('GET', 'multiactions/status', broken))
  expect(await refusalOf(gone.own.duplicates.merge('contacts', [1, 2]))).toMatchObject({ kind: 'unknown_outcome' })
})

test('a read that fails after amo has merged, or unmerged, is not told as nothing written', async () => {
  const early = await start(SEED, instead('GET', '/api/v4/contacts?', broken, 1))
  expect(await refusalOf(early.own.duplicates.merge('contacts', [1, 2]))).toMatchObject({ kind: 'unknown_outcome' })
  let isUndone = false
  const down: Bend = (fetch) => async (url, init) => {
    isUndone ||= url.includes('double/unmerge')
    return isUndone && init.method === 'GET' && url.includes('/api/v4/contacts?') ? broken() : fetch(url, init)
  }
  const { own } = await start(SEED, down)
  const receipt = await own.duplicates.merge('contacts', [1, 2])
  expect(await refusalOf(own.duplicates.undo(receipt))).toMatchObject({ kind: 'unknown_outcome' })
})

test('an undoing that has failed in the middle is called again, and later writes stay and are named', async () => {
  let isDown = false
  const down: Bend = (fetch) => async (url, init) =>
    isDown && init.method === 'PATCH' && url.includes('/api/v4/') ? broken() : fetch(url, init)
  const { server, amo, own } = await start(SEED, down)
  const receipt = await own.duplicates.merge('contacts', [1, 2], { prefer: { name: 2 } })
  expect(server.world.contacts.get(1)).toMatchObject({ name: 'Bob Ray', first_name: 'Bob', last_name: 'Ray' })
  await amo.contacts.update(1, { responsible_user_id: 2, tags: { add: ['new'] } })
  isDown = true
  expect(await refusalOf(own.duplicates.undo(receipt))).toMatchObject({ kind: 'unknown_outcome' })
  isDown = false
  const told = await own.duplicates.undo(receipt)
  expect(server.world.contacts.get(1)).toMatchObject({ name: 'Ann Lee', first_name: 'Ann', responsible_user_id: 2 })
  expect(server.world.contacts.get(1)!._embedded.tags.map((tag) => tag.name)).toEqual(['new'])
  expect(server.world.contacts.get(2)!.is_deleted).toBeFalse()
  expect(told.changed.toSorted()).toEqual(['responsible_user_id', 'tags'])
  const again = await own.duplicates.merge('contacts', [1, 2])
  server.world.contacts.get(1)!.responsible_user_id = 1
  expect((await own.duplicates.undo(again)).changed).toEqual(['responsible_user_id'])
})

test('a card with a masked value and a deal among the incoming requests are not merged', async () => {
  interface Cards {
    _embedded: { contacts: { custom_fields_values?: { is_masked: boolean }[] | null }[] }
  }
  const masked = rewritten('/api/v4/contacts?', (body: Cards) => {
    for (const card of body._embedded.contacts)
      for (const field of card.custom_fields_values ?? []) field.is_masked = true
    return body
  })
  const hidden = await start(SEED, masked)
  expect(await refusalOf(hidden.own.duplicates.merge('contacts', [1, 2]))).toMatchObject({
    faults: [{ code: 'masked' }],
  })
  const { server, own } = await start(SEED)
  expect(await refusalOf(own.duplicates.merge('leads', [10, 12]))).toMatchObject({ faults: [{ code: 'incoming' }] })
  expect([...hidden.server.requests, ...server.requests].filter((one) => one.path.endsWith('/save'))).toEqual([])
})

test('the form of a merge keeps what it can by itself: nothing is written after, the named card’s moment stands', async () => {
  const { server, own } = await start(SEED)
  await own.duplicates.merge('contacts', [1, 2], { prefer: { created_at: 2 } })
  expect(writes(server)).toEqual([])
  expect(server.world.contacts.get(1)!.created_at).toBe(1_500_000_000)
  await own.duplicates.merge('leads', [10, 11], { prefer: { status: 11, price: 11 } })
  expect(writes(server)).toEqual([])
  expect(server.world.leads.get(10)).toMatchObject({ status_id: 103, price: 0 })
})

test('files past a page are in the receipt', async () => {
  const files = Array.from({ length: 300 }, (_, index) => ({
    uuid: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    name: `${index}.txt`,
    cards: [{ entity: 'contacts' as const, id: 2 }],
  }))
  const { server, own } = await start({ ...SEED, drive: { files } })
  const receipt = await own.duplicates.merge('contacts', [1, 2])
  expect(receipt.before[1]!.files).toHaveLength(300)
  await own.duplicates.undo(receipt)
  expect(server.world.drive.ties.filter((tie) => tie.entity_id === 2)).toHaveLength(300)
})

test('a merge amo calls failed, and a mail that was never sent, are told as such', async () => {
  const failed = rewritten('multiactions/status', (body: JobAnswer) => {
    Object.assign(body.response.multiactions.status.data[0]!, { status: 4, processed_count: 0 })
    return body
  })
  const { own } = await start(SEED, failed)
  expect(await refusalOf(own.duplicates.merge('contacts', [1, 2]))).toMatchObject({ kind: 'invalid' })
  const unsent = await start(
    {},
    rewritten<unknown>('chat_send', () => ({ response: { status: 'fail' } })),
  )
  expect(await refusalOf(unsent.own.chats.sendToLeads([1], 'x'))).toMatchObject({ faults: [{ code: 'not_sent' }] })
})

test('the feed of a card is read to its older pages', async () => {
  const older: Bend = (fetch) => async (url, init) => {
    if (!url.includes('events_timeline')) return fetch(url, init)
    if (url.includes('page=2')) return fetch(url.replace('page=2', ''), init)
    return Response.json({ _embedded: { items: [] }, _links: { prev: { href: `${new URL(url).pathname}?page=2` } } })
  }
  const { own } = await start(SEED, older)
  const receipt = await own.duplicates.merge('contacts', [1, 2])
  expect(receipt.hash).toBeString()
  expect(await own.duplicates.history('contacts', 1)).toHaveLength(1)
})

test('a removal whose reading back fails, or whose second part fails, is not known to be nothing', async () => {
  const many: StartOptions = { leads: Array.from({ length: 150 }, (_, index) => ({ id: index + 1 })) }
  const ids = many.leads!.map((lead) => lead.id!)
  const lost = await start(many, instead('GET', '/api/v4/leads?', broken, 1))
  expect(await refusalOf(lost.own.remove('leads', [1]))).toMatchObject({ kind: 'unknown_outcome' })
  const second = await start(
    many,
    instead('POST', 'multiple/delete', () => new Response('', { status: 429 }), 1),
  )
  expect(await refusalOf(second.own.remove('leads', ids))).toMatchObject({ kind: 'unknown_outcome' })
  const accepted = await start(
    {},
    instead('DELETE', '/ajax/v3/tags', () => new Response(null, { status: 202 })),
  )
  expect((await refusalOf(accepted.own.remove('tags', [5]))).kind).toBe('unknown_outcome')
  for (const id of [Number.NaN, 0, -1]) {
    expect((await refusalOf(accepted.own.remove('tags', [id]))).kind).toBe('invalid')
  }
  const garbled = rewritten('/api/v4/leads?', (body: { _embedded: { leads: { id: unknown }[] } }) => {
    body._embedded.leads[0]!.id = 'x'
    return body
  })
  const odd = await start(many, garbled)
  expect(await refusalOf(odd.own.remove('leads', [1]))).toMatchObject({ kind: 'unavailable' })
  const whole = await start(many)
  expect(await whole.own.remove('leads', [...ids, ...ids])).toEqual([])
  expect(whole.server.requests.filter((one) => one.path.includes('delete'))).toHaveLength(2)
})

test('the other writes of several steps are not told by their last step', async () => {
  const seed: StartOptions = {
    ...SEED,
    tasks: [{ id: 40, entity_id: 10, entity_type: 'leads', text: 'Call' }],
    widgets: [{ code: 'w' }],
  }
  const read = await start(seed, instead('GET', '/api/v4/tasks', broken))
  expect((await refusalOf(read.own.tasks.close([40]))).kind).toBe('unknown_outcome')
  let isDown = false
  const down: Bend = (fetch) => async (url, init) => {
    const sent = (init.body as URLSearchParams | string | undefined)?.toString() ?? ''
    if (isDown && sent.includes('%5Bupdate%5D')) return new Response('', { status: 429 })
    return fetch(url, init)
  }
  const { own } = await start(seed, down)
  await own.tabs.rename('leads', 'w', 'One')
  isDown = true
  expect((await refusalOf(own.tabs.rename('leads', 'w', 'Two'))).kind).toBe('unknown_outcome')
})

test('a job that has done nothing to cards that are there tells every one of them', async () => {
  const idle: Bend = (fetch) => async (url, init) => {
    if (url.includes('multiactions/set'))
      return Response.json({ response: { multiactions: { set: { errors: [], data: [{ job_id: 7 }] } } } })
    if (!url.includes('multiactions/status')) return fetch(url, init)
    const job = { job_id: 7, status: 3, total: 1, processed_count: 1 }
    return Response.json({ response: { multiactions: { status: { data: [job] } } } })
  }
  const { own } = await start(SEED, idle)
  const jobs = [
    await own.jobs.stage([10], { pipeline_id: 100, status_id: 103 }),
    await own.jobs.responsible('leads', [10], 2),
    await own.jobs.tags('leads', [10], { add: ['x'] }),
    await own.jobs.fields('leads', [10], { 500: 'x' }),
    await own.jobs.remove('leads', [10]),
  ]
  for (const job of jobs) expect((await job!.wait()).unchanged).toEqual([10])
})

test('a job takes no card of another kind, no reason without a loss, and checks the reason it was given', async () => {
  const { server, own } = await start(SEED)
  expect(await own.jobs.remove('contacts', [30])).toBeNull()
  const given = await own.jobs.responsible('contacts', [1, 30], 2)
  expect((await given!.wait()).unchanged).toEqual([30])
  expect(server.world.companies.get(30)!.responsible_user_id).toBe(1)
  const to = { pipeline_id: 100, status_id: 103, loss_reason_id: 800 }
  expect((await refusalOf(own.jobs.stage([10], to))).kind).toBe('invalid')
  const lost = await own.jobs.stage([10], { pipeline_id: 100, status_id: 143, loss_reason_id: 999 })
  expect((await lost!.wait()).unchanged).toEqual([10])
})

test('a job by a filter needs a condition the official list can check, and one amo obeys', async () => {
  const { server, own } = await start(SEED)
  for (const filter of [{}, { tags: [72] }]) {
    expect((await refusalOf(own.jobs.remove('leads', { filter }))).kind).toBe('invalid')
  }
  expect((await refusalOf(own.jobs.remove('leads', { filter: { responsible_user_id: 0 } }))).kind).toBe('invalid')
  expect((await refusalOf(own.jobs.remove('leads', { filter: { responsible_user_id: 9 } }))).kind).toBe('not_found')
  const stranger = { statuses: [{ pipeline_id: 100, status_id: 999 }] }
  expect((await refusalOf(own.jobs.remove('leads', { filter: stranger }))).kind).toBe('not_found')
  const stage = { statuses: [{ pipeline_id: 100, status_id: 102 }] }
  const deaf = await start(
    SEED,
    rewritten<unknown>('only_count', () => ({ count: 3 })),
  )
  expect(await refusalOf(deaf.own.jobs.remove('leads', { filter: stage }))).toMatchObject({
    faults: [{ code: 'not_obeyed' }],
  })
  const wider = await start(
    SEED,
    rewritten('multiactions/status', (body: JobAnswer) => {
      body.response.multiactions.status.data[0]!.total = 3
      return body
    }),
  )
  const job = await wider.own.jobs.tags('leads', { filter: stage }, { add: ['x'] })
  expect(await refusalOf(job!.wait())).toMatchObject({ faults: [{ code: 'more_than_asked' }] })
  expect(server.requests.filter((one) => one.path.includes('multiactions'))).toEqual([])
})

test('a job amo calls failed with cards done is not «nothing»; an unknown job is not waited for', async () => {
  const half = rewritten('multiactions/status', (body: JobAnswer) => {
    const [job] = body.response.multiactions.status.data
    /* Only of a job that is over: its cards are done by then. */
    if (job!.status === 3) Object.assign(job!, { status: 4, processed_count: 1 })
    return body
  })
  const { own } = await start(SEED, half)
  const job = await own.jobs.tags('leads', [10, 11], { add: ['x'] })
  expect((await refusalOf(job!.wait())).kind).toBe('unknown_outcome')
})

test('a wait that is given up in the middle of a pause ends at once', async () => {
  const set = { errors: [], data: [{ job_id: 7 }] }
  const queued = { job_id: 7, status: 1, total: 1, processed_count: 0 }
  let asked = 0
  const amo = clientOf({
    fetch: async (url) => {
      if (url.includes('multiactions/set')) return Response.json({ response: { multiactions: { set } } })
      asked += 1
      return Response.json({ response: { multiactions: { status: { data: [queued] } } } })
    },
  })
  const stop = new AbortController()
  const job = await createPrivate(amo.with({ signal: stop.signal })).jobs.tags('leads', [10], { add: ['x'] })
  jest.useFakeTimers()
  try {
    let told: unknown
    void job!.wait().catch((error: unknown) => {
      told = error
    })
    await flush()
    expect(asked).toBe(1)
    stop.abort(new Error('stop'))
    /* The clock does not move: only the signal can end the pause. */
    await flush()
    expect(told).toMatchObject({ kind: 'unknown_outcome' })
  } finally {
    jest.useRealTimers()
  }
})

test('batches are cut as amo takes them', async () => {
  const leads = Array.from({ length: 150 }, (_, index) => ({ id: index + 1, pipeline_id: 100, status_id: 101 }))
  const unsorted = leads.map(({ id }) => ({ uid: `u${id}`, _embedded: { leads: [{ id }] } }))
  const tasks = Array.from({ length: 150 }, (_, index) => ({ id: index + 1000, text: 'x' }))
  const { server, own } = await start({ ...SEED, leads, unsorted, tasks })
  const ids = leads.map((lead) => lead.id)
  expect(await own.unsorted.decline(ids)).toHaveLength(150)
  expect(await own.tasks.close(tasks.map((task) => task.id))).toEqual([])
  const sent = (part: string) => server.requests.filter((one) => one.path.includes(part)).length
  expect([sent('unsorted/decline'), sent('multiple/close')]).toEqual([2, 2])
})

const NOON = Date.parse('2027-01-01T09:00:00Z') / 1000

test('a calendar that answers another day, other people or without its count is a failure', async () => {
  const seed: StartOptions = { ...SEED, tasks: [{ id: 40, text: 'x', complete_till: NOON }] }
  const read = async (bend: Bend, options = {}) => {
    const { own } = await start(seed, bend)
    return refusalOf(
      (async () => {
        for await (const day of own.tasks.calendar({ from: '2027-01-01', ...options })) expect(day).toBeDefined()
      })(),
    )
  }
  const other = rewritten('calendar/day', (body: CalendarAnswer) => {
    body.response.items[0]!.date = '06.01.2027 12:00'
    return body
  })
  expect(await read(other)).toMatchObject({ faults: [{ code: 'filter_ignored' }] })
  const somebody = rewritten('calendar/day', (body: CalendarAnswer) => {
    body.response.items[0]!.params.main_user.id = 2
    return body
  })
  expect(await read(somebody, { responsible_user_id: 1 })).toMatchObject({ faults: [{ code: 'filter_ignored' }] })
  const uncounted = rewritten('calendar/day', (body: CalendarAnswer) => ({
    response: { ...body.response, count_by_days: [] },
  }))
  expect(await read(uncounted)).toMatchObject({ faults: [{ code: 'cut' }] })
  const { own } = await start(seed)
  const back = (async () => {
    for await (const day of own.tasks.calendar({ from: '2027-01-02', to: '2027-01-01' })) expect(day).toBeUndefined()
  })()
  expect((await refusalOf(back)).kind).toBe('invalid')
})

test('moments are read in the account’s zone across the change of the clock, and by a clock of twelve hours', () => {
  const vilnius = momentReader('d.m.Y H:i', 'Europe/Vilnius')
  expect(vilnius('28.03.2027 04:00')).toBe(Date.parse('2027-03-28T01:00:00Z') / 1000)
  /* The same hour in UTC stands past the change of the clock, the moment sought before it. */
  expect(vilnius('28.03.2027 02:30')).toBe(Date.parse('2027-03-28T00:30:00Z') / 1000)
  const york = momentReader('m/d/Y h:i A', 'America/New_York')
  expect(york('01/01/2027 12:30 PM')).toBe(Date.parse('2027-01-01T17:30:00Z') / 1000)
  expect(york('01/01/2027 12:30 AM')).toBe(Date.parse('2027-01-01T05:30:00Z') / 1000)
  expect(hostOf('https://x.kommo.com', 'amomail')).toBe('https://amomail.kommo.com')
  expect(hostOf('https://x.amocrm.ru', 'amojo')).toBe('https://amojo.amocrm.ru')
})

test('mail that stops short, refuses without amo’s words or is gone', async () => {
  const letters = Array.from({ length: 150 }, (_, id) => ({ id, sent: false }))
  const seed: StartOptions = { mail: { 1: { messages: letters } } }
  const short = await start(
    seed,
    instead('GET', '/threads/', () => new Response(null, { status: 204 }), 1),
  )
  expect(await refusalOf(short.own.mail.thread(1))).toMatchObject({ faults: [{ code: 'incomplete' }] })
  const page = await start(
    seed,
    instead('GET', '/threads/', () => new Response('<html></html>', { status: 403 })),
  )
  expect((await refusalOf(page.own.mail.thread(1))).kind).not.toBe('invalid')
  const gone = await start(
    seed,
    instead('GET', '/threads/', () => new Response('{"message":"x"}', { status: 410 })),
  )
  expect(await gone.own.mail.thread(1)).toEqual({ state: 'gone' })
})

const CHAT = '00000000-0000-4000-8000-00000000c001'
const chatOf = (count: number): StartOptions => ({
  channel: { id: 'c', secret: 's' },
  contacts: [{ id: 20 }],
  talks: [{ talk_id: 5, chat_id: CHAT, contact_id: 20 }],
  talkMessages: Array.from({ length: count }, (_, index) => ({
    talk_id: 5,
    id: `m${index}`,
    text: `m${index}`,
    created_at: index + 1,
  })),
})

test('a token of the chats that is refused twice is not told as a dead key', async () => {
  const refused = () => new Response('{"status":401}', { status: 401 })
  const { own } = await start(chatOf(1), instead('GET', '/v1/chats/', refused))
  expect(await refusalOf(own.chats.messages(CHAT).next())).toMatchObject({ kind: 'forbidden' })
})

test('what changed in shape is loud: found but not told, a card’s unknown place, a tab’s unknown refusal', async () => {
  const found = rewritten('elements/list', (body: { response: object }) => ({
    response: { ...body.response, items: [] },
  }))
  const { own } = await start(SEED, found)
  expect((await refusalOf(own.search('A'))).kind).toBe('unavailable')
  interface Tile {
    _embedded: { items: { settings: { tile: { positions: object[] } } } }
  }
  const place = rewritten('settings/tile', (body: Tile) => {
    body._embedded.items.settings.tile.positions[0] = { entity_type: 9, field_name: 'name' }
    return body
  })
  const card = await start(SEED, place)
  expect((await refusalOf(card.own.cardLook.get(100))).kind).toBe('unavailable')
  const odd = rewritten('linked_types/set', (body: { response: { linked_types: { delete: { errors: object } } } }) => {
    body.response.linked_types.delete.errors = { 2: { code: 500 } }
    return body
  })
  const tabs = await start(SEED, odd)
  expect((await refusalOf(tabs.own.tabs.unlink('leads', 3))).kind).toBe('invalid')
  const plain = await start(SEED)
  expect(await refusalOf(plain.own.taskTypes.remove([1]))).toMatchObject({ faults: [{ code: 'system_kind' }] })
  expect(await plain.own.restore('contacts', [30])).toBe(0)
  expect(plain.server.requests.filter((one) => one.path.startsWith('/ajax/restore'))).toEqual([])
})

const FILE = '00000000-0000-4000-8000-00000000f001'

/* The two contacts with all that a card can hold, so that there is something to write back. */
const RICH: StartOptions = {
  ...SEED,
  catalogs: [{ id: 700, name: 'Goods', type: 'products' }],
  catalogElements: [
    { id: 710, catalog_id: 700, name: 'Pen' },
    { id: 711, catalog_id: 700, name: 'Cup' },
  ],
  elementLinks: [
    { entity_type: 'contacts', entity_id: 1, element_id: 710, catalog_id: 700, quantity: 2 },
    { entity_type: 'contacts', entity_id: 2, element_id: 711, catalog_id: 700, quantity: 3 },
  ],
  links: [{ entity_type: 'leads', entity_id: 11, to_entity_type: 'contacts', to_entity_id: 2 }],
  drive: { files: [{ uuid: FILE, name: 'a.pdf', cards: [{ entity: 'contacts', id: 2 }] }] },
}

test('a field amo counts itself is neither in the receipt nor written back', async () => {
  interface Cards {
    _embedded: { contacts: { custom_fields_values: { is_computed?: boolean; values: object[] }[] | null }[] }
  }
  let reads = 0
  const counted = rewritten('/api/v4/contacts?', (body: Cards) => {
    reads += 1
    for (const card of body._embedded.contacts)
      for (const field of card.custom_fields_values ?? [])
        Object.assign(field, { is_computed: true, values: [{ value: `counted ${reads}` }] })
    return body
  })
  const { server, own } = await start(SEED, counted)
  const receipt = await own.duplicates.merge('contacts', [1, 2])
  expect(receipt.before.map((card) => card.fields)).toEqual([[], []])
  expect(writes(server)).toEqual([])
})

const keyOf = (scopes: string[]) => `x.${Buffer.from(JSON.stringify({ scopes })).toString('base64url')}.y`

/** One account and two keys: with the right `files` and without. */
async function twoKeys() {
  const server = await startAmo(RICH)
  servers.push(server)
  const own = (scopes: string[]) =>
    createPrivate(clientOf({ fetch: server.fetch, tokens: { get: () => keyOf(scopes) } }))
  const tied = () => server.world.drive.ties.map((tie) => tie.entity_id)
  const written = () => server.requests.filter((one) => one.path.endsWith('/files') && one.method !== 'GET')
  return { full: own(['crm', 'files']), held: own(['crm']), tied, written }
}

test('a key without the right `files` merges and undoes past them, also when the right comes or goes between', async () => {
  const without = await twoKeys()
  const receipt = await without.held.duplicates.merge('contacts', [1, 2])
  /* `null`: not looked after, which is not «no files». */
  expect([...receipt.before, receipt.expected].map((card) => card.files)).toEqual([null, null, null])
  expect(await without.held.duplicates.undo(receipt)).toEqual({ changed: [] })
  expect(without.written()).toEqual([])
  /* The right given since: what was not looked after is still left alone. */
  const given = await twoKeys()
  await given.full.duplicates.undo(await given.held.duplicates.merge('contacts', [1, 2]))
  expect(given.written()).toEqual([])
  /* The right taken since: the rest is put back all the same. */
  const taken = await twoKeys()
  const whole = await taken.full.duplicates.merge('contacts', [1, 2])
  expect(await taken.held.duplicates.undo(whole)).toEqual({ changed: [] })
  expect(taken.tied()).toEqual([])
})

test('another refusal of a card’s files stops the merge before it', async () => {
  const refused = () => new Response('{"detail":"Forbidden"}', { status: 403 })
  const { server, own } = await start(RICH, instead('GET', '/files', refused))
  expect((await refusalOf(own.duplicates.merge('contacts', [1, 2]))).kind).toBe('forbidden')
  expect(server.requests.filter((one) => one.path.endsWith('/save'))).toEqual([])
})

test('what is read and cannot be written is left out of what is written back', async () => {
  const seed: StartOptions = {
    ...SEED,
    fields: {
      contacts: [
        { id: 603, name: 'Doc', type: 'file' },
        { id: 604, name: 'Firm', type: 'legal_entity' },
      ],
    },
    contacts: [
      {
        id: 1,
        name: 'Ann',
        custom_fields_values: [
          { field_id: 603, values: [{ value: { file_uuid: FILE } }] },
          { field_id: 604, values: [{ value: { name: 'Firm', vat_id: '1' } }] },
        ] as never,
      },
      { id: 2, name: 'Bob' },
    ],
    drive: { files: [{ uuid: FILE, name: 'a.pdf' }] },
  }
  /* amo's form leaves a file out by itself; here the legal entity goes out of it too. */
  const unnamed = rewritten('/info/', (body: { response: { controls: Record<string, unknown> } }) => {
    delete body.response.controls.cfv_604
    return body
  })
  const { server, own } = await start(seed, unnamed)
  await own.duplicates.merge('contacts', [1, 2])
  const [patch] = writes(server)
  expect(JSON.stringify(patch!.body)).not.toMatch(/null|is_deleted/u)
  expect(server.world.contacts.get(1)!.custom_fields_values!.map((field) => field.field_id)).toEqual([603, 604])
})

test('an undoing takes off all that amo’s undoing leaves of the merged card on the kept one', async () => {
  let server: AmoServer | undefined
  let isUndoing = false
  let isLeft = false
  /* What the merge gave the kept card, and amo's undoing has not taken back. */
  const leave = (): void => {
    const { world } = server!
    const kept = world.contacts.get(1)!
    addLink(world, { type: 'contacts', id: 1 }, { type: 'leads', id: 11 })
    kept._embedded.tags.push({ id: 72, name: 'b' })
    const position = {
      field_id: 601,
      field_name: 'Position',
      field_code: null,
      field_type: 'text' as const,
      is_masked: false,
    }
    kept.custom_fields_values = [{ ...position, values: [{ value: 'boss' }] }]
    world.elementLinks.find((tie) => tie.entity_id === 1 && tie.element_id === 710)!.quantity = 5
    world.elementLinks.push({ entity_type: 'contacts', entity_id: 1, element_id: 711, catalog_id: 700, quantity: 3 })
    world.drive.ties.push({ entity: 'contacts', entity_id: 1, file_uuid: FILE, id: 999 })
  }
  const leaving: Bend = (fetch) => async (url, init) => {
    isUndoing ||= url.includes('double/unmerge')
    if (isUndoing && !isLeft && init.method === 'GET' && url.includes('/api/v4/contacts?')) {
      isLeft = true
      leave()
    }
    return fetch(url, init)
  }
  const started = await start(RICH, leaving)
  server = started.server
  const receipt = await started.own.duplicates.merge('contacts', [1, 2])
  expect(await started.own.duplicates.undo(receipt)).toEqual({ changed: [] })
  const { world } = server
  const kept = world.contacts.get(1)!
  expect(kept._embedded.tags).toEqual([])
  expect(kept.custom_fields_values).toBeNull()
  expect(world.links.map((link) => [link.entity_id, link.to_entity_id])).toEqual([[11, 2]])
  const goods = world.elementLinks.map((tie) => [tie.entity_id, tie.element_id, tie.quantity])
  expect(goods.toSorted(([a], [b]) => a! - b!)).toEqual([
    [1, 710, 2],
    [2, 711, 3],
  ])
  expect(world.drive.ties.map((tie) => tie.entity_id)).toEqual([2])
})

test('a merge whose feed cannot be read gives its receipt all the same, and undoing looks the merge up then', async () => {
  let isDown = true
  const down: Bend = (fetch) => async (url, init) =>
    isDown && url.includes('events_timeline') ? broken() : fetch(url, init)
  const { server, own } = await start(SEED, down)
  const receipt = await own.duplicates.merge('contacts', [1, 2])
  expect(receipt.hash).toBeUndefined()
  isDown = false
  await own.duplicates.undo(receipt)
  expect(server.world.contacts.get(2)!.is_deleted).toBeFalse()
})

test('a contact nobody holds does not give its nobody to the kept card', async () => {
  const contacts = [
    { id: 1, name: 'Ann', responsible_user_id: 0 },
    { id: 2, name: 'Bob', responsible_user_id: 2 },
  ]
  const { server, own } = await start({ ...SEED, contacts })
  await own.duplicates.merge('contacts', [1, 2])
  expect(server.world.contacts.get(1)!.responsible_user_id).toBe(2)
  expect(writes(server)).toEqual([])
})

test('an archiving whose answer is lost stays unknown when the pipeline cannot be asked for either', async () => {
  let isDown = false
  const down: Bend = (fetch) => async (url, init) => {
    if (init.method === 'PATCH') {
      isDown = true
      return broken()
    }
    /* A refusal that is not asked twice. */
    return isDown ? new Response('{"title":"Payment Required","status":402}', { status: 402 }) : fetch(url, init)
  }
  const { own } = await start(SEED, down)
  expect(await refusalOf(own.pipelines.archive(100))).toMatchObject({
    kind: 'unknown_outcome',
    operation: 'PATCH /ajax/leads/pipelines/{id}',
  })
})

test('a setting amo has not kept is not taken for done', async () => {
  const unkept = rewritten('/ajax/leads/pipelines/', (body: object) => ({ ...body, is_archive: false }))
  const second = { id: 200, _embedded: { statuses: [{ id: 201, name: 'Only' }] } }
  const archive = await start({ pipelines: [PIPELINE, second] }, unkept)
  expect((await refusalOf(archive.own.pipelines.archive(200))).kind).toBe('unknown_outcome')
  const left = () => Response.json({ status: 'OK', data: { key_1005: { id: 1005 } } })
  const kinds = await start({}, instead('POST', '/ajax/tasks/types', left))
  expect(await refusalOf(kinds.own.taskTypes.remove([1005]))).toMatchObject({
    kind: 'unknown_outcome',
    faults: [{ path: '1005', code: 'not_removed' }],
  })
  const faulty = () => Response.json({ _embedded: { items: { errors: [{ code: 1 }] } } }, { status: 202 })
  const card = await start(SEED, instead('POST', 'settings/tile', faulty))
  const look = { show_avatar: true, show_last_message: true, positions: [] }
  expect((await refusalOf(card.own.cardLook.set(100, look))).kind).toBe('unknown_outcome')
})

test('a removal is judged by what is there afterwards, and takes only the cards named', async () => {
  const seed: StartOptions = { leads: [{ id: 1 }, { id: 2 }] }
  const lost = await start(seed)
  lost.server.trap('lost_answer', { on: 'POST /ajax/leads/multiple/delete' })
  expect(await lost.own.remove('leads', [1])).toEqual([])
  const silent = await start(seed)
  silent.server.trap('no_answer', { on: 'POST /ajax/leads/multiple/delete' })
  expect((await refusalOf(silent.own.remove('leads', [1]))).kind).toBe('unknown_outcome')
  /* A list that passes over `filter[id][]` gives every deal there is. */
  const deaf: Bend = (fetch) => (url, init) => {
    const asked = new URL(url)
    if (init.method === 'GET') asked.searchParams.delete('filter[id][]')
    return fetch(asked.href, init)
  }
  const wide = await start(seed, deaf)
  /* Gone, and nothing tells it: the list after holds strangers alone. */
  expect((await refusalOf(wide.own.remove('leads', [1]))).kind).toBe('unknown_outcome')
  expect([1, 2].map((id) => wide.server.world.leads.get(id)!.is_deleted)).toEqual([true, false])
})

test('a refusal inside a 200 keeps the id; an answer about a note that says neither is not taken for done', async () => {
  const errors = { 61: { code: 403 } }
  const refused = () => Response.json({ response: { catalog_elements: { delete: { catalog_elements: [], errors } } } })
  const elements = await start({}, instead('POST', 'catalog_elements/set', refused))
  expect(await elements.own.remove('catalog_elements', [61])).toEqual([61])
  const odd = await start(
    {},
    instead('POST', 'notes/edit2', () => Response.json({ status: 'fail' })),
  )
  expect((await refusalOf(odd.own.remove('notes', [50]))).kind).toBe('unknown_outcome')
})

test('a job is not started by a word nobody knows, a bad id or a list of nobody', async () => {
  const { server, own } = await start(SEED)
  const stage = { pipeline_id: 100, status_id: 102 }
  const refused = [
    own.jobs.remove('leads', { filter: { statuses: [stage], tag: [72] } as never }),
    own.jobs.stage([10], { ...stage, closeTasks: true } as never),
    own.jobs.tags('leads', [10], { ad: ['x'] } as never),
    own.jobs.remove('leads', [10, Number.NaN]),
  ]
  for (const refusal of await Promise.all(refused.map(refusalOf))) expect(refusal.kind).toBe('invalid')
  expect(await own.jobs.remove('leads', { filter: { statuses: [stage], responsible_user_id: [] } })).toBeNull()
  const days = []
  for await (const day of own.tasks.calendar({ from: '2027-01-01', responsible_user_id: [] })) days.push(day)
  expect(days).toEqual([])
  expect(server.requests).toEqual([])
})

test('a job amo refuses behind a 200, forgets, or fails by a filter is told for what it is', async () => {
  const no = () => Response.json({ response: { multiactions: { set: { errors: [{ code: 298 }], data: [] } } } })
  const refused = await start(SEED, instead('POST', 'multiactions/set', no))
  expect(await refusalOf(refused.own.jobs.tags('leads', [10], { add: ['x'] }))).toMatchObject({
    kind: 'invalid',
    faults: [{ code: 'error_298' }],
  })
  const unknown = () => Response.json({ response: { multiactions: { status: { errors: [{ code: 204 }] } } } })
  const forgot = await start(SEED, instead('GET', 'multiactions/status', unknown))
  const job = await forgot.own.jobs.tags('leads', [10], { add: ['x'] })
  expect(await refusalOf(job!.wait())).toMatchObject({ kind: 'unknown_outcome', faults: [{ code: 'unknown_job' }] })
  const byFilter = async (processed: number, total: number) => {
    const failing = rewritten('multiactions/status', (body: JobAnswer) => {
      const [one] = body.response.multiactions.status.data
      if (one!.status === 3) Object.assign(one!, { status: 4, total, processed_count: processed })
      return body
    })
    const { own } = await start(SEED, failing)
    const filter = { statuses: [{ pipeline_id: 100, status_id: 102 }] }
    const started = await own.jobs.tags('leads', { filter }, { add: ['x'] })
    return started!.wait()
  }
  expect((await refusalOf(byFilter(0, 1))).kind).toBe('invalid')
  expect((await refusalOf(byFilter(1, 1))).kind).toBe('unknown_outcome')
  expect(await byFilter(0, 0)).toMatchObject({ state: 'failed', unchanged: [] })
})

test('the reason of a loss goes to amo with the stage', async () => {
  const { server, own } = await start(SEED)
  const lost = await own.jobs.stage([10], { pipeline_id: 100, status_id: 143, loss_reason_id: 800 })
  expect((await lost!.wait()).unchanged).toEqual([])
  expect(server.world.leads.get(10)).toMatchObject({ status_id: 143, loss_reason_id: 800 })
})

test('a long list is handed over in jobs of 1500 and read back by 250', async () => {
  const tasks = Array.from({ length: 1501 }, (_, index) => ({ id: index + 1, text: 'x' }))
  const { server, own } = await start({ ...SEED, tasks })
  const ids = tasks.map((task) => task.id)
  expect(await own.tasks.reassign(ids, 2)).toEqual([])
  expect(server.requests.filter((one) => one.path.endsWith('multiactions/set'))).toHaveLength(2)
  const asked = server.requests
    .filter((one) => one.path === '/api/v4/tasks')
    .map((one) => one.query.filter(([key]) => key === 'filter[id][]').length)
  /* A longer address is one amo's front refuses. */
  expect(Math.max(...asked)).toBe(250)
})

test('a large day is cut by the people named and then by kinds of tasks', async () => {
  const tasks = Array.from({ length: 1800 }, (_, index) => ({
    id: index + 1,
    text: 'Many',
    complete_till: NOON,
    responsible_user_id: index < 1200 ? 1 : 2,
    task_type_id: (index % 2) + 1,
  }))
  const { own } = await start({ ...SEED, tasks })
  const found = []
  for await (const day of own.tasks.calendar({ from: '2027-01-01', responsible_user_id: 1 })) found.push(...day.items)
  expect(found).toHaveLength(1200)
})

test('a day tells its unreadable tasks, with none readable is a failure, and asks for the stages named', async () => {
  const tasks = [10, 11].map((lead, index) => ({
    id: 40 + index,
    entity_id: lead,
    entity_type: 'leads' as const,
    text: 'x',
    complete_till: NOON,
  }))
  const spoiled = (many: number) =>
    rewritten('calendar/day', (body: CalendarAnswer) => {
      for (const item of body.response.items.slice(0, many)) item.date = 'tomorrow'
      return body
    })
  const dayOf = async (bend?: Bend, options = {}) => {
    const { own } = await start({ ...SEED, tasks }, bend)
    const days = []
    for await (const day of own.tasks.calendar({ from: '2027-01-01', ...options })) days.push(day)
    return days
  }
  const [part] = await dayOf(spoiled(1))
  expect([part!.items.map((task) => task.id), part!.rejected.length]).toEqual([[41], 1])
  expect(await refusalOf(dayOf(spoiled(2)))).toMatchObject({ faults: [{ code: 'unreadable' }] })
  const [staged] = await dayOf(undefined, { statuses: [{ pipeline_id: 100, status_id: 102 }] })
  expect(staged!.items.map((task) => task.id)).toEqual([40])
})

interface Rows {
  _embedded: { items: Record<string, unknown>[] }
}

test('an old list goes on past a short page, tells an unreadable one, leaves strangers out', async () => {
  const leads = Array.from({ length: 700 }, (_, index) => ({ id: index + 1, updated_at: 1_700_000_000 + index }))
  const walk = async (bend: Bend, options = {}) => {
    const { own } = await start({ leads }, bend)
    const ids = []
    for await (const { items } of own.old.pages('leads', options)) ids.push(...items.map((item) => item.id))
    return ids
  }
  const short = rewritten('/api/v2/leads', (body: Rows) => {
    body._embedded.items = body._embedded.items.slice(0, 300)
    return body
  })
  expect(await walk(short)).toHaveLength(700)
  const unreadable = rewritten('/api/v2/leads', (body: Rows) => {
    for (const row of body._embedded.items) row.status_id = 'x'
    return body
  })
  expect(await refusalOf(walk(unreadable))).toMatchObject({ faults: [{ code: 'unreadable' }] })
  const stranger = rewritten('/api/v2/leads', (body: Rows) => {
    Object.assign(body._embedded.items[0]!, { responsible_user_id: 9 })
    return body
  })
  const own = await walk(stranger, { responsible_user_id: 1, id: [1, 2, 3] })
  expect(own).toEqual([2, 3])
})

test('notes and tasks of another kind of card do not pass, and a moment in milliseconds is refused', async () => {
  const seed: StartOptions = {
    leads: [{ id: 10 }],
    notes: [50, 51].map((id) => ({ id, entity_id: 10, params: { text: 'a' } })),
    tasks: [40, 41].map((id) => ({ id, entity_id: 10, entity_type: 'leads' as const, text: 'x' })),
  }
  /* amo has passed over `type` for one row: a contact's. */
  const mixed = rewritten('/api/v2/', (body: Rows) => {
    body._embedded.items[0]!.element_type = 1
    return body
  })
  const { own, server } = await start(seed, mixed)
  for await (const { items } of own.old.pages('notes', { type: 'leads' }))
    expect(items.map((one) => one.id)).toEqual([51])
  for await (const { items } of own.old.pages('tasks', { type: 'leads' }))
    expect(items.map((one) => one.id)).toEqual([41])
  expect(server.requests).toHaveLength(2)
  const late = own.old.pages('leads', { modifiedSince: 1_700_000_000_000 }).next()
  expect((await refusalOf(late)).kind).toBe('invalid')
  expect(server.requests).toHaveLength(2)
})

test('a message that comes while a chat is read pushes none out twice, and a short page of repeats is the end', async () => {
  const read = async (count: number) => {
    const { server, own } = await start(chatOf(count))
    const texts: unknown[] = []
    for await (const { items } of own.chats.messages(CHAT, { limit: 2 })) {
      if (texts.length === 0) {
        const [first] = server.world.talkMessages
        server.world.talkMessages.push({ ...first!, id: 'new', created_at: 100 })
      }
      texts.push(...items.map((item) => item.message.text))
    }
    return texts
  }
  expect(await read(5)).toEqual(['m4', 'm3', 'm2', 'm1', 'm0'])
  expect(await read(2)).toEqual(['m1', 'm0'])
})

test('a token of the chats that is about to end is exchanged before it is used', async () => {
  const tokensOf = async (seed: StartOptions) => {
    const { own } = await start(seed)
    const first = await own.chats.session()
    const second = await own.chats.session()
    return first.token === second.token
  }
  /* amo's token lives three days: this one was made so long ago that half an hour of it is left. */
  const now = Math.floor(Date.now() / 1000)
  expect(await tokensOf({ ...chatOf(0), now: now - 3 * 86_400 + 1800 })).toBeFalse()
  expect(await tokensOf({ ...chatOf(0), now })).toBeTrue()
})
