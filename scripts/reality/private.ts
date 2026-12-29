import { type Amo, isAmoError } from '../../src/index.ts'
import { createPrivate } from '../../src/private/index.ts'
import { duplicates, incoming, jobs, tasks } from './private-many.ts'
import { labelsOf, NOBODY, type Stand } from './private-stand.ts'
import { type Json, refusal, type Section, type Side } from './side.ts'

/* AMO'S OWN PAGE: every call of `/private` but the one that writes to people, on things of our own. Answers are told by
   names, not ids. A part that fails says so and the others go on. */

async function stand(amo: Amo): Promise<Stand> {
  const own = createPrivate(amo)
  const label = labelsOf()
  const me = (await amo.account.get()).current_user_id!
  const other = (await own.people()).find((person) => person.id !== me)!.id
  const pipeline = await amo.pipelines.create({
    name: 'LIB private',
    sort: 90,
    is_main: false,
    is_unsorted_on: true,
    statuses: [
      { name: 'LIB one', sort: 10 },
      { name: 'LIB two', sort: 20 },
    ],
  })
  const stage = (name: string) =>
    label.put(name, pipeline._embedded.statuses.find((status) => status.name === name)!.id)
  return {
    amo,
    own,
    label,
    me: label.put('me', me),
    other: label.put('other', other),
    pipeline: label.put('pipeline', pipeline.id),
    first: stage('LIB one'),
    second: stage('LIB two'),
  }
}

async function reads({ amo, own, label, pipeline, first, second }: Stand): Promise<Json> {
  const people = await own.people()
  const account = await own.account()
  const limits = await own.limits()
  const pictured = people.find((person) => person.avatar)
  const image = pictured?.avatar ? await own.avatar(pictured.avatar) : null
  await image?.body?.cancel()

  const { id: firm } = await amo.companies.create({ name: 'LIB search firm' })
  const { id: person } = await amo.contacts.create({ name: 'LIB search man', fields: { PHONE: '+375290000011' } })
  /* The search remembers for a while what has been deleted: these deals have names of this run. */
  const run = `${Date.now() % 1_000_000}`
  const make = async (name: string, status_id: number, price: number) =>
    label.put(name, (await amo.leads.create({ name, price, pipeline_id: pipeline, status_id })).id)
  const a = await make(`LIB sum${run} a`, first, 100)
  await make(`LIB sum${run} b`, first, 50)
  await make(`LIB sum${run} c`, second, 7)
  await amo.leads.link(a, { contacts: [person] })
  label.put('firm', firm)
  label.put('man', person)
  /* The search of the header learns of a new card after a moment. */
  await Bun.sleep(4000)
  const found = await own.search('80290000011')
  const named = await own.search(`LIB sum${run}`)
  const sums = await own.sums(pipeline, [first, second])

  const source = await amo.sources
    .create({ name: 'LIB source', external_id: 'lib-private', pipeline_id: pipeline })
    .catch(() => null)
  let renamed: unknown = 'no source of ours'
  if (source) {
    await own.renameSource(source.id, 'LIB source renamed')
    renamed = (await amo.sources.get(source.id))?.name
    await amo.sources.remove(source.id)
  }

  return {
    'people: me among them, each with a name': [
      people.some((one) => label.of(one.id) === 'me'),
      people.every((one) => one.name !== ''),
    ],
    'what a person is told by': Object.keys(people[0] ?? {}).toSorted(),
    'parts of the account at once': Object.keys(account).toSorted(),
    limits: Object.fromEntries(Object.entries(limits).map(([key, value]) => [key, Object.keys(value).toSorted()])),
    'a picture': image?.headers.get('content-type')?.split('/')[0] ?? 'none',
    'a picture of nobody': await own.avatar('/v3/users/00000000-0000-4000-8000-000000000000/avatar/'),
    'a phone with another prefix': [
      found.contacts.items.map((one) => one.name),
      found.leads.items.map((one) => one.name?.replace(run, '')),
    ],
    'deals found by words': [
      named.leads.total,
      named.leads.items.map((one) => one.name?.replace(run, '')).toSorted((x, y) => String(x).localeCompare(String(y))),
    ],
    'sums of the stages': [...sums].map(([stage, { count, total_price }]) => [label.of(stage), count, total_price]),
    'sums of a stage that is not': await refusal(own.sums(pipeline, [NOBODY])),
    'a source renamed': renamed,
    'a source that is not': await refusal(own.renameSource(NOBODY, 'LIB')),
  }
}

