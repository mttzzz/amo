import { createFiles } from '../../src/files/index.ts'
import type { Job, MergeReceipt } from '../../src/private/index.ts'
import { NOBODY, type Stand } from './private-stand.ts'
import { type Json, refusal } from './side.ts'

/* The part of the `private` section where much is done at once: duplicates, jobs, incoming requests, the calendar. */

const OPTIONS = ['Red', 'Green'].map((value, sort) => ({ value, sort: sort + 1 }))
const PLAIN = ['text', 'numeric', 'checkbox', 'date', 'date_time', 'url', 'textarea', 'birthday', 'streetaddress']
const LISTS = ['select', 'multiselect', 'radiobutton']
const PARTED = ['smart_address', 'legal_entity']

/* One value of each kind for the card `n`, 1 or 2. */
function valuesFor(n: number): Record<string, unknown> {
  const own = n === 1 ? 'Red' : 'Green'
  return {
    text: `a "${n}" <b> & c`,
    numeric: n * 1.5,
    checkbox: true,
    date: `2026-0${n}-15`,
    date_time: new Date((1_800_000_000 + n * 17) * 1000).toISOString(),
    url: `https://example.com/${n}`,
    textarea: `two\nlines ${n}`,
    birthday: `1990-0${n}-02`,
    streetaddress: `street ${n}`,
    select: own,
    multiselect: [own],
    radiobutton: own,
    smart_address: [{ enum_code: 'city', value: `city ${n}` }],
    legal_entity: [{ value: { name: `firm ${n}`, vat_id: String(n) } }],
  }
}

/* What a card holds, told by names: every value of every field, and its ties. */
async function contactNow({ amo, label }: Stand, id: number): Promise<unknown> {
  const card = await amo.contacts.get(id, { with: ['leads', 'catalog_elements'] })
  if (!card) return 'gone'
  const open = []
  for await (const { items } of amo.tasks.pages({ entity_type: 'contacts', entity_id: [id] })) open.push(...items)
  const notes = []
  for await (const { items } of amo.contacts.notes(id).pages()) notes.push(...items)
  const fields = (card.custom_fields_values ?? [])
    .map((field) => [
      /* amo names its own fields in the account's language. */
      field.field_code ?? field.field_name,
      field.values
        .map(({ value, enum_code }: Json) =>
          typeof value === 'object' && value !== null
            ? JSON.stringify(Object.entries(value).filter(([, part]) => part !== null))
            : `${String(value)}${enum_code ? ` ${String(enum_code)}` : ''}`,
        )
        .toSorted(),
    ])
    .toSorted(([a], [b]) => String(a).localeCompare(String(b)))
  return {
    name: card.name,
    responsible: label.of(card.responsible_user_id),
    fields,
    tags: card._embedded?.tags?.map((tag) => tag.name).toSorted(),
    companies: label.all(card._embedded?.companies?.map((one) => one.id) ?? []),
    leads: label.all(card._embedded?.leads?.map((one) => one.id) ?? []),
    elements: card._embedded?.catalog_elements?.map((one: Json) => one.metadata.quantity),
    tasks: open.map((task) => task.text ?? '').toSorted((a, b) => a.localeCompare(b)),
    notes: notes.length,
    files: (await createFiles(amo).of('contacts', id).all()).length,
  }
}

async function leadNow({ amo, label }: Stand, id: number): Promise<unknown> {
  const card = await amo.leads.get(id, { with: ['contacts', 'catalog_elements'] })
  if (!card) return 'gone'
  return {
    name: card.name,
    price: card.price,
    stage: label.of(card.status_id),
    reason: card.loss_reason_id ? 'given' : 'none',
    fields: card.custom_fields_values?.map((field) => [field.field_name, field.values.map(({ value }) => value)]),
    contacts: label.all(card._embedded?.contacts?.map((one) => one.id) ?? []),
    elements: card._embedded?.catalog_elements
      ?.map((one: Json) => one.metadata.quantity)
      .toSorted((a: number, b: number) => a - b),
  }
}

