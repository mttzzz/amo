import type { Amo } from '../../src/index.ts'
import { createPrivate } from '../../src/private/index.ts'
import { createWalk, type Cursor, type Feed, type Gone, type Steps } from '../../src/walk/index.ts'
import { first, type Json, type Section, type Side, type Tell } from './side.ts'

/* WHAT A WALK OF THE WHOLE ACCOUNT STANDS ON: orders that amo obeys, the borders of a time filter, what a list leaves out,
   what a deletion takes with it, what a tie moves; and the walk itself over a small account. */

const PIPELINE = '/api/v4/leads/pipelines'
/* The types of events that come late, which a pass of the walk reads a day back once an hour. */
const LATE = [
  'incoming_mail',
  'outgoing_mail',
  'incoming_call',
  'outgoing_call',
  'entity_direct_message',
  'lead_added',
  'incoming_chat_message',
  'outgoing_chat_message',
]
const now = () => Math.floor(Date.now() / 1000)

/* Tasks are not taken away by the script's harness. */
const made = { tasks: [] as number[] }

const rows = (reply: { body: Json }, key: string): Json[] => reply.body?._embedded?.[key] ?? []

async function talk(side: Side, tell: Tell): Promise<void> {
  const { ask, name } = side
  const tellOf = (what: string, body: unknown) => tell(what, { status: 200, type: '', body })
  /* Which of ours a list gives, in its order. */
  const named = async (path: string, key: string): Promise<unknown[]> =>
    rows(await ask('GET', path), key).map(({ id }) => side.names.get(id) ?? '<another>')

  const pipeline = first(await ask('GET', PIPELINE), 'pipelines')
  const stages: Json[] = pipeline?._embedded.statuses ?? []
  const incoming = stages.find((stage) => stage.type === 1)?.id
  const stage = stages.find((one) => one.type !== 1 && one.id !== 142 && one.id !== 143)?.id

  const from = now() - 2
  const create = async (what: string, key: string, body: Json[]): Promise<number[]> => {
    const reply = await ask('POST', what, body)
    return rows(reply, key).map(({ id }, index) => name(`<${key} ${index}>`, id))
  }
  const leads = await create(
    '/api/v4/leads',
    'leads',
    [0, 1, 2].map((place) => ({ name: `LIB walk ${place}`, status_id: stage })),
  )
  const contacts = await create('/api/v4/contacts', 'contacts', [{ name: 'LIB walk' }, { name: 'LIB walk 2' }])
  await create('/api/v4/companies', 'companies', [{ name: 'LIB walk' }])
  const lead = leads[0] ?? 0
  const task = { text: 'LIB walk', complete_till: now() + 86_400, entity_type: 'leads', entity_id: lead }
  const tasks = await create('/api/v4/tasks', 'tasks', [task, { ...task, text: 'LIB walk done' }])
  made.tasks.push(...tasks)
  await ask('PATCH', `/api/v4/tasks/${tasks[1]}`, { is_completed: true, result: { text: 'LIB' } })
  const note = { note_type: 'common', params: { text: 'LIB walk' } }
  await create(`/api/v4/leads/${lead}/notes`, 'notes', [note, note])
  const form = {
    source_name: 'LIB walk',
    source_uid: `LIB-walk-${from}`,
    created_at: now(),
    metadata: { form_id: 'lib', form_name: 'LIB', form_page: 'https://example.com', form_sent_at: now() },
    _embedded: { leads: [{ name: 'LIB walk incoming' }] },
  }
  const added = first(await ask('POST', '/api/v4/leads/unsorted/forms', [form]), 'unsorted')
  name('<incoming>', added?._embedded?.leads?.[0]?.id)
  const uid: string = added?.uid

  const range = `filter[updated_at][from]=${from}&filter[updated_at][to]=${now() + 5}`
  for (const [what, path, key] of [
    ['leads', '/api/v4/leads', 'leads'],
    ['contacts', '/api/v4/contacts', 'contacts'],
    ['companies', '/api/v4/companies', 'companies'],
    ['tasks', '/api/v4/tasks', 'tasks'],
    ['notes', '/api/v4/leads/notes', 'notes'],
  ] as const) {
    tellOf(`${what} by id, up`, await named(`${path}?${range}&order[id]=asc`, key))
    tellOf(`${what} by id, down`, await named(`${path}?${range}&order[id]=desc`, key))
    tellOf(`${what} by id, second page`, await named(`${path}?${range}&order[id]=asc&limit=1&page=2`, key))
  }
  const byStage = `filter[statuses][0][pipeline_id]=${pipeline?.id}&filter[statuses][0][status_id]=${incoming}`
  tellOf('the deals of the incoming stage', await named(`/api/v4/leads?${range}&order[id]=asc&${byStage}`, 'leads'))
  const list = rows(await ask('GET', `/api/v4/leads/unsorted?order[created_at]=asc&limit=250`), 'unsorted')
  tellOf('incoming requests come newest first whatever is asked', list[0]?.uid === uid)

  /* Borders of a second, each list its own way. */
  const borders = async (what: string, base: string, key: string, id: unknown, at: number) => {
    /* Events keep these two; a range that ends at second T finds it at one time and not at another. */
    const ended =
      key === 'events'
        ? []
        : ([
            ['[T,T]', at, at],
            ['[T-1,T]', at - 1, at],
          ] as const)
    for (const [border, a, b] of [...ended, ['[T,T+1]', at, at + 1], ['[T-1,T+1]', at - 1, at + 1]] as const) {
      const field = key === 'events' ? 'created_at' : 'updated_at'
      const join = base.includes('?') ? '&' : '?'
      const found = rows(await ask('GET', `${base}${join}filter[${field}][from]=${a}&filter[${field}][to]=${b}`), key)
      tellOf(
        `${what}: ${border} finds the one of second T`,
        found.some((one) => one.id === id),
      )
    }
  }
  const card = (await ask('GET', `/api/v4/leads/${leads[2]}`)).body
  await borders('deals', '/api/v4/leads', 'leads', card.id, card.updated_at)
  const one = (await ask('GET', `/api/v4/tasks/${tasks[0]}`)).body
  await borders('tasks', '/api/v4/tasks', 'tasks', one.id, one.updated_at)
  const events = `/api/v4/events?filter[entity]=lead&filter[entity_id][]=${leads[2]}&filter[type]=lead_added`
  const born = first(await ask('GET', events), 'events')
  await borders('events', events, 'events', born?.id, born?.created_at)

  /* A tie moves no `updated_at`, and each side hears of it. */
  await Bun.sleep(2100)
  const moments = async () =>
    Promise.all(
      [`leads/${lead}`, `contacts/${contacts[0]}`].map(
        async (path) => (await ask('GET', `/api/v4/${path}`)).body.updated_at,
      ),
    )
  const before = await moments()
  const linked = now() - 1
  await ask('POST', `/api/v4/leads/${lead}/link`, [{ to_entity_id: contacts[0], to_entity_type: 'contacts' }])
  tellOf('a tie moves no updated_at', JSON.stringify(await moments()) === JSON.stringify(before))
  const since = `filter[created_at][from]=${linked}`
  /* amo writes its events a moment after, now and then several seconds: one for each side is waited for. */
  const told = async (types: string, tries = 10): Promise<string[]> => {
    const seen = rows(await ask('GET', `/api/v4/events?filter[type]=${types}&${since}&limit=250`), 'events')
      .map(
        (event) =>
          `${event.type} ${event.entity_type} ${side.names.get(event.entity_id) ?? '<another>'} ${[...event.value_before, ...event.value_after].map((value: Json) => value.link?.entity.type).join()}`,
      )
      .toSorted()
    if (seen.length >= 2 || tries === 0) return seen
    await Bun.sleep(1000)
    return told(types, tries - 1)
  }
  tellOf('events of a tie', await told('entity_linked'))
  await ask('POST', `/api/v4/leads/${lead}/unlink`, [{ to_entity_id: contacts[0], to_entity_type: 'contacts' }])
  tellOf('events of an untying', await told('entity_unlinked'))

  /* What a deletion takes with it, and what a restore brings back. */
  const deletedAt = now() - 1
  await ask('POST', '/ajax/leads/multiple/delete/', new URLSearchParams({ 'ID[]': String(lead) }))
  await Bun.sleep(3000)
  const ofTasks = `filter[id][]=${tasks[0]}&filter[id][]=${tasks[1]}&order[id]=asc`
  tellOf('tasks of a deleted deal', await named(`/api/v4/tasks?${ofTasks}`, 'tasks'))
  tellOf('notes of a deleted deal', await named(`/api/v4/leads/notes?filter[entity_id][]=${lead}`, 'notes'))
  const gone = async (from_: number) =>
    rows(await ask('GET', `/api/v4/events?filter[created_at][from]=${from_}&limit=250`), 'events')
      .filter((event) => /(?:_deleted|_restored)$/u.test(event.type))
      .map((event) => {
        const noteId: unknown = [...event.value_after, ...event.value_before][0]?.note?.id
        const whose = side.names.get(event.entity_id) ?? '<another>'
        return `${event.type} ${whose} ${side.names.get(Number(noteId)) ?? ''}`
      })
      .toSorted()
  tellOf('events of a deletion', await gone(deletedAt))
  const bin = `/api/v4/leads?with=only_deleted&filter[id][]=${lead}`
  tellOf('the bin', await named(bin, 'leads'))
  await ask('POST', '/ajax/restore/leads/', new URLSearchParams({ 'IDS[]': String(lead) }))
  await Bun.sleep(3000)
  tellOf('tasks after a restore', await named(`/api/v4/tasks?${ofTasks}`, 'tasks'))
  tellOf('events after a restore', await gone(deletedAt))

  /* The late types: the account knows them, and an unknown one is refused by its name, the first alone. */
  const types = new Set(rows(await ask('GET', '/api/v4/events/types'), 'events_types').map(({ key }) => key))
  tellOf(
    'late event types the account knows',
    LATE.filter((type) => types.has(type)),
  )
  const refused = await ask('GET', '/api/v4/events?filter[type]=incoming_call,lib_no_such,lib_nor_this')
  tellOf('an unknown event type', [refused.status, refused.body?.errors])

  /* A load of events may name several entities at once. */
  const both = `filter[entity][]=lead&filter[entity][]=contact&filter[created_at][from]=${from}&limit=250`
  const entities = rows(await ask('GET', `/api/v4/events?${both}`), 'events').map(({ entity_type }) => entity_type)
  tellOf(
    'events of two entities at once',
    [...new Set(entities)].toSorted((a, b) => String(a).localeCompare(String(b))),
  )

  /* By `updated_at` a silent window is asked: obeyed both ways by cards and notes, upwards alone by tasks. */
  for (const path of [`leads/${leads[1]}`, `contacts/${contacts[1]}`, `leads/${leads[0]}`, `contacts/${contacts[0]}`]) {
    await Bun.sleep(1100)
    await ask('PATCH', `/api/v4/${path}`, { name: 'LIB walk ordered' })
  }
  for (const [what, path, key] of [
    ['leads', '/api/v4/leads', 'leads'],
    ['contacts', '/api/v4/contacts', 'contacts'],
    ['tasks', '/api/v4/tasks', 'tasks'],
  ] as const) {
    const changedSince = `filter[updated_at][from]=${from}&filter[updated_at][to]=${now() + 5}`
    for (const direction of ['asc', 'desc']) {
      tellOf(
        `${what} by time, ${direction}`,
        await named(`${path}?${changedSince}&order[updated_at]=${direction}`, key),
      )
    }
  }

  await ask('DELETE', `/api/v4/leads/unsorted/${uid}/decline`, {})
}

