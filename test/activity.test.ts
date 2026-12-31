import { afterEach, describe, expect, test } from 'bun:test'

import { noteParams, type Page, type WritableNoteType } from '../src/index.ts'
import { createPrivate } from '../src/private/index.ts'
import { type AmoServer, startAmo, type StartOptions } from '../src/test/index.ts'
import { clientOf, json, refusalOf } from './support.ts'

/* WHAT HAPPENS TO CARDS: notes, tasks, calls and events, the client against the server that misleads as amo does. */

const servers: AmoServer[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

const NOW = 1_800_000_000
let clock = NOW

const phone = (value: string) => ({ custom_fields_values: [{ field_code: 'PHONE', values: [{ value }] }] })

/** A person with one deal, one with two, one with a closed one, a company; all with their own number. */
const CARDS: StartOptions = {
  users: [
    { id: 1, name: 'Admin', rights: { is_admin: true } },
    { id: 2, name: 'Second' },
  ],
  leads: [
    { id: 10, name: 'Deal' },
    { id: 11, _embedded: { contacts: [{ id: 21 }] } },
    { id: 12, _embedded: { contacts: [{ id: 21 }] } },
    { id: 13, status_id: 142, _embedded: { contacts: [{ id: 22 }] } },
  ],
  contacts: [
    { id: 20, name: 'One deal', ...phone('+375290000020'), _embedded: { leads: [{ id: 10 }] } },
    { id: 21, name: 'Two deals', ...phone('+375 (29) 000-00-21') },
    { id: 22, name: 'Closed deal', ...phone('+375290000022') },
  ],
  companies: [{ id: 30, name: 'Firm', ...phone('+375290000030') }],
}

async function start(seed: StartOptions = CARDS) {
  clock = NOW
  const server = await startAmo({ now: () => clock, ...seed })
  servers.push(server)
  return { server, amo: clientOf({ fetch: server.fetch }) }
}

async function all<T>(pages: AsyncGenerator<Page<T>, void, void>): Promise<T[]> {
  const found: T[] = []
  for await (const page of pages) {
    expect(page.rejected).toEqual([])
    found.push(...page.items)
  }
  return found
}

/* What makes an element of a list readable. */
const shown = { created_at: NOW, updated_at: NOW }

const UUID = '00000000-0000-4000-8000-000000000001'
const TYPED = 'a & <b>c</b> "d"'
/* Every type amo takes from a key, with what it takes, and what the reader gets back. */
const PARAMS: Record<WritableNoteType, [object, object]> = {
  common: [{ text: TYPED }, { text: TYPED }],
  call_in: [
    { uniq: 'u1', duration: 5, source: 'Example', phone: '375290000001', call_status: 4 },
    { uniq: 'u1', duration: 5, link: null, call_status: 4, call_result: null },
  ],
  call_out: [{ uniq: 'u2', duration: 0, source: 'Example', phone: '375290000001' }, { duration: 0 }],
  service_message: [{ service: 'Example', text: TYPED }, { text: TYPED }],
  extended_service_message: [{ service: 'Example', text: 'long' }, { service: 'Example' }],
  message_cashier: [{ status: 'shown', text: 'x' }, { status: 'shown' }],
  geolocation: [
    { text: 'here', address: 'Main 1', longitude: '27.5', latitude: 53.9 },
    { longitude: 27.5, latitude: 53.9 },
  ],
  sms_in: [{ text: TYPED }, { text: TYPED, phone: null }],
  sms_out: [{ text: 'x', phone: '375290000001' }, { phone: '375290000001' }],
  attachment: [
    { file_uuid: UUID, version_uuid: UUID, file_name: 'a b.png' },
    { file_uuid: UUID, file_name: 'a_b.png', original_name: 'a b.png' },
  ],
  dropbox_attachment: [{ file_name: 'a.png' }, { filename: 'a.png', link: null }],
  site_visit: [{ url: 'https://example.com' }, { url: 'https://example.com' }],
  link_followed: [{ url: 'https://example.com' }, { url: 'https://example.com' }],
  targeting_in: [{ contacts: [20], campaign: 'c', service: 'facebook' }, { contacts: [20] }],
  targeting_out: [{ contacts: [20], campaign: 'c', service: 'facebook' }, { campaign: 'c' }],
  invoice_paid: [{ service: 'Example', text: 'paid' }, { text: 'paid' }],
  key_action_completed: [{ name: TYPED }, { text: TYPED }],
  ai_result: [{ talk_id: 7, text: 'x' }, { talk_id: 7 }],
}

describe('notes', () => {
  test('every type amo takes is written and read back as its own type, texts as they were written', async () => {
    const { amo } = await start()
    const notes = amo.leads.notes(10)
    const written = Object.entries(PARAMS)
    const ids = await notes.addMany(written.map(([note_type, [params]]) => ({ note_type, params }) as never))
    for (const [index, [note_type, [, expected]]] of written.entries()) {
      const note = await notes.get(ids[index]!.id)
      expect(note?.note_type).toBe(note_type)
      expect(noteParams(note!, note_type as WritableNoteType)).toMatchObject(expected)
    }
    const first = await notes.get(ids[0]!.id)
    expect(first?.params?.text).toBe('a &amp; &lt;b&gt;c&lt;/b&gt; &quot;d&quot;')
    expect(noteParams(first!, 'call_in', 'call_out')).toBeNull()
  })

  test('a param amo does not take, a missing one and a too long one are told before anything is sent', async () => {
    const { server, amo } = await start()
    const notes = amo.leads.notes(10)
    for (const params of [{ text: 'x', nonsense: 1 }, { text: '😀' }, { text: 'я'.repeat(20_001) }]) {
      const note = { note_type: 'common', params } as never
      expect((await refusalOf(notes.add(note))).kind).toBe('invalid')
    }
    const long = { note_type: 'service_message', params: { service: 'x'.repeat(65), text: 'x' } } as const
    expect((await refusalOf(notes.add(long))).faults).toEqual([{ path: 'params.service', code: 'too_long', max: 64 }])
    expect(server.requests).toEqual([])
  })

  test('notes of all cards of a kind: several cards at once and every filter', async () => {
    const { server, amo } = await start()
    const deals = amo.notes('leads')
    const added = await deals.addMany([
      { entity_id: 10, note_type: 'common', params: { text: 'first' } },
      { entity_id: 11, note_type: 'sms_out', params: { text: 'second' } },
    ])
    expect(added.map((note) => note.entity_id)).toEqual([10, 11])
    const [one, two] = added
    const ids = async (options: Parameters<typeof deals.pages>[0]) =>
      (await all(deals.pages(options))).map((note) => note.id)
    expect(await ids({ entity_id: [11] })).toEqual([two!.id])
    expect(await ids({ id: [one!.id] })).toEqual([one!.id])
    expect(await ids({ note_type: ['sms_out'] })).toEqual([two!.id])
    expect(await ids({ order: 'id', direction: 'desc' })).toEqual([two!.id, one!.id])
    expect(await ids({ updated: { from: NOW, to: NOW } })).toHaveLength(2)
    expect(await ids({ updated: { to: NOW } })).toHaveLength(2)
    expect(await ids({ updated: { to: NOW - 1 } })).toEqual([])
    expect(await ids({ updated: { from: NOW + 1 } })).toEqual([])
    expect(await ids({ entity_id: [] })).toEqual([])
    // From the very beginning: amo itself finds nothing from a nought.
    expect(await ids({ updated: { from: 0 } })).toHaveLength(2)
    expect(await ids({ updated: { from: 1 } })).toHaveLength(2)
    expect(server.requests.flatMap((request) => request.ignored)).toEqual([])

    server.trap('filters_ignored', { times: 1 })
    // A page of strangers only: nobody has filtered.
    const refusal = await refusalOf(all(deals.pages({ note_type: ['sms_in'] })))
    expect(refusal.faults[0]?.code).toBe('filter_ignored')
  })

  test('where a card is not there amo writes the notes of the others and tells no id of them', async () => {
    const { server, amo } = await start()
    const deals = amo.notes('leads')
    const note = (entity_id: number, text: string) => ({ entity_id, note_type: 'common', params: { text } }) as const
    // Refused of the first place amo answers with a list, of another with an object: both are read.
    for (const [sent, place] of [
      [[note(999, 'x'), note(10, 'kept first')], '0'],
      [[note(10, 'kept second'), note(999, 'x')], '1'],
    ] as const) {
      const refusal = await refusalOf(deals.addMany(sent))
      expect(refusal.kind).toBe('unknown_outcome')
      expect(refusal.faults).toEqual([{ path: place, code: 'not_found' }])
    }
    expect([...server.world.notes.values()].map((one) => one.params.text)).toEqual(['kept first', 'kept second'])
    const none = await refusalOf(deals.addMany([note(998, 'x'), note(999, 'x')]))
    expect(none.kind).toBe('not_found')
    expect(server.world.notes.size).toBe(2)
  })

  test('a change replaces the params; a missing note is told apart, the others are written', async () => {
    const { amo } = await start()
    const notes = amo.leads.notes(10)
    const { id } = await notes.add({
      note_type: 'call_in',
      params: { uniq: 'u', duration: 1, source: 's', phone: '1', call_status: 4 },
    })
    await notes.update(id, { note_type: 'call_out', params: { uniq: 'u', duration: 9, source: 's', phone: '1' } })
    const changed = await notes.get(id)
    expect(changed?.note_type).toBe('call_out')
    expect(noteParams(changed!, 'call_out')).toMatchObject({ duration: 9, call_status: null })
    const common = { note_type: 'common', params: { text: 'new' } } as const
    expect((await refusalOf(notes.update(999, common))).kind).toBe('not_found')
    expect(
      await notes.updateMany([
        { id: 999, ...common },
        { id, ...common },
      ]),
    ).toEqual([
      { id: 999, outcome: 'missing', updated_at: null },
      { id, outcome: 'written', updated_at: null },
    ])
    expect(noteParams((await notes.get(id))!, 'common')).toEqual({ text: 'new' })
    expect(
      (
        await refusalOf(
          notes.updateMany([
            { id, ...common },
            { id, ...common },
          ]),
        )
      ).faults[0]?.code,
    ).toBe('twice')
  })

  test('only an ordinary note is pinned, any other answers as if there were none', async () => {
    const { amo } = await start()
    const notes = amo.leads.notes(10)
    const { id: common } = await notes.add({ note_type: 'common', params: { text: 'x' } })
    const { id: sms } = await notes.add({ note_type: 'sms_in', params: { text: 'x' } })
    expect([await notes.pin(common), await notes.pin(sms), await notes.pin(999)]).toEqual([true, false, false])
    expect((await notes.get(common, { with: ['is_pinned'] }))?.is_pinned).toBeTrue()
    expect((await notes.get(common))?.is_pinned).toBeUndefined()
    await notes.unpin(common)
    expect((await notes.get(common, { with: ['is_pinned'] }))?.is_pinned).toBeFalse()
  })
})

const task = { text: 'Call', complete_till: NOW + 100 }

describe('tasks', () => {
  test('on a card of any kind or on nothing; a lost card refuses all of them', async () => {
    const { server, amo } = await start()
    const made = await amo.tasks.createMany([
      task,
      { ...task, entity_type: 'companies', entity_id: 30 },
      { ...task, entity_type: 'contacts', entity_id: 20 },
    ])
    expect((await amo.tasks.get(made[1]!.id))?.entity_type).toBe('companies')
    expect((await amo.tasks.get(made[0]!.id))?.entity_type).toBeNull()
    expect(await amo.tasks.get(999)).toBeNull()
    const lost = [task, { ...task, entity_type: 'leads', entity_id: 999 }] as const
    expect((await refusalOf(amo.tasks.createMany(lost))).kind).toBe('not_found')
    expect(server.world.tasks.size).toBe(3)
  })

  test('a card is named by both halves and a result is no «not done»: told before anything is sent', async () => {
    const { server, amo } = await start()
    const refused: (() => Promise<unknown>)[] = [
      // @ts-expect-error -- the types refuse half a card, the check is for who has none
      () => amo.tasks.create({ ...task, entity_id: 10 }),
      // @ts-expect-error -- of a change too
      () => amo.tasks.update(1, { entity_id: 10 }),
      // @ts-expect-error -- and either half
      () => amo.tasks.update(1, { entity_type: 'leads' }),
      () => amo.tasks.update(1, { is_completed: false, result: { text: 'x' } }),
      () => amo.tasks.create({ text: '😀', complete_till: NOW }),
      () => amo.tasks.create({ text: 'x', complete_till: Date.now() }),
      async () => all(amo.tasks.pages({ entity_id: [10] })),
    ]
    for (const asking of refused) {
      expect((await refusalOf(Promise.resolve().then(asking))).kind).toBe('invalid')
    }
    expect(server.requests).toEqual([])
  })

  test('a completed task whose result has no text is a task like any other', async () => {
    const { amo } = await start({
      leads: [{ id: 1 }],
      tasks: [{ id: 5, entity_type: 'leads', entity_id: 1, is_completed: true, result: { text: null } }],
    })
    const given: unknown[] = []
    for await (const { items, rejected } of amo.tasks.pages()) given.push(...items, ...rejected)
    expect(given).toMatchObject([{ id: 5, is_completed: true, result: { text: null } }])
  })

  test('a result completes, opening again takes it away', async () => {
    const { amo } = await start()
    const { id } = await amo.tasks.create(task)
    await amo.tasks.update(id, { result: { text: 'called' } })
    expect(await amo.tasks.get(id)).toMatchObject({ is_completed: true, result: { text: 'called' } })
    await amo.tasks.reopen(id)
    expect(await amo.tasks.get(id)).toMatchObject({ is_completed: false, result: null })
    await amo.tasks.complete(id)
    expect(await amo.tasks.get(id)).toMatchObject({ is_completed: true, result: null })
    expect(await amo.tasks.update(id, {})).toBeNull()
  })

  test('a result for a task done this very second amo refuses: it is sent once more a second later', async () => {
    const { server } = await start()
    // The second passes while the client waits.
    const amo = clientOf({
      fetch: async (url, init) => {
        const reply = await server.fetch(url, init)
        if (reply.status === 400) clock += 1
        return reply
      },
    })
    const { id } = await amo.tasks.create(task)
    const other = await amo.tasks.create(task)
    await amo.tasks.complete(id)
    expect(await amo.tasks.complete(id, 'called')).toEqual({ id, updated_at: NOW + 1 })
    await amo.tasks.update(id, { result: { text: 'again' } })
    expect(server.world.tasks.get(id)?.result).toEqual({ text: 'again' })
    // Of several the refused one is not the only one that has to be told.
    const told = await amo.tasks.updateMany([
      { id, result: { text: 'at last' } },
      { id: other.id, text: 'changed' },
      { id: 999, duration: 1 },
    ])
    expect(told.map((one) => one.outcome)).toEqual(['written', 'written', 'missing'])
    expect(server.world.tasks.get(id)?.result).toEqual({ text: 'at last' })
  })

  test('of several changes the gone ones are told as missing and the rest written', async () => {
    const { server, amo } = await start()
    const { id } = await amo.tasks.create(task)
    expect(
      await amo.tasks.updateMany([
        { id: 999, duration: 60 },
        { id, duration: 60 },
      ]),
    ).toEqual([
      { id: 999, outcome: 'missing', updated_at: null },
      { id, outcome: 'written', updated_at: NOW },
    ])
    expect((await amo.tasks.get(id))?.duration).toBe(60)
    expect(await amo.tasks.updateMany([{ id: 999, duration: 1 }])).toEqual([
      { id: 999, outcome: 'missing', updated_at: null },
    ])
    expect((await refusalOf(amo.tasks.update(999, { duration: 1 }))).kind).toBe('not_found')
    expect(
      (
        await refusalOf(
          amo.tasks.updateMany([
            { id, text: 'a' },
            { id, text: 'b' },
          ]),
        )
      ).kind,
    ).toBe('invalid')
    expect(server.world.tasks.get(id)?.text).toBe('Call')
  })

  test('every filter and order of the list', async () => {
    const { server, amo } = await start()
    const made = await amo.tasks.createMany([
      { ...task, entity_type: 'leads', entity_id: 10, created_at: NOW - 30 },
      {
        ...task,
        complete_till: NOW + 200,
        task_type_id: 2,
        responsible_user_id: 2,
        created_by: 2,
        created_at: NOW - 20,
      },
      { ...task, complete_till: NOW + 50, is_completed: true, created_at: NOW - 10 },
    ])
    const [a, b, c] = made.map((one) => one.id)
    const ids = async (options: Parameters<typeof amo.tasks.pages>[0]) =>
      (await all(amo.tasks.pages(options))).map((one) => one.id)
    expect(await ids({})).toEqual([a!, b!, c!])
    expect(await ids({ id: [b!, c!] })).toEqual([b!, c!])
    expect(await ids({ entity_type: 'leads', entity_id: [10] })).toEqual([a!])
    expect(await ids({ is_completed: true })).toEqual([c!])
    expect(await ids({ responsible_user_id: [2] })).toEqual([b!])
    expect(await ids({ created_by: [2] })).toEqual([b!])
    expect(await ids({ responsible_user_id: 2 })).toEqual([b!])
    expect(await ids({ created_by: 2 })).toEqual([b!])
    expect(await ids({ task_type: [2] })).toEqual([b!])
    expect(await ids({ complete_till: { from: NOW + 100, to: NOW + 100 } })).toEqual([a!])
    expect(await ids({ complete_till: { to: NOW + 100 } })).toEqual([a!, c!])
    expect(await ids({ updated: { to: NOW } })).toEqual([a!, b!, c!])
    expect(await ids({ updated: { from: NOW + 1 } })).toEqual([])
    expect(await ids({ order: 'complete_till', direction: 'desc' })).toEqual([b!, a!, c!])
    expect(await ids({ order: 'created_at', direction: 'desc' })).toEqual([c!, b!, a!])
    expect(await ids({ id: [] })).toEqual([])
    expect(await ids({ updated: { from: 1 } })).toEqual([a!, b!, c!])
    expect(await ids({ complete_till: { from: 0 } })).toEqual([a!, b!, c!])
    expect(server.requests.flatMap((request) => request.ignored)).toEqual([])
  })

  test('a filter amo does not obey is never taken for an answer', async () => {
    const { amo } = await start()
    await amo.tasks.create(task)
    /* For a person it does not know amo gives every task. */
    const strangers = await refusalOf(all(amo.tasks.pages({ responsible_user_id: [99] })))
    expect(strangers.faults[0]?.code).toBe('filter_ignored')
    const unknown = await refusalOf(all(amo.tasks.pages({ task_type: [99] })))
    expect(unknown).toMatchObject({ kind: 'invalid', faults: [{ path: 'filter.task_type' }] })
  })
})

const call = { direction: 'inbound', duration: 7, source: 'Example' } as const

describe('calls', () => {
  test('a call amo tells nothing of is not said to have found nobody', async () => {
    const silent = { _total_items: 0, errors: [], _embedded: { calls: [] } }
    const amo = clientOf({ fetch: async () => json(silent) })
    const refusal = await refusalOf(amo.calls.add({ ...call, phone: '+375290000020' }))
    expect(refusal.kind).toBe('unknown_outcome')
  })
  test('goes to the open deal when there is one, else to the card; nobody keeps nothing', async () => {
    const { server, amo } = await start()
    const added = await amo.calls.addMany([
      { ...call, phone: '+375290000020' },
      { ...call, phone: '+375 (29) 000-00-21' },
      { ...call, phone: '+375290000099' },
      { ...call, phone: '290000022' },
      { ...call, phone: '+375290000030' },
    ])
    expect(added.map((one) => one && `${one.entity_type}/${one.entity_id}`)).toEqual([
      'leads/10',
      'contacts/21',
      null,
      'contacts/22',
      'companies/30',
    ])
    expect(await amo.calls.add({ ...call, phone: '+375290000099' })).toBeNull()
    expect(server.world.notes.size).toBe(4)
    expect((await amo.notes('leads').get(added[0]!.id))?.note_type).toBe('call_in')
  })

  test('brackets, spaces and dashes are not sent: amo would find nobody by them', async () => {
    const { server, amo } = await start()
    expect(await amo.calls.add({ ...call, phone: '+375 (29) 000-00-20' })).toMatchObject({ entity_id: 10 })
    expect(server.requests.at(-1)?.body).toMatchObject([{ phone: '+375290000020' }])
  })

  test('a contact made a moment ago is not found yet: nobody, to be asked again', async () => {
    const { server, amo } = await start()
    server.trap('call_not_found', { times: 1 })
    const one = { ...call, phone: '+375290000020' }
    expect(await amo.calls.add(one)).toBeNull()
    expect(await amo.calls.add(one)).toMatchObject({ entity_type: 'leads' })
  })

  test('after a lost answer the call is found by its mark and number, twice when it was sent twice', async () => {
    const { server, amo } = await start()
    const one = { ...call, phone: '+375290000020', uniq: 'mark-1' }
    const sent = { ...one, created_at: NOW }
    server.trap('lost_answer', { times: 1 })
    expect((await refusalOf(amo.calls.add(one))).kind).toBe('unknown_outcome')
    expect(await amo.calls.find(sent)).toMatchObject([{ entity_type: 'leads' }])
    await amo.calls.add(one)
    await amo.calls.add({ ...one, phone: '+375290000030' })
    expect((await amo.calls.find(sent)).map((each) => each.entity_type)).toEqual(['leads', 'leads'])
    expect(await amo.calls.find({ ...sent, phone: '375 29 000-00-30' })).toMatchObject([{ entity_type: 'companies' }])
    expect(await amo.calls.find({ ...sent, uniq: 'other' })).toEqual([])
  })

  test('a call is found though the clock of its sender is ahead, or it names its own moment of change', async () => {
    const { amo } = await start()
    const one = { ...call, phone: '+375290000021', direction: 'outbound' } as const
    const ahead = { ...one, uniq: 'ahead', created_at: NOW + 30 }
    await amo.calls.add({ ...one, uniq: 'ahead', created_at: NOW + 30 })
    await amo.calls.add({ ...one, uniq: 'own', created_at: NOW - 900, updated_at: NOW - 500 })
    // A contact with two deals: the call is the contact's own, and an outgoing one.
    expect(await amo.calls.find(ahead)).toMatchObject([{ entity_type: 'contacts', note: { note_type: 'call_out' } }])
    expect(await amo.calls.find({ ...one, uniq: 'own', created_at: NOW - 900, updated_at: NOW - 500 })).toHaveLength(1)
  })

  test('a mark written as a number is the same mark, and a note that cannot be read is no «not found»', async () => {
    const params = { uniq: 77, duration: 1, source: 's', phone: '+375290000021' }
    const note = { entity_type: 'contacts', entity_id: 21, note_type: 'call_out' } as const
    const sent = { ...call, phone: '+375290000021', uniq: '77', created_at: NOW }
    const { amo } = await start({ ...CARDS, notes: [{ ...note, params }] })
    expect(await amo.calls.find(sent)).toHaveLength(1)

    const broken = await start({ ...CARDS, notes: [{ ...note, params: { ...params, duration: 'long' } }] })
    expect((await refusalOf(broken.amo.calls.find(sent))).kind).toBe('unavailable')
    const unread = { id: 5, entity_id: 21, note_type: 'call_out' }
    const read = { ...unread, id: 6, params, ...shown }
    const strange = clientOf({ fetch: async () => json({ _embedded: { notes: [unread, read] } }) })
    expect((await refusalOf(strange.calls.find(sent))).kind).toBe('unavailable')
  })

  test('one mark twice in one batch, a number of nothing and a text too long are told before anything is sent', async () => {
    const { server, amo } = await start()
    const one = { ...call, phone: '+375290000020' }
    const marked = { ...one, uniq: 'u' }
    expect((await refusalOf(amo.calls.addMany([marked, marked]))).faults).toEqual([{ path: '1.uniq', code: 'twice' }])
    for (const wrong of [
      { ...one, phone: 'sip:anna' },
      { ...one, phone: '1'.repeat(64) },
      { ...one, call_result: 'x'.repeat(256) },
      { ...one, call_responsible: 'x'.repeat(256) },
      { ...one, source: '😀' },
      { ...one, call_status: 8 },
      { ...one, created_at: Date.now() },
      { ...one, updated_at: Date.now() },
      { ...one, nonsense: 1 },
    ]) {
      expect((await refusalOf(amo.calls.add(wrong))).kind).toBe('invalid')
    }
    const many = Array.from({ length: 251 }, () => one)
    expect((await refusalOf(amo.calls.addMany(many))).faults[0]?.code).toBe('too_many')
    expect((await refusalOf(amo.calls.notify({ phone: 'anna', users: [2] }))).kind).toBe('invalid')
    expect(server.requests).toEqual([])
  })

  test('texts go without what amo drops and are cut when asked; a number never', async () => {
    const { server, amo } = await start()
    const one = { ...call, phone: '+375 (29) 000-00-20', source: 'Tel😀', call_responsible: 'Anna😀' }
    await amo.calls.add({ ...one, call_result: `${'x'.repeat(300)}😀` }, { cut: true })
    expect(server.requests.at(-1)?.body).toMatchObject([
      { phone: '+375290000020', source: 'Tel', call_responsible: 'Anna', call_result: 'x'.repeat(255) },
    ])
    expect((await refusalOf(amo.calls.add({ ...one, phone: '1'.repeat(70) }, { cut: true }))).faults[0]?.path).toBe(
      'phone',
    )
    await amo.calls.notify({ phone: '+375 (29) 000-00-20', users: [2] })
    expect(server.requests.at(-1)?.body).toMatchObject({ add: [{ phone_number: '+375290000020' }] })
  })

  test('nobody is said only of 263 under a 400; what amo does not tell of is unknown, each by its place', async () => {
    const two = [
      { ...call, phone: '+375290000020' },
      { ...call, phone: '+375290000030' },
    ]
    const answering = (body: unknown, status: number) => clientOf({ fetch: async () => json(body, status) })
    const told = (codes: number[]) => ({
      _total_items: 0,
      errors: codes.map((status, index) => ({ title: 'x', status, detail: 'x', request_id: String(index) })),
      _embedded: { calls: [] },
    })
    expect(await answering(told([263, 263]), 400).calls.addMany(two)).toEqual([null, null])
    expect((await refusalOf(answering(told([263, 500]), 400).calls.addMany(two))).kind).toBe('invalid')
    expect((await refusalOf(answering(told([263, 500]), 200).calls.addMany(two))).faults).toEqual([
      { path: '1', code: 'not_told' },
    ])
    expect((await refusalOf(answering(told([]), 200).calls.addMany(two))).faults).toHaveLength(2)
    const missing = { title: 'Not Found', status: 404, detail: 'Entity not found' }
    expect((await refusalOf(answering(missing, 404).calls.add(two[0]!))).kind).toBe('not_found')
    const lost = { title: 'Not Found', status: 404, detail: 'File not found.' }
    expect((await refusalOf(answering(lost, 404).calls.add(two[0]!))).kind).not.toBe('not_found')
  })

  test('a window for people named, or for all by word; nobody with the number is told', async () => {
    const { server, amo } = await start()
    expect(await amo.calls.notify({ phone: '+375290000020', users: [2] })).toMatchObject({
      element_type: 2,
      element_id: 10,
    })
    expect(server.requests.at(-1)?.body).toEqual({
      add: [{ type: 'phone_call', phone_number: '+375290000020', users: [2] }],
    })
    expect(await amo.calls.notify({ phone: '+375290000099', users: 'all' })).toMatchObject({ element_type: null })
    expect(server.requests.at(-1)?.body).toEqual({ add: [{ type: 'phone_call', phone_number: '+375290000099' }] })
    expect((await refusalOf(amo.calls.notify({ phone: '1', users: [] }))).kind).toBe('invalid')
  })
})

describe('events', () => {
  async function changed() {
    const started = await start()
    const { amo } = started
    await amo.leads.update(10, { status_id: 103, price: 155, name: 'Renamed', tags: { add: ['vip'] } })
    clock += 60
    await amo.leads.update(10, { status_id: 142 })
    const { id } = await amo.tasks.create({ ...task, entity_type: 'leads', entity_id: 10 })
    await amo.tasks.complete(id, 'done')
    await amo.leads.notes(10).add({ note_type: 'common', params: { text: 'from amo' } })
    return { ...started, task: id }
  }
  const deal = { entity: ['lead'], entity_id: [10] } as const

  test('what has changed, newest first, typed by the type of the event', async () => {
    const { amo, task: taskId } = await changed()
    const events = await all(amo.events.pages(deal))
    expect(events.map((event) => event.type)).toContain('common_note_added')
    const stages = events.filter((event) => event.type === 'lead_status_changed')
    expect(stages.map((event) => event.value_after[0]?.lead_status?.id)).toEqual([142, 103])
    expect(stages[0]?.value_before[0]?.lead_status).toEqual({ id: 103, pipeline_id: 100 })
    const price = events.find((event) => event.type === 'sale_field_changed')
    expect(price?.value_after[0]?.sale_field_value?.sale).toBe(155)
    const tag = events.find((event) => event.type === 'entity_tag_added')
    expect(tag?.value_after[0]?.tag?.name).toBe('vip')
    const tasks = await all(amo.events.pages({ entity: ['task'], entity_id: [taskId] }))
    expect(tasks.map((event) => event.type).toSorted()).toEqual(['task_added', 'task_completed', 'task_result_added'])
    const note = events.find((event) => event.type === 'common_note_added')!
    const told = await amo.events.get(note.id, { with: ['note', 'lead_name'] })
    expect(told?.value_after[0]?.note?.text).toBe('from amo')
    expect(await amo.events.get('nothing')).toBeNull()
  })

  test('every filter, and the values before and after', async () => {
    const { server, amo } = await changed()
    const types = async (options: Parameters<typeof amo.events.pages>[0]) =>
      (await all(amo.events.pages(options))).map((event) => event.type)
    const events = await all(amo.events.pages(deal))
    expect(await types({ id: [events[0]!.id, events[1]!.id] })).toHaveLength(2)
    expect(await types({ ...deal, type: ['sale_field_changed'] })).toEqual(['sale_field_changed'])
    expect(await types({ ...deal, created: { from: NOW + 60 } })).not.toContain('sale_field_changed')
    expect(await types({ ...deal, created: { to: NOW } })).not.toContain('task_added')
    expect(await types({ ...deal, created: { from: NOW, to: NOW } })).toContain('sale_field_changed')
    expect(await types({ ...deal, created_by: [1] })).toEqual([])
    expect(await types({ ...deal, created_by: 1 })).toEqual([])
    expect(await types({ ...deal, created_by: 0 })).toEqual(await types({ ...deal, created_by: [0] }))
    const stage = { pipeline_id: 100, status_id: 103 }
    expect(await types({ ...deal, value_after: { leads_statuses: [stage] } })).toEqual(['lead_status_changed'])
    expect(await types({ ...deal, value_before: { leads_statuses: [stage] } })).toEqual(['lead_status_changed'])
    expect(await types({ ...deal, type: ['sale_field_changed'], value_after: { value: 155 } })).toEqual([
      'sale_field_changed',
    ])
    expect(await types({ ...deal, value_after: { leads_statuses: [] } })).toEqual([])
    expect(await types({ entity: ['lead'], entity_id: [] })).toEqual([])
    expect(await types({ id: [] })).toEqual([])
    expect(await types({ type: [] })).toEqual([])
    expect(server.requests.flatMap((request) => request.ignored)).toEqual([])
  })

  test('what amo would refuse or take for no filter is told before anything is sent', async () => {
    const { server, amo } = await start()
    for (const options of [
      { entity_id: [10] },
      { entity: ['lead', 'contact'], entity_id: [10] },
      { entity: ['lead'], entity_id: Array.from({ length: 11 }, (_, index) => index + 1) },
      { entity: ['lead'], entity_id: [0] },
      { created_by: Array.from({ length: 11 }, (_, index) => index) },
    ] as const) {
      expect((await refusalOf(Promise.resolve().then(() => all(amo.events.pages(options))))).kind).toBe('invalid')
    }
    expect((await refusalOf(amo.events.get(''))).kind).toBe('invalid')
    expect(server.requests).toEqual([])
  })

  test('the changes of every field are asked by one type, and a message of a chat by its contact', async () => {
    const { amo } = await start({
      ...CARDS,
      fields: { leads: [{ id: 501, type: 'text', name: 'Note' }] },
      events: [{ type: 'incoming_chat_message', entity_type: 'lead', entity_id: 10, linked_talk_contact_id: 20 }],
    })
    await amo.leads.update(10, { fields: { 501: 'x' } })
    const fields = await all(amo.events.pages({ type: ['custom_field_value_changed'] }))
    expect(fields.map((event) => event.type)).toEqual(['custom_field_501_value_changed'])
    // The event names the deal, though it is the contact that was asked for.
    const messages = await all(
      amo.events.pages({ entity: ['contact'], entity_id: [20], type: ['incoming_chat_message'] }),
    )
    expect(messages.map((event) => event.entity_id)).toEqual([10])
  })

  test('the events of the elements of a list are asked for by the list, alone and beside those of deals', async () => {
    const { server, amo } = await start({
      ...CARDS,
      catalogs: [
        { id: 30, name: 'Goods' },
        { id: 31, name: 'Services' },
      ],
      catalogElements: [
        { id: 900, catalog_id: 30, name: 'Pen' },
        { id: 901, catalog_id: 31, name: 'Repair' },
      ],
      fields: { leads: [{ id: 501, type: 'text', name: 'Note' }] },
    })
    const goods = amo.catalogs.elements(30)
    const { id: weight } = await amo.fields({ catalog: 30 }).create({ type: 'numeric', name: 'Weight' })
    await goods.update(900, { name: 'Blue pen', fields: { [weight]: 5 } })
    await amo.catalogs.elements(31).update(901, { name: 'Quick repair' })
    await amo.leads.update(10, { name: 'Renamed' })
    await amo.leads.link(10, { catalog_elements: [{ id: 900, catalog_id: 30, quantity: 1 }] })
    const told = async (options: Parameters<typeof amo.events.pages>[0]) =>
      (await all(amo.events.pages(options))).map(({ entity_id, type }) => `${entity_id} ${type}`).toSorted()
    const ofPen = ['900 entity_linked', '900 name_field_changed', `900 custom_field_${weight}_value_changed`].toSorted()
    expect(await told({ entity: ['catalog_30'], entity_id: [900] })).toEqual(ofPen)
    expect(await told({ entity: ['catalog_30'] })).toEqual(ofPen)
    /* On one page with deals none of them is left out, and none of another list comes in. */
    const both = ['10 entity_linked', '10 name_field_changed', ...ofPen].toSorted()
    expect(await told({ entity: ['lead', 'catalog_30'] })).toEqual(both)
    server.trap('filters_ignored', { times: 1 })
    expect(await told({ entity: ['lead', 'catalog_30'] })).toEqual(both)
    server.trap('filters_ignored', { times: 1 })
    const ofAnother = amo.events.pages({ entity: ['catalog_31'], entity_id: [900] })
    expect((await refusalOf(all(ofAnother))).faults[0]?.code).toBe('filter_ignored')
    expect((await refusalOf(all(amo.events.pages({ entity: ['catalog_99'] })))).kind).toBe('invalid')
    const withs = { with: ['catalog_name', 'catalog_element_name'] } as const
    const [renamed] = await all(amo.events.pages({ entity: ['catalog_30'], type: ['name_field_changed'], ...withs }))
    expect(renamed).toMatchObject({
      entity_type: 'catalog_element',
      value_before: [{ name_field_value: { name: 'Pen' } }],
      value_after: [{ name_field_value: { name: 'Blue pen' } }],
      _embedded: { entity: { id: 900, name: 'Blue pen', catalog_id: 30, catalog_name: 'Goods' } },
    })
  })

  test('a removed element is untied from its cards: events tell of it, `updated_at` of the cards does not', async () => {
    const { server, amo } = await start({
      ...CARDS,
      catalogs: [{ id: 30 }, { id: 31 }],
      catalogElements: [
        { id: 900, catalog_id: 30 },
        { id: 901, catalog_id: 31 },
      ],
      elementLinks: [
        { entity_type: 'leads', entity_id: 10, element_id: 900, catalog_id: 30, quantity: 1 },
        { entity_type: 'contacts', entity_id: 20, element_id: 901, catalog_id: 31, quantity: 1 },
      ],
    })
    const before = [server.world.leads.get(10)?.updated_at, server.world.contacts.get(20)?.updated_at]
    clock += 60
    const { remove } = createPrivate(amo)
    await remove('catalog_elements', [900])
    await remove('catalogs', [31])
    const events = await all(amo.events.pages({ type: ['entity_unlinked'] }))
    const told = events.map(({ entity_id, value_before: [one] }) => [entity_id, one?.link?.entity.id])
    expect(told.toSorted((a, b) => a[0]! - b[0]!)).toEqual([
      [10, 900],
      [20, 901],
      [900, 10],
      [901, 20],
    ])
    expect([server.world.leads.get(10)?.updated_at, server.world.contacts.get(20)?.updated_at]).toEqual(before)
    expect(server.world.elementLinks).toEqual([])
    /* What had been told of it is there after it. */
    expect(await all(amo.events.pages({ entity: ['catalog_30'], entity_id: [900] }))).toHaveLength(1)
  })

  test('a filter amo does not know does not hand over strangers', async () => {
    const { server, amo } = await changed()
    server.trap('filters_ignored', { times: 1 })
    const refusal = await refusalOf(all(amo.events.pages({ type: ['entity_merged'] })))
    expect(refusal.faults[0]?.code).toBe('filter_ignored')
  })

  test('every type the account knows', async () => {
    const { amo } = await start()
    const types = await amo.events.types({ language: 'en' })
    expect(types.map((type) => type.key)).toContain('lead_status_changed')
  })
})

describe('what a list is asked is what it gives', () => {
  async function filled() {
    const started = await start()
    const { amo, server } = started
    const { id } = await amo.tasks.create({ ...task, entity_type: 'leads', entity_id: 10 })
    await amo.leads.notes(10).add({ note_type: 'common', params: { text: 'x' } })
    await amo.leads.update(10, { status_id: 103, price: 155, name: 'Renamed', responsible_user_id: 2 })
    const strangers = async (listing: () => AsyncGenerator<Page<unknown>, void, void>) => {
      server.trap('filters_ignored', { times: 1 })
      return (await refusalOf(all(listing()))).faults[0]?.code
    }
    return { ...started, task: id, strangers }
  }

  test('a list that obeys no filter is never taken for an answer', async () => {
    const { amo, strangers } = await filled()
    const later = { from: NOW + 100 }
    for (const options of [
      { id: [999] },
      { entity_type: 'contacts' },
      { entity_type: 'leads', entity_id: [999] },
      { is_completed: true },
      { task_type: [2] },
      { created_by: [2] },
      { updated: later },
      { complete_till: { from: NOW + 1000 } },
    ] as const) {
      expect(await strangers(() => amo.tasks.pages(options))).toBe('filter_ignored')
    }
    const notes = amo.notes('leads')
    for (const options of [{ id: [999] }, { entity_id: [999] }, { updated: later }] as const) {
      expect(await strangers(() => notes.pages(options))).toBe('filter_ignored')
    }
    const stage = { pipeline_id: 100, status_id: 102 }
    for (const options of [
      { id: ['nothing'] },
      { created: later },
      { created_by: [2] },
      { entity: ['contact'] },
      { entity: ['lead'], entity_id: [999] },
      { type: ['lead_status_changed'], value_after: { leads_statuses: [stage] } },
      { value_before: { leads_statuses: [{ pipeline_id: 100, status_id: 142 }] } },
      { type: ['entity_responsible_changed'], value_after: { responsible_user_id: [1] } },
      { type: ['sale_field_changed'], value_after: { value: 7 } },
      { type: ['name_field_changed'], value_after: { value: 'Another' } },
    ] as const) {
      expect(await strangers(() => amo.events.pages(options))).toBe('filter_ignored')
    }
  })

  test('the values of events: a person, an option, a name in any case, several types at once', async () => {
    const select = {
      id: 501,
      type: 'select',
      name: 'S',
      enums: [
        { id: 1, value: 'a' },
        { id: 2, value: 'b' },
      ],
    }
    const { server, amo } = await start({ ...CARDS, fields: { leads: [select] } })
    await amo.leads.update(10, { responsible_user_id: 2, name: 'Renamed', price: 5 })
    await amo.leads.update(10, { fields: { 501: { enum_id: 2 } } })
    const types = async (options: Parameters<typeof amo.events.pages>[0]) =>
      (await all(amo.events.pages(options))).map((event) => event.type).toSorted()
    const responsible = { type: ['entity_responsible_changed'], value_after: { responsible_user_id: [2, 1] } } as const
    expect(await types(responsible)).toEqual(['entity_responsible_changed'])
    const option = { type: ['custom_field_501_value_changed'], value_after: { custom_field_values: [2] } } as const
    expect(await types(option)).toEqual(['custom_field_501_value_changed'])
    // amo takes no heed of the case.
    expect(await types({ type: ['name_field_changed'], value_after: { value: 'renamed' } })).toHaveLength(1)
    expect(await types({ type: ['sale_field_changed', 'name_field_changed'] })).toEqual([
      'name_field_changed',
      'sale_field_changed',
    ])
    /* A list in brackets amo does not read here (500 for a person, nothing filtered for an option): one string. */
    const asked = () => server.requests.at(-1)!.query.filter(([name]) => name.startsWith('filter['))
    await types(responsible)
    expect(asked()).toContainEqual(['filter[value_after][responsible_user_id]', '2,1'])
    expect(await types({ ...responsible, value_after: { responsible_user_id: 2 } })).toHaveLength(1)
    /* The robot, one person as any: he is asked for, not dropped. */
    expect(await types({ ...responsible, value_after: { responsible_user_id: 0 } })).toEqual([])
    expect(asked()).toContainEqual(['filter[value_after][responsible_user_id]', '0'])
    await types(option)
    expect(asked()).toContainEqual(['filter[value_after][custom_field_values]', '2'])
    expect(asked()).toContainEqual(['filter[type]', 'custom_field_501_value_changed'])
    await types({ type: ['sale_field_changed', 'name_field_changed'] })
    expect(asked()).toEqual([['filter[type]', 'sale_field_changed,name_field_changed']])
    // From the very beginning.
    expect(await types({ created: { from: 0 } })).not.toEqual([])
    expect(await types({ created: { to: NOW } })).not.toEqual([])
    await all(amo.events.pages({ with: [] }))
    await all(amo.notes('leads').pages({ with: [] }))
    expect(server.requests.flatMap((request) => request.ignored)).toEqual([])
    expect(server.requests.flatMap((request) => request.query).some(([name]) => name === 'with')).toBe(false)
    const both = { value: 1, responsible_user_id: [2] }
    const sent = server.requests.length
    // A caller without types.
    const refusal = await refusalOf(Promise.resolve().then(() => all(amo.events.pages({ value_after: both as never }))))
    expect(refusal.faults).toEqual([{ path: 'value_after', code: 'one_filter' }])
    expect(server.requests).toHaveLength(sent)
  })

  test('more ids than an address holds go in parts in their order, where the order is by id', async () => {
    const { server, amo } = await start()
    const made = await amo.tasks.createMany(Array.from({ length: 250 }, () => task))
    made.push(...(await amo.tasks.createMany(Array.from({ length: 10 }, () => task))))
    const ids = made.map((one) => one.id)
    const before = server.requests.length
    const up = (await all(amo.tasks.pages({ id: ids.toReversed() }))).map((one) => one.id)
    expect(up).toEqual(ids)
    for (const request of server.requests.slice(before))
      expect(request.query.filter(([name]) => name === 'filter[id][]').length).toBeLessThanOrEqual(250)
    const down = (await all(amo.tasks.pages({ id: ids, direction: 'desc' }))).map((one) => one.id)
    expect(down).toEqual(ids.toReversed())
    const many = Array.from({ length: 251 }, (_, index) => index + 1)
    const listings: (() => AsyncGenerator<Page<unknown>, void, void>)[] = [
      () => amo.tasks.pages({ id: many, order: 'complete_till' }),
      () => amo.tasks.pages({ entity_type: 'leads', entity_id: many }),
      () => amo.notes('leads').pages({ id: many, order: 'updated_at' }),
      () => amo.notes('leads').pages({ entity_id: many }),
      () => amo.events.pages({ id: many.map(String) }),
    ]
    for (const listing of listings) {
      expect((await refusalOf(Promise.resolve().then(() => all(listing())))).faults[0]?.code).toBe('too_many')
    }
  })

  test('the list of a card stays of its card, whatever a caller without types asks', async () => {
    const { amo } = await start()
    await amo.leads.notes(10).add({ note_type: 'common', params: { text: 'x' } })
    const options: { entity_id: number[]; limit?: number } = { entity_id: [11] }
    expect(await all(amo.leads.notes(10).pages(options))).toHaveLength(1)
  })

  test('what amo may give and nobody has seen is read: no params, an event without its text or entity', async () => {
    const note = { id: 5, entity_id: 10, note_type: 'common', params: [], ...shown }
    const event = {
      id: 'e',
      type: 'talk_closed',
      entity_id: 10,
      entity_type: 'lead',
      created_by: 0,
      created_at: NOW,
      value_after: [{ note: { id: 1, text: null } }],
      value_before: [],
      _embedded: { entity: [] },
    }
    const of = (key: string, one: unknown) => clientOf({ fetch: async () => json({ _embedded: { [key]: [one] } }) })
    expect(await all(of('notes', note).notes('leads').pages())).toHaveLength(1)
    expect(await all(of('events', event).events.pages())).toHaveLength(1)
    // A type that cannot be read is not left out of the dictionary in silence.
    const unread = of('events_types', { key: 'x' }).events.types()
    expect((await refusalOf(unread)).kind).toBe('unavailable')
  })

  test('the text of a comment and of a result comes back in an event as it was written', async () => {
    const { amo } = await start()
    const { id } = await amo.tasks.create(task)
    await amo.tasks.complete(id, TYPED)
    await amo.leads.notes(10).add({ note_type: 'common', params: { text: '&lt; is <' } })
    const events = await all(amo.events.pages({ with: ['note'] }))
    const text = (type: string) => events.find((event) => event.type === type)?.value_after[0]?.note?.text
    expect(text('task_result_added')).toBe(TYPED)
    expect(text('common_note_added')).toBe('&lt; is <')
    const [note] = await all(amo.leads.notes(10).pages())
    expect(noteParams(note!, 'common')?.text).toBe('&lt; is <')
  })
})

describe('writes that are told apart', () => {
  test('what was read of a call can be written back, whole but for what amo never gives', async () => {
    const { amo } = await start()
    const notes = amo.leads.notes(10)
    const params = { uniq: 'u', duration: 1, source: 's', phone: '1' }
    const { id } = await notes.add({ note_type: 'call_in', params })
    const read = noteParams((await notes.get(id))!, 'call_in')!
    await notes.update(id, { note_type: 'call_in', params: { ...read, ...params } as never })
    expect((await notes.get(id))?.note_type).toBe('call_in')
  })

  test('a note keeps its marks and addresses as given and loses only what amo drops; its limits are told', async () => {
    const { server, amo } = await start()
    const notes = amo.leads.notes(10)
    const params = { uniq: 'u😀', duration: 1, source: 's', phone: '1', link: 'https://example.com/😀' }
    await notes.add({ note_type: 'call_in', params })
    expect(server.requests.at(-1)?.body).toMatchObject([{ params: { uniq: 'u😀', link: 'https://example.com/😀' } }])
    await notes.add({ note_type: 'geolocation', params: { text: 'x', address: 'a😀', longitude: 1, latitude: 1 } })
    expect(server.requests.at(-1)?.body).toMatchObject([{ params: { address: 'a' } }])
    const sent = server.requests.length
    const short = { uniq: 'u', duration: 1, source: 's', phone: '1' }
    for (const wrong of [
      { note_type: 'call_in', params: { ...short, call_result: 'x'.repeat(256) } },
      { note_type: 'call_in', params: { ...short, call_responsible: 'x'.repeat(256) } },
      { note_type: 'call_in', params: { ...short, phone: '1'.repeat(65) } },
      { note_type: 'call_in', params: { ...short, call_status: 9 } },
      { note_type: 'call_in', params: { ...short, nonsense: 1 } },
      { note_type: 'common', params: { text: 'x', nonsense: 1 } },
      { note_type: 'common', params: { text: 'x' }, nonsense: 1 },
      { note_type: 'common', params: { text: 'x' }, created_at: Date.now() },
    ] as const) {
      expect((await refusalOf(notes.add(wrong as never))).kind).toBe('invalid')
    }
    const refused: (() => Promise<unknown>)[] = [
      () => notes.get(0),
      () => notes.update(0, { note_type: 'common', params: { text: 'x' } }),
      () => notes.pin(0),
      () => notes.unpin(0),
      // Said at once, not at the first question about the card.
      async () => amo.leads.notes(0),
    ]
    for (const asking of refused) {
      expect((await refusalOf(Promise.resolve().then(asking))).kind).toBe('invalid')
    }
    expect(server.requests).toHaveLength(sent)
    expect(noteParams((await all(notes.pages()))[0]!, 'common')).toBeNull()
  })

  test('new notes refused by their places are unknown whatever amo says of them; refused whole, they are not', async () => {
    const two = [
      { entity_id: 10, note_type: 'common', params: { text: 'a' } },
      { entity_id: 11, note_type: 'common', params: { text: 'b' } },
    ] as const
    const answering = (errors: unknown) =>
      clientOf({ fetch: async () => json({ status: 400, detail: 'Invalid request', errors }, 400) }).notes('leads')
    for (const errors of [[{ code: 999 }], { 1: { code: 999 } }, [{ code: 226 }]]) {
      expect((await refusalOf(answering(errors).addMany(two))).kind).toBe('unknown_outcome')
    }
    const unpaid = clientOf({ fetch: async () => json({ status: 400, detail: 'Payment Required' }, 400) })
    expect((await refusalOf(unpaid.notes('leads').addMany(two))).kind).toBe('over_plan')
  })

  test('the shapes of tasks are strict, their ids checked, their results cleaned', async () => {
    const { server, amo } = await start()
    const refused: (() => Promise<unknown>)[] = [
      () => amo.tasks.create({ ...task, nonsense: 1 } as never),
      // amo gives a new task the moment of its own.
      () => amo.tasks.create({ ...task, updated_at: NOW } as never),
      () => amo.tasks.update(1, { nonsense: 1 } as never),
      () => amo.tasks.updateMany([{ id: 1, nonsense: 1 } as never]),
      () => amo.tasks.get(0),
      () => amo.tasks.update(0, { duration: 1 }),
      () => amo.tasks.complete(1, '😀'),
    ]
    for (const asking of refused) {
      expect((await refusalOf(Promise.resolve().then(asking))).kind).toBe('invalid')
    }
    expect(server.requests).toEqual([])
    const { id } = await amo.tasks.create(task)
    await amo.tasks.complete(id, 'done😀')
    expect(server.requests.at(-1)?.body).toMatchObject({ result: { text: 'done' } })
  })

  test('of several changes none there: what named nothing is not called missing; a 202 or a 404 calls nobody gone', async () => {
    const { server, amo } = await start()
    expect(
      (
        await amo.tasks.updateMany([
          { id: 998, text: undefined },
          { id: 999, duration: 1 },
        ])
      ).map((one) => one.outcome),
    ).toEqual(['nothing', 'missing'])
    const { id } = await amo.tasks.create(task)
    server.trap('accepted_202', { times: 1 })
    expect((await refusalOf(amo.tasks.updateMany([{ id, duration: 1 }]))).kind).toBe('unknown_outcome')
    const gone = { title: 'Not Found', status: 404, detail: 'Entity not found' }
    const away = clientOf({ fetch: async () => json(gone, 404) })
    expect((await refusalOf(away.tasks.updateMany([{ id, duration: 1 }]))).kind).toBe('not_found')
  })
})