export async function duplicates(stand: Stand): Promise<Json> {
  const { amo, own, label, pipeline, first } = stand
  const types = [...PLAIN, ...LISTS, ...PARTED]
  await amo.fields('contacts').createMany(
    types.map((type) => ({
      type: type as 'text',
      name: `LIB ${type}`,
      ...(LISTS.includes(type) && { enums: OPTIONS }),
    })),
  )
  const known = await amo.fields('contacts').all()
  const filled = (n: number) =>
    Object.fromEntries(
      Object.entries(valuesFor(n)).map(([type, value]) => [
        known.find((field) => field.name === `LIB ${type}`)!.id,
        value,
      ]),
    )
  const make = async (name: string, id: number) => label.put(name, id)
  const firm = await make('dup firm', (await amo.companies.create({ name: 'LIB dup firm' })).id)
  const one = await make(
    'dup one',
    (
      await amo.contacts.create({
        name: 'LIB dup "one"',
        tags: ['LIB one'],
        fields: { ...filled(1), PHONE: ['+375290000021', '+375290000022'] },
      })
    ).id,
  )
  const two = await make(
    'dup two',
    (
      await amo.contacts.create({
        name: 'LIB dup two',
        tags: ['LIB two'],
        fields: { ...filled(2), PHONE: ['+375290000021', '+375290000023'], EMAIL: 'two@example.com' },
      })
    ).id,
  )
  const deal = async (name: string, status_id: number, more: Json = {}) =>
    label.put(name, (await amo.leads.create({ name, pipeline_id: pipeline, status_id, ...more })).id)
  const reason = (await amo.lossReasons.all())[0]!.id
  const kept = await deal('LIB dup deal', first)
  const lost = await deal('LIB dup lost', 143, { price: 500, loss_reason_id: reason })
  await amo.fields('leads').create({ type: 'text', name: 'LIB deal text' })
  const dealText = (await amo.fields('leads').all()).find((field) => field.name === 'LIB deal text')!.id
  await amo.leads.update(lost, { fields: { [dealText]: 'kept' } })
  const { id: list } = await amo.catalogs.create({ name: 'LIB dup list' })
  const [pen, cup] = await amo.catalogs.elements(list).createMany([{ name: 'LIB pen' }, { name: 'LIB cup' }])
  await amo.leads.link(kept, { contacts: [one], catalog_elements: [{ id: pen!.id, catalog_id: list, quantity: 2 }] })
  await amo.leads.link(lost, { contacts: [two], catalog_elements: [{ id: cup!.id, catalog_id: list, quantity: 3 }] })
  await amo.contacts.link(two, {
    companies: [firm],
    catalog_elements: [{ id: cup!.id, catalog_id: list, quantity: 4 }],
  })
  await amo.tasks.create({
    text: 'LIB dup task',
    complete_till: 1_900_000_000,
    entity_id: two,
    entity_type: 'contacts',
  })
  await amo.contacts.notes(two).add({ note_type: 'common', params: { text: 'LIB dup note' } })
  const files = createFiles(amo)
  const file = await files.upload(new TextEncoder().encode('LIB'), { file_name: 'LIB dup.txt' })
  await files.of('contacts', two).attach([file.uuid])

  /* amo counts doubles a little after the cards are made. */
  await Bun.sleep(4000)
  const found = await own.duplicates.find()
  const told: Json = {
    'doubles by phone': found && label.all(found.contacts),
    'other deals of a deal': label.all((await own.duplicates.ofLead(kept)) ?? []),
    'other deals of no deal': await own.duplicates.ofLead(NOBODY),
    'a merge with a card that is not': await refusal(own.duplicates.merge('contacts', [one, NOBODY])),
    'one before': await contactNow(stand, one),
    'two before': await contactNow(stand, two),
  }
  let early: MergeReceipt | undefined
  const receipt = await own.duplicates.merge('contacts', [one, two], {
    onReceipt: (given) => {
      early = given
    },
  })
  told['the receipt given first'] = early && [
    label.all(early.merged),
    early.hash === undefined,
    early.before.map((card) => card.name),
  ]
  told.merged = await contactNow(stand, one)
  told['the other after the merge'] = await contactNow(stand, two)
  told.history = (await own.duplicates.history('contacts', one)).map((past) => label.all(past.merged))
  await own.duplicates.undo(receipt)
  told['one after the undo'] = await contactNow(stand, one)
  told['two after the undo'] = await contactNow(stand, two)
  told['undone twice'] = await refusal(own.duplicates.undo(receipt))

  /* What the walk stands on: a completed task comes to the kept deal with its old times. */
  const due = { complete_till: 1_900_000_000, entity_id: lost, entity_type: 'leads' as const }
  const [open, closed] = await amo.tasks.createMany([
    { ...due, text: 'LIB open' },
    { ...due, text: 'LIB closed' },
  ])
  await amo.tasks.complete(closed!.id, 'LIB done')
  const timesBefore = new Map(
    [await amo.tasks.get(open!.id), await amo.tasks.get(closed!.id)].map((task) => [task?.text, task?.updated_at]),
  )
  await Bun.sleep(1100)
  const joined = await own.duplicates.merge('leads', [kept, lost], { prefer: { status: lost } })
  told['deals merged'] = await leadNow(stand, kept)
  const copies: string[] = []
  for await (const { items } of amo.tasks.pages({ entity_type: 'leads', entity_id: [kept] }))
    for (const task of items) {
      const isMoved = task.updated_at !== timesBefore.get(task.text)
      copies.push(
        `${task.text} done ${task.is_completed}, moved ${isMoved}, anew ${task.id !== open!.id && task.id !== closed!.id}`,
      )
    }
  told['tasks of the merged deals'] = copies.toSorted()
  await own.duplicates.undo(joined)
  told['deals after the undo'] = [await leadNow(stand, kept), await leadNow(stand, lost)]

  const other = label.put('dup firm two', (await amo.companies.create({ name: 'LIB dup firm two' })).id)
  const companies = await own.duplicates.merge('companies', [firm, other], { prefer: { name: other } })
  told['companies merged'] = [(await amo.companies.get(firm))?.name, (await amo.companies.get(other)) === null]
  await own.duplicates.undo({ hash: companies.hash! })
  told['companies after amo’s own undo'] = [
    (await amo.companies.get(firm))?.name,
    (await amo.companies.get(other))?.name,
  ]
  await files.remove(file.uuid)
  return told
}