/** The walk at work: a load, the changes after it, what it asks after the events, and what is asked by ids. */
async function work(amo: Amo): Promise<Json> {
  const from = now() - 2
  const walk = createWalk(amo, { pageSize: 5, windowItems: 8, with: { leads: ['contacts'] } })
  const told: Json = {}
  const contacts = await amo.contacts.createMany(
    Array.from({ length: 7 }, (_, place) => ({ name: `LIB work ${place}` })),
  )
  const leads = await amo.leads.createMany(
    Array.from({ length: 11 }, (_, place) => ({
      name: `LIB work ${place}`,
      contacts: [contacts[place % contacts.length]?.id ?? 0],
    })),
  )
  await amo.companies.createMany([{ name: 'LIB work' }])
  const tasks = await amo.tasks.createMany(
    Array.from({ length: 7 }, (_, place) => ({
      text: `LIB work ${place}`,
      complete_till: now() + 86_400,
      entity_type: 'leads' as const,
      entity_id: leads[place]?.id ?? 0,
    })),
  )
  made.tasks.push(...tasks.map(({ id }) => id))
  const notes = amo.leads.notes(leads[1]?.id ?? 0)
  for (let place = 0; place < 8; place += 1) {
    await notes.add({ note_type: 'common', params: { text: `LIB work ${place}` } })
  }
  /* A contact that will be merged into the first, with a note of its own. */
  const merged = contacts[5]?.id ?? 0
  const kept = await amo.contacts.notes(merged).add({ note_type: 'common', params: { text: 'LIB work merged' } })
  const request = await amo.unsorted.addForm({
    source_name: 'LIB work',
    source_uid: `LIB-work-${from}`,
    created_at: now(),
    metadata: { form_id: 'lib', form_name: 'LIB', form_page: 'https://example.com', form_sent_at: now() },
    lead: { name: 'LIB work incoming' },
  })
  const ours = new Set<number>([...leads, ...contacts, ...tasks].map(({ id }) => id))

  const namesOf = (kind: string, created: readonly { id: number }[]) =>
    created.map(({ id }, place) => [id, `${kind} ${place}`] as const)
  const names = new Map([
    ...namesOf('deal', leads),
    ...namesOf('contact', contacts),
    ...namesOf('task', tasks),
    [kept.id, 'the merged note'] as const,
  ])
  const called = (ids: readonly number[]) => ids.map((id) => names.get(id) ?? '<another>').toSorted()

  /* What each feed gives of what has been made, by name or text. */
  const nameOf = (step: Steps<Feed>, item: object): string | undefined => {
    if (step.feed === 'unsorted') return Reflect.get(item, 'uid') === request.uid ? 'the request' : undefined
    const text: unknown =
      step.feed === 'events'
        ? Reflect.get(item, 'type')
        : (Reflect.get(item, 'name') ?? Reflect.get(item, 'text') ?? Reflect.get(Reflect.get(item, 'params'), 'text'))
    if (step.feed === 'events') return ours.has(Reflect.get(item, 'entity_id')) ? String(text) : undefined
    return typeof text === 'string' && text.startsWith('LIB work') ? text : undefined
  }
  const read = async (cursors: Cursor[], by = walk) => {
    const found = new Map<string, Set<string>>()
    const gone: Gone[] = []
    for await (const step of by.run(cursors)) {
      const feed = step.isFollowUp ? `after events: ${step.feed}` : step.feed
      const seen = found.get(feed) ?? new Set<string>()
      found.set(feed, seen)
      for (const item of step.items) {
        const label = nameOf(step, item)
        if (label !== undefined)
          seen.add(step.feed === 'events' ? `${label} ${Number(Reflect.get(item, 'entity_id'))}` : label)
      }
      gone.push(...step.gone)
      if (step.failure) seen.add(`failed ${step.failure.kind}`)
    }
    const result = Object.fromEntries(
      [...found].map(([feed, labels]) => [
        feed,
        feed === 'events' ? labels.size : [...labels].toSorted((a, b) => a.localeCompare(b)),
      ]),
    )
    return { result, gone, found }
  }

  const feeds = ['leads', 'contacts', 'companies', 'tasks', 'notes:leads', 'unsorted'] as const
  await Bun.sleep(5000)
  const loaded = await read([
    ...feeds.map((feed) => walk.load(feed, feed === 'unsorted' ? {} : { from })),
    walk.load('events', { from, types: ['lead_added', 'contact_added'] }),
  ])
  told.load = loaded.result

  await Bun.sleep(3000)
  /* The first pass of a cursor reads a day more, and the day of this account is full of other runs: it is taken before
     anything changes, in full pages, and the tick after it reads what has been done since. */
  const ticking = createWalk(amo, { with: { leads: ['contacts'] } })
  let cursor = ticking.changes('events', { overlap: 0 })
  for await (const step of ticking.run([cursor])) cursor = step.cursor
  await Bun.sleep(2000)
  await amo.leads.update(leads[2]?.id ?? 0, { name: 'LIB work changed' })
  await amo.leads.link(leads[3]?.id ?? 0, { contacts: [contacts[6]?.id ?? 0] })
  await createPrivate(amo).remove('leads', [leads[4]?.id ?? 0])
  await createPrivate(amo).duplicates.merge('contacts', [contacts[0]?.id ?? 0, merged])
  /* A call of an hour ago that is added now: only the reading back of the late types can find its event. */
  const heard = leads[5]?.id ?? 0
  const call = { uniq: `LIB-${from}`, duration: 5, source: 'LIB', phone: '375290000001' }
  await amo.leads.notes(heard).add({ note_type: 'call_in', params: call, created_at: now() - 3600 })
  await Bun.sleep(3000)
  /* The reading back comes once an hour: this cursor is made to believe the hour has passed. */
  const changed = await read([{ ...cursor, lateAt: (cursor.lateAt ?? 0) - 3600 }], ticking)
  told['a call added late is read'] = changed.found.get('events')?.has(`incoming_call ${heard}`) ?? false
  for (const [feed, labels] of Object.entries(changed.result)) {
    if (feed !== 'events') told[feed] = labels
  }
  /* A step may say it again, as it may give an item again. */
  const gone = new Set(changed.gone.filter(({ id }) => names.has(id)).map(({ feed, id }) => `${feed} ${names.get(id)}`))
  told['after events: gone'] = [...gone].toSorted((a, b) => a.localeCompare(b))

  for await (const by of walk.byIds(
    'leads',
    leads.map(({ id }) => id),
  )) {
    told['byIds: missing'] = called(by.missing.map(Number))
    told['byIds: found'] = by.items.length
  }

  if (request.uid) await amo.unsorted.decline(request.uid)
  return told
}

export const walking: Section = {
  talk,
  work,
  async cleanUp(real) {
    const form = new URLSearchParams(made.tasks.map((id) => ['ID[]', String(id)]))
    if (made.tasks.length > 0) await real.ask('POST', '/ajax/todo/multiple/delete/', form)
  },
}