async function removal({ amo, own, label }: Stand): Promise<Json> {
  const deal = async (name: string) => label.put(name, (await amo.leads.create({ name })).id)
  const a = await deal('LIB rm a')
  const b = await deal('LIB rm b')
  const c = await deal('LIB rm c')
  const contact = label.put('LIB rm contact', (await amo.contacts.create({ name: 'LIB rm contact' })).id)
  const company = label.put('LIB rm company', (await amo.companies.create({ name: 'LIB rm company' })).id)
  const told: Json = {
    'a deal and one that is not': label.all(await own.remove('leads', [a, NOBODY])),
    'the same again': label.all(await own.remove('leads', [a])),
    gone: (await amo.leads.get(a)) === null,
    'a contact given as a company': [
      label.all(await own.remove('companies', [contact])),
      (await amo.contacts.get(contact))?.name,
    ],
    'one alive among dead': [label.all(await own.remove('leads', [a, b])), (await amo.leads.get(b)) === null],
    'back out of the bin, one of them never gone': await own.restore('leads', [a, b, c]),
    'restored twice': await own.restore('leads', [a]),
  }
  await own.remove('contacts', [contact])
  await own.remove('companies', [company])
  told['a contact and a company back'] = [
    await own.restore('contacts', [contact]),
    await own.restore('companies', [company]),
  ]

  const { id: task } = await amo.tasks.create({
    text: 'LIB rm task',
    complete_till: 1_900_000_000,
    entity_id: b,
    entity_type: 'leads',
  })
  const { id: note } = await amo.leads.notes(b).add({ note_type: 'common', params: { text: 'LIB rm note' } })
  told['a task'] = [await own.remove('tasks', [task, NOBODY]), await amo.tasks.get(task)]
  told['a note, twice'] = [await own.remove('notes', [note]), await own.remove('notes', [note])]

  const { id: list } = await amo.catalogs.create({ name: 'LIB rm list' })
  const { id: element } = await amo.catalogs.elements(list).create({ name: 'LIB rm element' })
  told['an element of a list'] = [
    await own.remove('catalog_elements', [element]),
    await own.remove('catalog_elements', [element]),
  ]
  told['a list'] = [await own.remove('catalogs', [list]), await own.remove('catalogs', [list])]

  await amo.leads.update(b, { tags: { add: ['LIB rm tag'] } })
  const tags = async () => {
    const found = []
    for await (const { items } of amo.tags('leads').pages({ query: 'LIB rm tag' })) found.push(...items)
    return found
  }
  const before = await tags()
  told['a tag off the account'] = [
    before.length,
    await own.remove(
      'tags',
      before.map((tag) => tag.id),
    ),
    await tags(),
  ]
  return told
}

async function walked<T extends { id: number; updated_at: number }>(pages: AsyncIterable<{ items: T[] }>) {
  const rows: T[] = []
  for await (const { items } of pages) rows.push(...items)
  return rows
}