async function deals(stand: Stand, count: number, word: string): Promise<number[]> {
  const { amo, label, pipeline, first } = stand
  const ids = []
  for (let n = 0; n < count; n += 1) {
    const name = `LIB ${word} ${n}`
    ids.push(label.put(name, (await amo.leads.create({ name, pipeline_id: pipeline, status_id: first })).id))
  }
  return ids
}

export async function jobs(stand: Stand): Promise<Json> {
  const { amo, own, label, pipeline, second, other } = stand
  const [a, b, c] = (await deals(stand, 3, 'job')) as [number, number, number]
  for (const type of ['text', 'select', 'multiselect', 'date', 'checkbox', 'numeric'] as const) {
    await amo.fields('leads').create({
      type: type as 'text',
      name: `LIB job ${type}`,
      ...((type === 'select' || type === 'multiselect') && { enums: OPTIONS }),
    })
  }
  const known = await amo.fields('leads').all()
  const field = (type: string) => known.find((one) => one.name === `LIB job ${type}`)!.id
  const seen = async (id: number) => {
    const card = await amo.leads.get(id)
    if (!card) return 'gone'
    return {
      stage: label.of(card.status_id),
      responsible: label.of(card.responsible_user_id),
      tags: card._embedded?.tags?.map((tag) => tag.name).toSorted(),
      fields: (card.custom_fields_values ?? [])
        .map(
          (one) =>
            `${one.field_name}=${one.values
              .map(({ value }) => String(value))
              .toSorted()
              .join()}`,
        )
        .toSorted(),
    }
  }
  const run = async (job: Job | null) => {
    const outcome = await job!.wait()
    return { ...outcome, unchanged: outcome.unchanged.map((id) => (id === NOBODY ? 'nobody' : label.of(id))) }
  }
  const told: Json = {
    'a stage': await run(await own.jobs.stage([a, b, NOBODY], { pipeline_id: pipeline, status_id: second })),
    'a responsible person': await run(await own.jobs.responsible('leads', [a, b], other)),
    'tags added': await run(await own.jobs.tags('leads', [a, b], { add: ['LIB job', 'LIB old'] })),
    'a tag taken off': await run(await own.jobs.tags('leads', [a], { remove: ['LIB old'] })),
    'fields written': await run(
      await own.jobs.fields('leads', [a, b], {
        [field('text')]: 'by a job',
        [field('select')]: 'Green',
        [field('multiselect')]: ['Red', 'Green'],
        [field('date')]: '2026-12-31',
        [field('checkbox')]: true,
        [field('numeric')]: 2.5,
      }),
    ),
    'a written deal': await seen(a),
    'fields cleared': await run(
      await own.jobs.fields('leads', [a], {
        [field('text')]: null,
        [field('select')]: null,
        [field('multiselect')]: null,
        [field('date')]: null,
        [field('checkbox')]: null,
        [field('numeric')]: null,
      }),
    ),
    'a cleared deal': await seen(a),
    /* For a card that is not there amo gives a reason at one time and none at another. */
    'tags of nobody': { ...(await run(await own.jobs.tags('leads', [NOBODY], { add: ['LIB job'] }))), errors: null },
    'a stage of nobody': await refusal(
      own.jobs.stage([NOBODY], { pipeline_id: pipeline, status_id: second }).then((job) => job!.wait()),
    ),
    'a tag that is nothing': await refusal(own.jobs.tags('leads', [a], { add: ['\u{1F600}'] })),
  }
  /* A field removed since the client has read it: amo's job would pass over it and call itself done. */
  const { id: passing } = await amo.fields('leads').create({ type: 'text', name: 'LIB job gone' })
  await amo.directory.fields('leads')
  await amo.transport.send('DELETE /api/v4/leads/custom_fields/{id}', { path: { id: passing } })
  /* The number of the field is each account's own. */
  told['a removed field'] = String(await refusal(own.jobs.fields('leads', [a], { [passing]: 'x' }))).replaceAll(
    String(passing),
    '<gone>',
  )
  const filter = { statuses: [{ pipeline_id: pipeline, status_id: second }] }
  told['counted by a filter'] = await own.jobs.count(filter)
  const byFilter = await own.jobs.tags('leads', { filter }, { add: ['LIB filtered'] })
  told['tags by a filter'] = await run(byFilter)
  told['after the filter'] = [await seen(a), await seen(c)]
  told['the job again'] = (await own.jobs.get(byFilter!.id))?.state
  told['a job that is not'] = await own.jobs.get(1)
  told.removed = await run(await own.jobs.remove('leads', [c, NOBODY]))
  told['the removed deal'] = await seen(c)
  return told
}

