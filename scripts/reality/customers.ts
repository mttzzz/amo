import { type Amo, fieldValue } from '../../src/index.ts'
import { createPrivate } from '../../src/private/index.ts'
import { first, type Json, refusal, type Section, type Side, type Tell } from './side.ts'

/* BUYERS: switched off, then in both modes, then off again, as the account had them. */

const BUYERS = '/api/v4/customers'
const MODE = `${BUYERS}/mode`

/** What of a buyer is the same everywhere. */
const slim = (buyer: Json | undefined) =>
  buyer && {
    ...buyer,
    next_date: typeof buyer.next_date,
    status_id: undefined,
    custom_fields_values: (buyer.custom_fields_values ?? []).map((one: Json) => [one.field_code, one.values]),
  }
const names = (body: any, list: string) => body?._embedded?.[list]?.map((one: Json) => one.name) ?? null

async function talk(side: Side, tell: Tell): Promise<void> {
  const { ask, name } = side
  const say = async (what: string, method: string, path: string, body?: unknown) => {
    const reply = await ask(method, path, body)
    tell(what, reply)
    return reply
  }
  /* A refusal of single ones and a `request_id` name by a string, which a name cannot reach. */
  const masked = (body: unknown): unknown =>
    JSON.parse([...side.names].reduce((text, [id, as]) => text.replaceAll(`"${id}"`, `"${as}"`), JSON.stringify(body)))
  const sayMasked = async (what: string, method: string, path: string, body?: unknown) => {
    const reply = await ask(method, path, body)
    tell(what, { ...reply, body: reply.body === '' ? '' : masked(reply.body) })
    return reply
  }
  /** Only the status, and of a refusal its words. */
  const judge = async (what: string, method: string, path: string, body?: unknown) => {
    const reply = await ask(method, path, body)
    tell(what, { ...reply, body: reply.status < 300 ? 'taken' : reply.body })
    return reply
  }

  const account = (await ask('GET', '/api/v4/account')).body
  name('<account>', account.id)
  name('<me>', account.current_user_id)
  const remove = async (what: string, id: number) => {
    const form = new URLSearchParams([['request[customers][delete][]', String(id)]])
    const reply = await ask('POST', '/ajax/v1/customers/set/', form)
    const told = reply.body?.response ?? reply.body
    tell(what, { ...reply, body: masked({ ...told, server_time: typeof told?.server_time }) })
  }
  const contact = name(
    '<contact>',
    first(await ask('POST', '/api/v4/contacts', [{ name: 'LIB contact' }]), 'contacts')?.id,
  )
  const company = name(
    '<company>',
    first(await ask('POST', '/api/v4/companies', [{ name: 'LIB company' }]), 'companies')?.id,
  )

  /* Switched off: what refuses, and what is silent. */
  for (const path of [
    '',
    '/1',
    '/statuses',
    '/statuses/1',
    '/segments',
    '/segments/1',
    '/transactions',
    '/transactions/1',
    '/1/transactions',
    '/1/transactions/1',
    '/1/subscriptions',
    '/1/notes',
    '/1/links',
    '/custom_fields',
    '/segments/custom_fields',
  ]) {
    await say(`off: GET ${path}`, 'GET', `${BUYERS}${path}`)
  }
  await say('off: a buyer', 'POST', BUYERS, [{ name: 'LIB off' }])
  await say('off: a change', 'PATCH', `${BUYERS}/1`, { name: 'x' })
  await say('off: points', 'POST', `${BUYERS}/1/bonus_points`, { earn: 1 })
  await say('off: a purchase', 'POST', `${BUYERS}/1/transactions`, [{ price: 1 }])
  await say('off: a segment', 'POST', `${BUYERS}/segments`, [{ name: 'LIB off' }])
  await say('off: a purchase removed', 'DELETE', `${BUYERS}/transactions/1`)
  await say('off: a status', 'POST', `${BUYERS}/statuses`, [{ name: 'LIB off', color: '#fffeb2' }])
  await say('off: a status removed', 'DELETE', `${BUYERS}/statuses/1`)
  await say('off: a segment changed', 'PATCH', `${BUYERS}/segments/1`, { name: 'x' })
  await say('off: a segment removed', 'DELETE', `${BUYERS}/segments/1`)
  await say('off: a tie', 'POST', `${BUYERS}/1/link`, [{ to_entity_id: contact, to_entity_type: 'contacts' }])
  await say('mode of nothing', 'PATCH', MODE, {})
  await say('mode that is not', 'PATCH', MODE, { mode: 'nope', is_enabled: true })

  /* Segments. */
  await say('segments on', 'PATCH', MODE, { mode: 'segments', is_enabled: true })
  /* A new segment buys at the price of the list of products. */
  const lists: Json[] = (await ask('GET', '/api/v4/catalogs?limit=250')).body._embedded.catalogs
  const goods = lists.find((list) => list.type === 'products')
  const fields: Json[] = (await ask('GET', `/api/v4/catalogs/${goods?.id}/custom_fields?limit=250`)).body._embedded
    .custom_fields
  name('<price>', fields.find((field) => field.code === 'PRICE')?.id)
  await say('no buyers', 'GET', BUYERS)
  await say('no segments', 'GET', `${BUYERS}/segments`)
  await say('statuses in the mode of segments', 'GET', `${BUYERS}/statuses`)
  await say('no purchases', 'GET', `${BUYERS}/transactions`)
  await say('a segment of a wrong colour', 'POST', `${BUYERS}/segments`, [{ name: 'LIB', color: 'nope' }])
  await say('a segment without a name', 'POST', `${BUYERS}/segments`, [{}])
  const made = await say('a segment', 'POST', `${BUYERS}/segments`, [{ name: 'LIB gold', color: '10599d' }])
  /* Ids of segments are small: `name` would take one for a number that means something. */
  const segment: number = first(made, 'segments')?.id
  side.names.set(segment, '<segment>')
  const one = `${BUYERS}/segments/${segment}`
  await say('the segment', 'GET', one)
  await say('the segment changed', 'PATCH', one, { name: 'LIB silver' })
  await say('the segment unchanged', 'PATCH', one, {})
  await say('a segment that is not', 'PATCH', `${BUYERS}/segments/1`, { name: 'x' })
  await say('price types that are not', 'PATCH', one, { available_products_price_types: [1] })

  const created = await say('two buyers', 'POST', BUYERS, [
    { name: 'LIB Ann', next_price: 10, _embedded: { segments: [{ id: segment }] }, request_id: 'a' },
    { name: 'LIB Bob', next_price: 100, _embedded: { contacts: [{ id: contact }] } },
  ])
  const [ann = 0, bob = 0] = (created.body?._embedded?.customers ?? []).map((buyer: Json, place: number) =>
    name(`<buyer ${place}>`, buyer.id),
  )
  const card = `${BUYERS}/${ann}`
  const show = async (what: string, path: string) => {
    const reply = await ask('GET', path)
    tell(what, { ...reply, body: slim(reply.body) ?? reply.body })
  }
  await show('a buyer in full', `${card}?with=contacts,companies,catalog_elements`)
  await show('a contact of the creation is dropped', `${BUYERS}/${bob}?with=contacts`)
  await say('a missing buyer', 'GET', `${BUYERS}/1`)
  await say('a segment that is not for a buyer', 'PATCH', card, { _embedded: { segments: [{ id: 1 }] } })
  await judge('out of every segment', 'PATCH', card, { _embedded: { segments: [] } })
  tell('it stays in', { status: 200, type: '', body: (await ask('GET', card)).body._embedded.segments })
  await say('a price cleared', 'PATCH', card, { next_price: null })
  await sayMasked('a date cleared', 'PATCH', card, { next_date: null })
  await say('a buyer that is not', 'PATCH', `${BUYERS}/1`, { name: 'x' })
  await say('several buyers, one missing', 'PATCH', BUYERS, [
    { id: ann, name: 'LIB Ann' },
    { id: 1, name: 'x' },
  ])
  const counted = (await ask('GET', one)).body
  tell('the segment counts', { status: 200, type: '', body: counted.customers_count })
  const find = async (query: string) => {
    const reply = await ask('GET', `${BUYERS}?${query}`)
    tell(`buyers ${query.replaceAll(/\d{6,}/gu, '…')}`, { ...reply, body: names(reply.body, 'customers') })
  }
  for (const query of [
    '',
    `filter[id][]=${ann}`,
    'filter[name]=lib+bob',
    'query=Bob',
    'query=Bo',
    'filter[responsible_user_id][]=1',
    'filter[updated_at][from]=4000000000',
    'filter[next_price][from]=50',
    'filter[next_price]=10',
    'filter[created_at][from]=4000000000',
    'filter[created_by][]=0',
    'order[id]=asc',
    'limit=1&page=2',
    'page=9',
  ]) {
    await find(query)
  }

  /* Ties. */
  await say('a contact tied', 'POST', `${card}/link`, [
    { to_entity_id: contact, to_entity_type: 'contacts', metadata: { is_main: true } },
  ])
  await say('a company tied', 'POST', `${card}/link`, [{ to_entity_id: company, to_entity_type: 'companies' }])
  await judge('tied to nobody', 'POST', `${card}/link`, [{ to_entity_id: 1, to_entity_type: 'contacts' }])
  await say('ties', 'GET', `${card}/links`)
  await show('a buyer with cards', `${card}?with=contacts,companies`)
  const seen = await ask('GET', `/api/v4/contacts/${contact}?with=customers`)
  tell('a contact with buyers', { status: seen.status, type: '', body: seen.body._embedded.customers })
  const firm = await ask('GET', `/api/v4/companies/${company}?with=customers`)
  tell('a company with buyers', { status: firm.status, type: '', body: firm.body._embedded.customers })
  await judge('untied', 'POST', `${card}/unlink`, [{ to_entity_id: contact, to_entity_type: 'contacts' }])
  await say('followers', 'GET', `${card}/subscriptions`)
  await say('followers of nobody', 'GET', `${BUYERS}/1/subscriptions`)

  /* Points. */
  const points = `${card}/bonus_points`
  for (const [what, body] of [
    ['points earned', { earn: 500 }],
    ['points taken', { redeem: 100 }],
    ['too many taken', { redeem: 1000 }],
    ['both told', { earn: 1, redeem: 1 }],
    ['nothing told', {}],
    ['nought earned', { earn: 0 }],
    ['a half earned', { earn: 0.5 }],
  ] as const) {
    await say(what, 'POST', points, body)
  }
  await say('points of nobody', 'POST', `${BUYERS}/1/bonus_points`, { earn: 1 })
  await show('a buyer with points', card)

  /* Purchases. */
  const bought = `${card}/transactions`
  await say('none bought', 'GET', bought)
  await say('a purchase without a price', 'POST', bought, [{}])
  await say('a price below nought', 'POST', bought, [{ price: -1 }])
  await say('the accrual in the body', 'POST', bought, [{ price: 1, accrue_bonus: true }])
  await say('a purchase of nobody', 'POST', `${BUYERS}/1/transactions`, [{ price: 1 }])
  const added = await say('a purchase', 'POST', `${bought}?accrue_bonus=true`, [
    { price: 100, comment: 'first', next_price: 7, request_id: 'p' },
  ])
  const purchase = name('<purchase>', first(added, 'transactions')?.id)
  await say('the purchases', 'GET', bought)
  await say('every purchase', 'GET', `${BUYERS}/transactions?filter[customer_id][]=${bob}&order[id]=asc`)
  await say('the purchase', 'GET', `${BUYERS}/transactions/${purchase}`)
  await say('a purchase of another', 'GET', `${BUYERS}/${bob}/transactions/${purchase}`)
  await say('a missing purchase', 'GET', `${BUYERS}/transactions/1`)
  await show('after a purchase', card)
  await say('removed by another buyer’s address', 'DELETE', `${BUYERS}/${bob}/transactions/${purchase}`)
  await sayMasked('removed again', 'DELETE', `${bought}/${purchase}`)
  await say('a missing purchase removed', 'DELETE', `${BUYERS}/transactions/1`)

  /* Periodicity. */
  await say('periodicity on', 'PATCH', MODE, { mode: 'periodicity', is_enabled: true })
  await say('segments in periodicity', 'GET', `${BUYERS}/segments`)
  await say('the segment in periodicity', 'GET', one)
  await say('the segment changed in periodicity', 'PATCH', one, { name: 'LIB no' })
  await say('a segment in periodicity', 'POST', `${BUYERS}/segments`, [{ name: 'LIB no' }])
  const statuses: Json[] = (await ask('GET', `${BUYERS}/statuses`)).body._embedded.statuses
  for (const [place, status] of statuses.entries()) name(`<status ${place}>`, status.id)
  tell('the statuses', {
    status: 200,
    type: '',
    /* amo keeps the places of the stages as the account's past has left them. */
    body: statuses.map(({ type, is_default, color }) => [type, is_default, color]),
  })
  await say('a buyer without a date', 'POST', BUYERS, [{ name: 'LIB no' }])
  const soon = Math.floor(Date.now() / 1000) + 86_400
  const dated = await say('buyers with dates', 'POST', BUYERS, [
    { name: 'LIB later', next_date: soon, status_id: statuses[2]?.id },
    { name: 'LIB today', next_date: soon - 90_000 },
  ])
  const [later = 0, today = 0] = (dated.body?._embedded?.customers ?? []).map((buyer: Json, place: number) =>
    name(`<dated ${place}>`, buyer.id),
  )
  await sayMasked('a status set', 'PATCH', `${BUYERS}/${later}`, { status_id: statuses[2]?.id })
  await say('a status that is not', 'PATCH', `${BUYERS}/${later}`, { status_id: 1 })
  const stageOf = async (what: string) => {
    const { status_id } = (await ask('GET', `${BUYERS}/${later}`)).body
    tell(what, { status: 200, type: '', body: statuses.findIndex((each) => each.id === status_id) })
  }
  await ask('POST', `${BUYERS}/${later}/bonus_points`, { earn: 1 })
  await stageOf('the stage after points')
  await ask('POST', `${BUYERS}/${later}/transactions`, [{ price: 5 }])
  await stageOf('the stage after a purchase')
  await say('a status without a colour', 'POST', `${BUYERS}/statuses`, [{ name: 'LIB' }])
  const added_ = await say('a status', 'POST', `${BUYERS}/statuses`, [
    { name: 'LIB status', color: '#fffeb2', sort: 5 },
  ])
  const status = name('<own status>', first(added_, 'statuses')?.id)
  const own = `${BUYERS}/statuses/${status}`
  /* The place of a status is amo's to choose. */
  const unsorted = async (what: string, method: string, body?: unknown) => {
    const reply = await ask(method, own, body)
    tell(what, { ...reply, body: { ...reply.body, sort: typeof reply.body.sort } })
  }
  await unsorted('the status', 'GET')
  await unsorted('the status changed', 'PATCH', { color: '#c1e0ff' })
  await say('the status unchanged', 'PATCH', own, {})
  await say('a status of amo changed', 'PATCH', `${BUYERS}/statuses/${statuses[0]?.id}`, { name: 'x' })
  await say('a missing status', 'GET', `${BUYERS}/statuses/1`)
  await say('a status removed', 'DELETE', own)
  await say('a status removed again', 'DELETE', own)

  for (const [place, id] of [ann, bob, later, today].entries()) await remove(`buyer ${place} removed`, id)
  await remove('a missing buyer removed', 1)
  await say('the segment in periodicity removed', 'DELETE', one)
  await say('back to segments', 'PATCH', MODE, { mode: 'segments', is_enabled: true })
  await say('the segment removed', 'DELETE', one)
  await say('the segment removed again', 'DELETE', one)
  await say('buyers off', 'PATCH', MODE, { mode: 'segments', is_enabled: false })
}