async function oldLists({ amo, own, label }: Stand): Promise<Json> {
  const { id: firm } = await amo.companies.create({ name: 'LIB old firm' })
  const { id: person } = await amo.contacts.create({ name: 'LIB old man' })
  const { id: deal } = await amo.leads.create({ name: 'LIB old deal', price: 5, tags: ['LIB old tag'] })
  await amo.leads.link(deal, { contacts: [person], companies: [firm] })
  await amo.tasks.create({ text: 'LIB old task', complete_till: 1_900_000_000, entity_id: deal, entity_type: 'leads' })
  /* More than one page, written in a few seconds: many rows share one. */
  for (let part = 0; part < 3; part += 1) {
    const notes = Array.from({ length: 200 }, (_, index) => ({
      entity_id: deal,
      note_type: 'common' as const,
      params: { text: `LIB note ${part * 200 + index}` },
    }))
    await amo.notes('leads').addMany(notes)
  }
  const all = await walked(own.old.pages('notes', { type: 'leads', element_id: [deal] }))
  const latest = Math.max(...all.map((row) => row.updated_at))
  const earliest = Math.min(...all.map((row) => row.updated_at))
  const count = async (modifiedSince: number) =>
    (await walked(own.old.pages('notes', { type: 'leads', element_id: [deal], modifiedSince }))).length
  const atLatest = all.filter((row) => row.updated_at === latest).length
  const [lead] = await walked(own.old.pages('leads', { id: [deal] }))
  const [contact] = await walked(own.old.pages('contacts', { id: [person] }))
  const [company] = await walked(own.old.pages('companies', { id: [firm] }))
  const [task] = await walked(own.old.pages('tasks', { type: 'leads', element_id: [deal] }))
  label.put('old firm', firm)
  label.put('old man', person)
  label.put('old deal', deal)
  return {
    'notes walked, each once': [all.length, new Set(all.map((row) => row.id)).size],
    'since the first second': await count(earliest),
    'since the last second': (await count(latest)) === atLatest,
    'since the second after': await count(latest + 1),
    'deals since a moment to come': await walked(own.old.pages('leads', { modifiedSince: latest + 100_000 })),
    'an old deal': lead && {
      name: lead.name,
      sale: lead.sale,
      tags: lead.tags.map((tag) => tag.name),
      contacts: label.all(lead.contacts.id),
      company: label.of(lead.company?.id),
      main: label.of(lead.main_contact?.id),
      closed: lead.closed_at,
      reason: lead.loss_reason_id,
      fields: lead.custom_fields.length,
    },
    'an old contact': contact && {
      name: contact.name,
      leads: label.all(contact.leads.id),
      company: label.of(contact.company?.id),
      tags: contact.tags,
    },
    'an old company': company && { name: company.name, leads: label.all(company.leads.id) },
    'an old task': task && [task.text, task.element_type, label.of(task.element_id), task.is_completed, task.result],
    'nobody asked for': await walked(own.old.pages('leads', { id: [] })),
    'the task from its own second':
      task &&
      (await walked(own.old.pages('tasks', { element_id: [deal], type: 'leads', modifiedSince: task.updated_at })))
        .length,
    'a contact by id since its own second':
      contact && (await walked(own.old.pages('contacts', { id: [person], modifiedSince: contact.updated_at }))).length,
    'a contact by id since a moment to come': await walked(
      own.old.pages('contacts', { id: [person], modifiedSince: latest + 100_000 }),
    ),
  }
}

async function settings({ amo, own, pipeline }: Stand): Promise<Json> {
  const department = await own.departments.add('LIB private')
  await own.departments.rename(department.id, 'LIB private 2')
  const listed = async () =>
    (await amo.account.get({ with: ['users_groups'] }))._embedded?.users_groups
      ?.map((group) => group.name)
      .filter((name) => name.startsWith('LIB'))
  const named = await listed()
  const gone = [await own.departments.remove(department.id), await own.departments.remove(department.id)]
  const kind = await own.taskTypes.add({ name: 'LIB private', color: 'ff8f92', icon_id: 1 })
  const kinds = async () =>
    (await amo.account.get({ with: ['task_types'] }))._embedded?.task_types?.some((type) => type.id === kind)
  const added = await kinds()
  await own.taskTypes.remove([kind])

  await own.pipelines.archive(pipeline)
  const archived = (await amo.pipelines.get(pipeline))?.is_archive
  await own.pipelines.restore(pipeline)
  await own.cardLook.set(pipeline, {
    show_avatar: false,
    show_last_message: true,
    positions: [{ entity_type: 2, field_name: 'name' }, null],
  })
  const look = await own.cardLook.get(pipeline)

  const { id: list } = await amo.catalogs.create({ name: 'LIB tabs' })
  const tab = async () => (await own.tabs.list('leads')).find((one) => one.id === String(list))?.name
  const usual = await tab()
  await own.tabs.rename('leads', list, 'LIB tab')
  const renamed = await tab()
  const unlinked = [await own.tabs.unlink('leads', list), await own.tabs.unlink('leads', list)]
  const unknown = await refusal(own.tabs.rename('leads', 'lib_nobody', 'LIB'))
  await own.remove('catalogs', [list])

  return {
    'a department by its new name': named,
    'a department removed twice': gone,
    'a kind of task, there and gone': [added, await kinds()],
    'the archive': [archived, (await amo.pipelines.get(pipeline))?.is_archive],
    'the look written': [look?.show_avatar, look?.show_last_message, look?.positions.slice(0, 2)],
    'a tab of a list': [usual, renamed, unlinked],
    'a tab of nothing': unknown,
  }
}