export async function incoming({ amo, own, label, pipeline, second, other }: Stand): Promise<Json> {
  const now = Math.floor(Date.now() / 1000)
  const leads = []
  for (let n = 0; n < 3; n += 1) {
    const request = await amo.unsorted.addForm({
      source_name: 'LIB private',
      source_uid: `lib-private-${now}-${n}`,
      created_at: now,
      pipeline_id: pipeline,
      metadata: { form_id: 'lib', form_name: 'LIB', form_page: 'https://example.com', form_sent_at: now },
      lead: { name: `LIB request ${n}` },
    })
    const { _embedded } = (await amo.unsorted.get(request.uid))!
    leads.push(label.put(`request ${n}`, _embedded.leads![0]!.id))
  }
  const [a, b, c] = leads as [number, number, number]
  const seen = async (id: number) => {
    const card = await amo.leads.get(id)
    return card ? [label.of(card.status_id), label.of(card.responsible_user_id)] : 'gone'
  }
  return {
    'a stage that is not': await refusal(own.unsorted.accept([a], { status_id: NOBODY })),
    'two accepted and one that is not': label.all(
      await own.unsorted.accept([a, b, NOBODY], { status_id: second, user_id: other }),
    ),
    'an accepted one': await seen(a),
    'accepted again': label.all(await own.unsorted.accept([a])),
    'one declined': label.all(await own.unsorted.decline([c])),
    'the declined one': await seen(c),
  }
}