async function work(amo: Amo): Promise<Json> {
  const told: Json = {}
  const { customers } = amo
  told.off = [
    await refusal(customers.get(1)),
    await refusal(customers.byIds([1])),
    await refusal(customers.statuses.all()),
    await refusal(customers.segments.all()),
    await refusal(customers.transactions.get(1)),
    await refusal(customers.update(1, { name: 'x' })),
    await refusal(customers.create({ name: 'LIB off' })),
    await refusal(customers.bonusPoints(1, { earn: 1 })),
    await refusal(customers.subscribers(1)),
  ]
  const { id: contact } = await amo.contacts.create({ name: 'LIB work' })
  await customers.setMode('periodicity')
  const statuses = await customers.statuses.all()
  const stage = statuses[2]!
  const { id } = await customers.create({
    name: 'LIB work',
    next_date: Math.floor(Date.now() / 1000) + 86_400,
    status_id: stage.id,
    contacts: [contact],
    tags: ['lib'],
  })
  const read = async () => {
    const buyer = await customers.get(id, { with: ['contacts'] })
    return (
      buyer && [
        buyer.name,
        buyer.status_id === stage.id,
        buyer._embedded.contacts.map((one) => [one.id === contact, one.is_main]),
        buyer._embedded.tags?.map((tag) => tag.name),
        buyer.ltv,
        fieldValue(buyer, 'POINTS'),
      ]
    )
  }
  told.made = await read()
  const purchases = customers.transactions.of(id)
  const bought = await purchases.add({ price: 100 })
  told.points = [
    await customers.bonusPoints(id, { earn: 10 }),
    await refusal(customers.bonusPoints(id, { redeem: 100 })),
  ]
  told.after = await read()
  told.other = await customers.transactions.of(1).remove(bought.id)
  told.removed = [await purchases.remove(bought.id), await purchases.remove(bought.id)]
  const { value: page } = await customers.pages({ responsible_user_id: 1 }).next()
  told.strangers = page?.items.length ?? 0
  told.refused = [
    await refusal(customers.update(1, { name: 'x' })),
    await refusal(customers.statuses.remove(statuses[0]!.id)),
    await refusal(customers.segments.all()),
  ]
  await customers.setMode('segments')
  const segment = await customers.segments.create({ name: 'LIB work' })
  await customers.update(id, { segments: [segment.id] })
  told.segment = [
    (await customers.segments.get(segment.id))?.customers_count,
    await customers.segments.remove(segment.id),
  ]
  told.gone = await createPrivate(amo).remove('customers', [id, 1])
  await customers.setMode('segments', false)
  return told
}