async function correspondence({ own }: Stand): Promise<Json> {
  const session = await own.chats.session()
  const chat = []
  for await (const { items } of own.chats.messages('00000000-0000-4000-8000-000000000000')) chat.push(...items)
  return {
    'a token of the chats, of three days': [
      session.token !== '',
      Math.round((session.expired_at - Date.now() / 1000) / 86_400),
    ],
    'a chat that is not': chat,
    'a thread that is not': await own.mail.thread(NOBODY),
  }
}

async function work(amo: Amo): Promise<Json> {
  const made = await stand(amo)
  const told: Json = {}
  const parts = { reads, removal, oldLists, settings, correspondence, duplicates, jobs, incoming, tasks }
  for (const [name, part] of Object.entries(parts)) {
    try {
      for (const [what, answer] of Object.entries(await part(made))) told[`${name}: ${what}`] = answer
    } catch (error) {
      told[`${name}: FAILED`] = isAmoError(error)
        ? `${error.message} ${JSON.stringify(error.faults)}`
        : String(error instanceof Error ? error.stack : error)
    }
  }
  return told
}

/** Everything of ours that is no card, found by its name: a run that has died leaves nothing behind either. */
async function cleanUp({ ask }: Side, amo: Amo): Promise<void> {
  const own = createPrivate(amo)
  const list = async (path: string, key: string): Promise<Json[]> =>
    (await ask('GET', path)).body?._embedded?.[key] ?? []
  const ours = (items: Json[], by = 'name'): Json[] => items.filter((one) => String(one[by]).startsWith('LIB'))
  const left = ours(await list('/api/v4/tasks?limit=250', 'tasks'), 'text').map((one) => one.id)
  if (left.length > 0) await own.remove('tasks', left)
  for (const one of ours(await list('/api/v4/catalogs?limit=250', 'catalogs'))) await own.remove('catalogs', [one.id])
  for (const entity of ['leads', 'contacts', 'companies']) {
    const fields = `/api/v4/${entity}/custom_fields`
    for (const one of ours(await list(`${fields}?limit=250`, 'custom_fields')))
      await ask('DELETE', `${fields}/${one.id}`)
    const tags = ours(await list(`/api/v4/${entity}/tags?limit=250`, 'tags')).map((one) => one.id)
    if (tags.length > 0) await own.remove('tags', tags)
  }
  for (const one of ours(await list('/api/v4/leads/pipelines', 'pipelines')))
    await ask('DELETE', `/api/v4/leads/pipelines/${one.id}`)
  const account = (await ask('GET', '/api/v4/account?with=users_groups,task_types')).body?._embedded ?? {}
  for (const one of ours(account.users_groups ?? [])) await own.departments.remove(one.id)
  const kinds = ours(account.task_types ?? []).map((one) => one.id)
  if (kinds.length > 0) await own.taskTypes.remove(kinds)
}

export const privateMethods: Section = {
  seed: {
    users: [
      {
        id: 1001,
        name: 'Admin',
        avatar: '/v3/users/00000000-0000-4000-8000-00000000a001/avatar/?1',
        rights: { is_admin: true },
      },
      { id: 1002, name: 'Second', rights: { is_admin: true } },
    ],
    lossReasons: [{ id: 2001, name: 'Dear' }],
  },
  work,
  cleanUp,
}