export async function tasks(stand: Stand): Promise<Json> {
  const { amo, own, label, pipeline, first, me, other } = stand
  const [deal] = (await deals(stand, 1, 'calendar')) as [number]
  const contact = (await amo.contacts.create({ name: 'LIB "quoted" <man> & co' })).id
  const company = (await amo.companies.create({ name: 'LIB calendar firm' })).id
  /* Noon of 10.03.2027 and of the day after, in any zone of Europe. */
  const day = Date.parse('2027-03-10T09:00:00Z') / 1000
  const make = async (text: string, more: Json) =>
    label.put(text, (await amo.tasks.create({ text, complete_till: day, responsible_user_id: me, ...more })).id)
  const a = await make('LIB cal "deal" <b> & c', { entity_id: deal, entity_type: 'leads' })
  const b = await make('LIB cal contact', { entity_id: contact, entity_type: 'contacts', task_type_id: 2 })
  const c = await make('LIB cal company', {
    entity_id: company,
    entity_type: 'companies',
    complete_till: day + 86_400,
    responsible_user_id: other,
  })
  const d = await make('LIB cal alone', { complete_till: day + 60 })
  const days = async (options: Json = {}) => {
    const found = []
    const asked = { from: '2027-03-10', to: '2027-03-11', ...options }
    for await (const one of own.tasks.calendar(asked)) {
      /* Of one moment amo keeps no order of its own: it changes with the filter. */
      const items = one.items.toSorted((x, y) => x.complete_till - y.complete_till || x.text.localeCompare(y.text))
      found.push([
        one.day,
        items.map((task) => [
          task.text,
          task.complete_till - day,
          task.task_type_id,
          task.is_completed,
          label.of(task.responsible.id),
          task.entity && [task.entity.type, task.entity.name],
        ]),
        one.rejected.length,
      ])
    }
    return found
  }
  return {
    'two days': await days(),
    'of one person': await days({ responsible_user_id: other }),
    'of one kind': await days({ task_type_id: 2 }),
    'of a stage': await days({ statuses: [{ pipeline_id: pipeline, status_id: first }] }),
    'closed and one that is not': (await own.tasks.close([a, b, NOBODY])).map((id) =>
      id === NOBODY ? 'nobody' : label.of(id),
    ),
    'closed again': label.all(await own.tasks.close([a])),
    'the closed ones': await days({ is_completed: true }),
    'all of them': await days({ is_completed: 'any' }),
    'handed over': (await own.tasks.reassign([b, d, NOBODY], other)).map((id) =>
      id === NOBODY ? 'nobody' : label.of(id),
    ),
    'of the other person': await days({ responsible_user_id: other, is_completed: 'any' }),
    deleted: label.all(await own.tasks.remove([a, b, c, d])),
    'nothing left': await days({ is_completed: 'any' }),
  }
}