/* The paid invoices amo makes of purchases bear no name: ours are those made since the run began. */
let began = 0

export const customers: Section = {
  seed: {
    account: { id: 70_000_001, current_user_id: 70_000_002, datetime_settings: { timezone: 'Europe/Moscow' } },
    users: [{ id: 70_000_002, name: 'Administrator' }],
  },
  async prepare() {
    began = Math.floor(Date.now() / 1000) - 60
  },
  talk,
  work,
  /* What a run has left, and the switch back. */
  async cleanUp(real, amo) {
    await real.ask('PATCH', MODE, { mode: 'segments', is_enabled: true })
    const held = async (path: string, list: string): Promise<Json[]> =>
      (await real.ask('GET', path)).body?._embedded?.[list] ?? []
    const buyers = (await held(`${BUYERS}?limit=250`, 'customers')).filter((one) => one.name.startsWith('LIB'))
    await createPrivate(amo).remove(
      'customers',
      buyers.map((one) => one.id),
    )
    const { remove } = createPrivate(amo)
    const own = await held(`${BUYERS}/tags?limit=250`, 'tags')
    await remove(
      'tags',
      own.filter((one) => one.name.startsWith('lib')).map((one) => one.id),
    )
    for (const list of await held('/api/v4/catalogs?limit=250', 'catalogs')) {
      if (list.type !== 'invoices') continue
      const bills = await held(`/api/v4/catalogs/${list.id}/elements?limit=250`, 'elements')
      await remove(
        'catalog_elements',
        bills.filter((one) => one.name === '' && one.created_at >= began).map((one) => one.id),
      )
    }
    for (const one of await held(`${BUYERS}/segments?limit=250`, 'segments')) {
      if (one.name.startsWith('LIB')) await real.ask('DELETE', `${BUYERS}/segments/${one.id}`)
    }
    await real.ask('PATCH', MODE, { mode: 'periodicity', is_enabled: true })
    for (const one of await held(`${BUYERS}/statuses`, 'statuses')) {
      if (one.name.startsWith('LIB')) await real.ask('DELETE', `${BUYERS}/statuses/${one.id}`)
    }
    await real.ask('PATCH', MODE, { mode: 'segments', is_enabled: false })
  },
}
