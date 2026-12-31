import { type Amo, fieldValue } from '../../src/index.ts'
import { createPrivate } from '../../src/private/index.ts'
import { first, type Json, refusal, type Section, type Side, summaries, type Tell, until } from './side.ts'

/* LISTS AND THEIR ELEMENTS. The account has the system lists already (buyers were once switched on in it): the script adds
   a list of its own, fields of every kind to it, and elements to the system lists, and takes all of it away. */

const LISTS = '/api/v4/catalogs'
const OPTIONS = ['Red', 'Green'].map((value, index) => ({ value, sort: index + 1 }))
const TYPES =
  'text numeric checkbox date date_time url textarea select multiselect radiobutton legal_entity linked_entity file price category'.split(
    ' ',
  )
const fieldOf = (type: string) => ({
  type,
  name: `LIB ${type}`,
  code: `LIB_${type.toUpperCase()}`,
  ...((type === 'select' || type === 'multiselect' || type === 'radiobutton') && { enums: OPTIONS }),
  ...(type === 'category' && { nested: [{ value: 'Top', sort: 0 }] }),
  ...(type === 'linked_entity' && { search_in: 'contacts' }),
})

/* The options of an invoice's own fields are named in the language of the account, the key of its payment page is chance. */
const kept = (field: Json): unknown[] =>
  field.field_code === 'BILL_STATUS' || field.field_code === 'BILL_VAT_TYPE'
    ? field.values.map((one: Json) => one.enum_code)
    : field.field_code === 'INVOICE_HASH_LINK'
      ? field.values.map((one: Json) => typeof one.value)
      : field.values

/** What of an element is the same everywhere: the values by the code of their field. */
const slim = (element: Json | undefined) =>
  element && {
    name: element.name,
    keys: Object.keys(element)
      .filter((key) => key !== '_links' && key !== 'request_id')
      .toSorted(),
    values: Object.fromEntries(
      (element.custom_fields_values ?? []).map((one: Json) => [
        one.field_code,
        { type: one.field_type, values: kept(one) },
      ]),
    ),
    warning: element._embedded?.warning,
  }
const names = (body: any, list: string) => body?._embedded?.[list]?.map((one: Json) => one.name) ?? null

async function talk(side: Side, tell: Tell): Promise<void> {
  const { ask, name } = side
  const say = async (what: string, method: string, path: string, body?: unknown) => {
    const reply = await ask(method, path, body)
    tell(what, reply)
    return reply
  }
  /* A refusal of single ones names them by a string too, which a name cannot reach. */
  const masked = (body: unknown): unknown =>
    JSON.parse([...side.names].reduce((text, [id, as]) => text.replaceAll(`"${id}"`, `"${as}"`), JSON.stringify(body)))
  /** Only the status, and of a refusal its words. */
  const judge = async (what: string, method: string, path: string, body?: unknown) => {
    const reply = await ask(method, path, body)
    tell(what, { ...reply, body: reply.status < 300 ? 'taken' : masked(reply.body) })
    return reply
  }

  const account = (await ask('GET', '/api/v4/account')).body
  name('<account>', account.id)
  name('<me>', account.current_user_id)
  const lists: Json[] = (await ask('GET', `${LISTS}?limit=250`)).body._embedded.catalogs
  const system = (type: string): number => {
    const found = lists.find((one) => one.type === type)
    return name(`<${type}>`, found?.id)
  }
  const [invoices, suppliers, products] = [system('invoices'), system('suppliers'), system('products')]

  await judge('missing list', 'GET', `${LISTS}/1`)
  await say('elements of a missing list', 'GET', `${LISTS}/1/elements`)
  await say('an element into a missing list', 'POST', `${LISTS}/1/elements`, [{ name: 'x' }])
  await say('a list without a name', 'POST', LISTS, [{}])
  await say('a list of suppliers', 'POST', LISTS, [{ name: 'LIB no', type: 'suppliers' }])
  await say('a second list of invoices', 'POST', LISTS, [{ name: 'LIB no', type: 'invoices' }])
  await say('a list of products', 'POST', LISTS, [{ name: 'LIB no', type: 'products' }])
  await say('one bad list of two', 'POST', LISTS, [{ name: 'LIB no' }, { name: 'LIB no', type: 'nope' }])
  await say('products settings', 'GET', '/api/v2/products_settings')

  const made = await ask('POST', LISTS, [{ name: 'LIB reality', request_id: 'r' }])
  const list = name('<list>', first(made, 'catalogs')?.id)
  tell('a new list', { ...made, body: { ...first(made, 'catalogs'), sort: 0 } })
  const at = `${LISTS}/${list}`
  const read = (await ask('GET', at)).body
  tell('the list', { status: 200, type: '', body: { keys: Object.keys(read).toSorted(), type: read.type } })
  await judge('a list without anything to change', 'PATCH', at, {})
  await judge('a list with an empty name', 'PATCH', at, { name: '' })
  await judge('a list that is not', 'PATCH', `${LISTS}/1`, { name: 'x' })
  const long = await ask('PATCH', at, { name: `LIB 😀 ${'я'.repeat(300)}` })
  tell('a long name of a list', { status: long.status, type: '', body: long.body.name })
  await say('several lists, one missing', 'PATCH', LISTS, [
    { id: list, name: 'LIB reality' },
    { id: 1, name: 'x' },
  ])
  tell('the other was written', { status: 200, type: '', body: (await ask('GET', at)).body.name })

  for (const type of TYPES) {
    const reply = await ask('POST', `${at}/custom_fields`, [fieldOf(type)])
    tell(`a field ${type}`, { ...reply, body: reply.status === 200 ? 'taken' : reply.body })
  }
  const fields: Json[] = (await ask('GET', `${at}/custom_fields?limit=250`)).body._embedded.custom_fields
  tell('the fields of a list', {
    status: 200,
    type: '',
    body: Object.fromEntries(fields.map((one) => [one.code, one.type])),
  })
  const idOf = new Map<string, Json>(fields.map((one) => [one.code, one]))
  for (const one of fields) {
    name(`<field ${one.code}>`, one.id)
    for (const option of [...(one.enums ?? []), ...(one.nested ?? [])]) name(`<option ${option.value}>`, option.id)
  }

  const contact = name(
    '<contact>',
    first(await ask('POST', '/api/v4/contacts', [{ name: 'LIB contact' }]), 'contacts')?.id,
  )
  /* A field of the type «price» cannot be made: the list has its own. */
  const codeOf = (type: string) => (type === 'price' ? 'PRICE' : `LIB_${type.toUpperCase()}`)
  const value = (type: string, values: unknown) => ({ field_id: idOf.get(codeOf(type))?.id, values })
  const one = (type: string, of: unknown) => value(type, [{ value: of }])
  const elements = `${at}/elements`
  const added = await ask('POST', elements, [
    {
      name: 'LIB full',
      custom_fields_values: [
        one('text', 'a & <b> 😀 c'),
        one('numeric', 12.5),
        one('checkbox', true),
        one('date', '2026-12-31T10:00:00+00:00'),
        one('date_time', 1_798_545_600),
        one('url', 'https://example.com'),
        one('textarea', 'a\nb'),
        one('select', 'Red'),
        value('multiselect', [{ value: 'Red' }, { value: 'Green' }]),
        one('radiobutton', 'Green'),
        one('legal_entity', { name: 'Example Ltd', vat_id: '100000001' }),
        one('linked_entity', { entity_id: contact, entity_type: 'contacts' }),
        one('price', 10.5),
      ],
      request_id: 'r',
    },
  ])
  const element = name('<element>', first(added, 'elements')?.id)
  tell('a new element', { ...added, body: slim(first(added, 'elements')) ?? added.body })
  const path = `${elements}/${element}`
  tell('the element', { status: 200, type: '', body: slim((await ask('GET', path)).body) })
  await judge('a missing element', 'GET', `${elements}/1`)
  await judge('an element of another list', 'GET', `${LISTS}/${suppliers}/elements/${element}`)

  const CASES: [string, unknown][] = [
    ['price', [{ value: '12,5' }]],
    ['price', [{ value: '12.50' }]],
    ['price', [{ value: '' }]],
    ['numeric', [{ value: '12,5' }]],
    ['checkbox', [{ value: '1' }]],
    ['date', [{ value: '2026-12-31' }]],
    ['select', [{ value: 'Blue' }]],
    ['legal_entity', [{ value: 'Example Ltd' }]],
    ['linked_entity', [{ value: { entity_id: 1, entity_type: 'contacts' } }]],
    ['linked_entity', [{ value: { entity_id: contact } }]],
    ['linked_entity', [{ value: { entity_id: element, entity_type: 'catalog_elements' } }]],
    ['file', [{ value: { file_uuid: '00000000-0000-4000-8000-000000000000' } }]],
    ['text', [{ value: 'я'.repeat(257) }]],
    ['text', []],
    ['multiselect', null],
  ]
  for (const [index, [type, values]] of CASES.entries()) {
    const reply = await ask('PATCH', path, { custom_fields_values: [value(type, values)] })
    const after = (await ask('GET', path)).body.custom_fields_values?.find(
      (held: Json) => held.field_code === codeOf(type),
    )
    tell(`${index}. ${type}`, {
      ...reply,
      body: { answer: reply.status === 200 ? 'taken' : reply.body, kept: after?.values ?? null },
    })
  }
  await judge('an unknown field', 'PATCH', path, { custom_fields_values: [{ field_id: 1, values: [{ value: 'x' }] }] })
  await judge('a name of emoji alone', 'PATCH', path, { name: '😀' })
  await judge('an empty name', 'PATCH', path, { name: '' })
  await judge('no name', 'PATCH', path, { name: null })
  await judge('a missing element changed', 'PATCH', `${elements}/1`, { name: 'x' })
  await say('nothing to add', 'POST', elements, [])
  await say('an object for a list', 'POST', elements, { name: 'x' })
  await say('an element without a name', 'POST', elements, [{}])
  await say(
    '251 elements',
    'POST',
    elements,
    Array.from({ length: 251 }, () => ({ name: 'LIB' })),
  )
  await judge('one bad element of two', 'POST', elements, [
    { name: 'LIB no' },
    { name: 'LIB no', custom_fields_values: [one('select', 'Blue')] },
  ])

  await ask('POST', elements, [{ name: 'LIB second' }, { name: 'LIB third' }])
  await say('several elements, one missing', 'PATCH', elements, [
    { id: element, name: 'LIB first' },
    { id: 1, name: 'x' },
  ])
  await judge('several elements, one wrong value', 'PATCH', elements, [
    { id: element, name: 'LIB no' },
    { id: element + 1_000_000, custom_fields_values: [one('select', 'Blue')] },
  ])
  for (const query of [
    '',
    '?limit=2',
    '?limit=2&page=2',
    '?page=9',
    '?query=a',
    '?query=0',
    '?query=second',
    '?filter[name]=lib+third',
    '?filter[id][]=1',
    '?order[id]=asc',
    '?filter[updated_at][from]=4000000000',
    '?filter[nonsense]=1&with=nonsense',
  ]) {
    const reply = await ask('GET', `${elements}${query}`)
    tell(`elements ${query}`, {
      ...reply,
      body: { names: names(reply.body, 'elements'), next: Boolean(reply.body?._links?.next) },
    })
  }
  const linked = await ask('GET', `${elements}?with=invoice_link&filter[id][]=${element}`)
  tell('no link to an invoice', { status: 200, type: '', body: first(linked, 'elements')?.invoice_link })

  /* Groups are fields of the list of products alone, their names are in the language of the account. */
  const goodsFields: Json[] = (await ask('GET', `${LISTS}/${products}/custom_fields?limit=250`)).body._embedded
    .custom_fields
  const group = goodsFields.find((field) => field.code === 'GROUP')
  const goods = `${LISTS}/${products}/elements`
  const grouped = await ask('POST', goods, [
    { name: 'LIB goods', custom_fields_values: [{ field_id: group?.id, values: [{ enum_id: group?.nested[0].id }] }] },
  ])
  const product = name('<product>', first(grouped, 'elements')?.id)
  const inGroup = first(grouped, 'elements')?.custom_fields_values
  tell('a product in a group', {
    status: grouped.status,
    type: '',
    body: inGroup?.map((held: Json) => held.field_type),
  })
  await judge('a group that is not', 'PATCH', `${goods}/${product}`, {
    custom_fields_values: [{ field_id: group?.id, values: [{ value: 'Nope' }] }],
  })

  /* Ties to a deal, with quantities. */
  const lead = name('<lead>', first(await ask('POST', '/api/v4/leads', [{ name: 'LIB deal' }]), 'leads')?.id)
  const deal = `/api/v4/leads/${lead}`
  const tie = (metadata: Json) => [{ to_entity_id: element, to_entity_type: 'catalog_elements', metadata }]
  await say('an element tied', 'POST', `${deal}/link`, tie({ catalog_id: list, quantity: 2.5 }))
  await say('the ties of the deal', 'GET', `${deal}/links`)
  const card = await ask('GET', `${deal}?with=catalog_elements`)
  tell('the deal with elements', { status: card.status, type: '', body: card.body._embedded.catalog_elements })
  await judge('tied without its list', 'POST', `${deal}/link`, tie({ quantity: 1 }))
  await judge('a quantity of nought', 'POST', `${deal}/link`, tie({ catalog_id: list, quantity: 0 }))
  await say('tied again without a quantity', 'POST', `${deal}/link`, tie({ catalog_id: list }))
  await say('the quantity afterwards', 'GET', `${deal}/links`)
  await judge('untied', 'POST', `${deal}/unlink`, tie({ catalog_id: list }))
  await say('no ties', 'GET', `${deal}/links`)

  /* Its events: asked for by the list, told as those of an element. */
  const third = name('<third>', first(await ask('GET', `${elements}?filter[name]=lib+third`), 'elements')?.id)
  await ask('PATCH', `${elements}/${third}`, {
    name: 'LIB third more',
    custom_fields_values: [one('text', 'a & b'), one('select', 'Green'), one('price', '12.5')],
  })
  await ask('POST', `${deal}/link`, [
    { to_entity_id: third, to_entity_type: 'catalog_elements', metadata: { catalog_id: list, quantity: 1 } },
  ])
  const eventsOf = async (what: string, query: string, count: number) => {
    const again = () => ask('GET', `/api/v4/events?${query}`)
    const reply = await until(what, again, ({ body }) => (body?._embedded?.events.length ?? 0) >= count)
    const events: Json[] = reply.body?._embedded?.events ?? []
    const [entity] = events.map((event) => event._embedded.entity)
    tell(what, { ...reply, body: reply.body?.errors ?? { entity, events: summaries(events, side.names) } })
  }
  const byId = `filter[entity_id][]=${third}`
  await eventsOf('events of an element', `filter[entity][]=catalog_${list}&${byId}`, 5)
  await eventsOf('with names', `filter[entity]=catalog_${list}&${byId}&with=catalog_name,catalog_element_name`, 5)
  await eventsOf('of its deal and its list', `filter[entity][]=lead&filter[entity][]=catalog_${products}&${byId}`, 0)
  await eventsOf('of an element by another list', `filter[entity]=catalog_${products}&${byId}`, 0)
  await eventsOf('of a list that is not', 'filter[entity]=catalog_1', 0)
  await eventsOf('of any element', 'filter[entity]=catalog_element', 0)
  const removal = new URLSearchParams({ 'request[catalog_elements][delete][]': String(third) })
  await ask('POST', '/ajax/v1/catalog_elements/set', removal)
  await eventsOf('events of a removed element', `filter[entity]=catalog_${list}&${byId}`, 6)

  /* The ties of a card are one page, however many. */
  const crowd = await ask(
    'POST',
    elements,
    Array.from({ length: 60 }, (_, place) => ({ name: `LIB crowd ${place}` })),
  )
  const members: number[] = (crowd.body?._embedded?.elements ?? []).map((member: Json) => member.id)
  const ties = members.map((id) => ({
    to_entity_id: id,
    to_entity_type: 'catalog_elements',
    metadata: { catalog_id: list },
  }))
  await ask('POST', `${deal}/link`, ties)
  const sixty = await ask('GET', `${deal}/links?limit=10&page=2`)
  tell('sixty ties', {
    status: sixty.status,
    type: '',
    body: { count: sixty.body?._embedded?.links?.length, next: Boolean(sixty.body?._links?.next) },
  })
  await ask('POST', `${deal}/unlink`, ties)

  /* A field of deals over a chain of two lists: the second has to have a field searching the first. */
  const second = name('<second list>', first(await ask('POST', LISTS, [{ name: 'LIB second' }]), 'catalogs')?.id)
  await ask('POST', `${LISTS}/${second}/custom_fields`, [
    { type: 'linked_entity', name: 'LIB parent', code: 'LIB_PARENT', search_in: list },
  ])
  const under = name(
    '<under>',
    first(await ask('POST', `${LISTS}/${second}/elements`, [{ name: 'LIB under' }]), 'elements')?.id,
  )
  const chained = await ask('POST', '/api/v4/leads/custom_fields', [
    {
      type: 'chained_list',
      name: 'LIB chain',
      chained_lists: [
        { title: 'A', catalog_id: list },
        { title: 'B', catalog_id: second, parent_catalog_id: list },
      ],
    },
  ])
  const chain = name('<chain>', first(chained, 'custom_fields')?.id)
  const picked = [
    { catalog_id: list, catalog_element_id: element },
    { catalog_id: second, catalog_element_id: under },
  ]
  await judge('a chain written', 'PATCH', deal, { custom_fields_values: [{ field_id: chain, values: picked }] })
  const chosen: Json[] = (await ask('GET', deal)).body.custom_fields_values ?? []
  tell('a chain read', {
    status: 200,
    type: '',
    body: chosen.map((field) => ({ type: field.field_type, values: field.values })),
  })
  await judge('a chain under value', 'PATCH', deal, {
    custom_fields_values: [{ field_id: chain, values: [{ value: picked[0] }] }],
  })
  await judge('a chain cleared', 'PATCH', deal, { custom_fields_values: [{ field_id: chain, values: null }] })
  await ask('DELETE', `/api/v4/leads/custom_fields/${chain}`)

  /* An invoice. */
  const billFields: Json[] = (await ask('GET', `${LISTS}/${invoices}/custom_fields?limit=250`)).body._embedded
    .custom_fields
  const bill = new Map<string, Json>(billFields.map((field) => [field.code, field]))
  for (const field of billFields) {
    name(`<field ${field.code}>`, field.id)
    for (const [place, option] of (field.enums ?? []).entries()) name(`<${field.code} ${place}>`, option.id)
  }
  const part = (code: string, ...values: unknown[]) => ({
    field_id: bill.get(code)?.id,
    values: values.map((of) => ({ value: of })),
  })
  const status = { field_id: bill.get('BILL_STATUS')?.id, values: [{ enum_id: bill.get('BILL_STATUS')?.enums[0].id }] }
  const supplier = name(
    '<supplier>',
    first(await ask('POST', `${LISTS}/${suppliers}/elements`, [{ name: 'LIB supplier' }]), 'elements')?.id,
  )
  const bills = `${LISTS}/${invoices}/elements`
  await judge('an invoice without a status', 'POST', bills, [{ name: 'LIB bill' }])
  const billed = await ask('POST', bills, [
    {
      name: 'LIB bill',
      custom_fields_values: [
        status,
        part('SUPPLIER', { entity_id: supplier }),
        part('PAYER', { entity_id: contact, entity_type: 'contacts', name: 'Other words' }),
      ],
    },
  ])
  const invoice = name('<invoice>', first(billed, 'elements')?.id)
  const receipt = `${bills}/${invoice}`
  const shown = async (what: string, body: unknown, code: string) => {
    const reply = await ask('PATCH', receipt, { custom_fields_values: [body] })
    const held = (await ask('GET', receipt)).body.custom_fields_values?.find((field: Json) => field.field_code === code)
    tell(what, {
      ...reply,
      body: { answer: reply.status === 200 ? 'taken' : masked(reply.body), kept: held ? kept(held) : null },
    })
  }
  await shown(
    'items',
    part(
      'ITEMS',
      { unit_price: 100, quantity: '2', discount: { type: 'percentage', value: 10 }, description: 'a' },
      { unit_price: 3, quantity: 1.5, discount: { type: 'amount', value: 1 }, sku: 'S' },
    ),
    'ITEMS',
  )
  await shown('an item of nothing', part('ITEMS', {}), 'ITEMS')
  await shown('an item without a price', part('ITEMS', { description: 'free' }), 'ITEMS')
  await shown('an item with a strange key', part('ITEMS', { nonsense: 1 }), 'ITEMS')
  await shown('an item of no product', part('ITEMS', { unit_price: 1, quantity: 1, product_id: 1 }), 'ITEMS')
  await shown('a payer that is not', part('PAYER', { entity_id: 1, entity_type: 'contacts' }), 'PAYER')
  await shown('a payer in words', part('PAYER', { name: 'Example Ltd', type: 'legal' }), 'PAYER')
  await shown('a status cleared', { field_id: bill.get('BILL_STATUS')?.id, values: null }, 'BILL_STATUS')
  /* «VAT on top»: the rate of a line goes into its sum, the sum of the invoice stays the caller's. */
  const vat = bill.get('BILL_VAT_TYPE')
  await ask('PATCH', receipt, {
    custom_fields_values: [{ field_id: vat?.id, values: [{ enum_id: vat?.enums[2].id }] }],
  })
  const taxed = { vat_rate_value: 20, vat_rate_id: 1, bonus_points_per_purchase: 3 }
  await shown(
    'a line with VAT and points',
    part('ITEMS', { unit_price: 100, quantity: 2, description: 'v', ...taxed }),
    'ITEMS',
  )
  const lines = (await ask('GET', receipt)).body.custom_fields_values?.find(
    (field: Json) => field.field_code === 'ITEMS',
  )
  await shown('a line written back as read', { field_id: bill.get('ITEMS')?.id, values: lines?.values }, 'ITEMS')
  await shown('a sum of the caller', part('BILL_PRICE', 5), 'BILL_PRICE')
  const paid = await ask('GET', `${receipt}?with=invoice_link,supplier_field_values`)
  tell('an invoice with all', {
    status: paid.status,
    type: '',
    body: { link: typeof paid.body.invoice_link, ...slim(paid.body), keys: [] },
  })

  /* Removal. */
  const remove = async (section: string, id: number, isMany: boolean) => {
    const form = new URLSearchParams([[`request[${section}][delete]${isMany ? '[]' : ''}`, String(id)]])
    const reply = await ask('POST', `/ajax/v1/${section}/set/`, form)
    const told = reply.body?.response ?? reply.body
    tell(`${section} removed ${id === 1 ? 'that is not' : String(side.names.get(id))}`, {
      ...reply,
      body: { ...told, server_time: typeof told?.server_time },
    })
  }
  await remove('catalog_elements', invoice, true)
  await remove('catalog_elements', supplier, true)
  await remove('catalog_elements', product, true)
  await remove('catalog_elements', 1, true)
  await remove('catalogs', second, false)
  await remove('catalogs', list, false)
  await remove('catalogs', 1, false)
  await judge('the list is gone', 'GET', at)
  await say('elements of a removed list', 'GET', `${at}/elements`)
}

async function work(amo: Amo): Promise<Json> {
  const told: Json = {}
  const { id: list } = await amo.catalogs.create({ name: 'LIB work' })
  await amo.fields({ catalog: list }).createMany([
    { type: 'text', name: 'Note', code: 'NOTE' },
    { type: 'select', name: 'Color', code: 'COLOR', enums: OPTIONS },
  ])
  const elements = amo.catalogs.elements(list)
  const made = await elements.createMany([
    { name: 'One', fields: { NOTE: 'a 😀 b', COLOR: 'Green', PRICE: '12.50' } },
    { name: 'Two' },
  ])
  const ids = made.map(({ id }) => id)
  const read = await elements.get(ids[0]!)
  told.values = ['NOTE', 'COLOR', 'PRICE'].map((code) => read && fieldValue(read, code))
  told.refused = [
    await refusal(elements.update(ids[0]!, { fields: { COLOR: 'Blue' } })),
    await refusal(elements.update(1, { name: 'x' })),
    await refusal(amo.catalogs.elements(1).create({ name: 'x' })),
    await refusal(amo.catalogs.create({ name: 'LIB bills', type: 'invoices' })),
    await refusal(amo.catalogs.update(1, { name: 'x' })),
  ]
  told.many = (
    await elements.updateMany([
      { id: ids[0]!, name: 'First' },
      { id: 1, name: 'x' },
    ])
  ).map(({ outcome }) => outcome)
  const found = await elements.byIds([...ids, 1])
  told.found = [found.size, found.get(ids[0]!)?.name]
  const { value: page } = await elements.pages({ name: 'two' }).next()
  told.named = page?.items.map(({ name }) => name)
  const { id: lead } = await amo.leads.create({ name: 'LIB work' })
  await amo.leads.link(lead, { catalog_elements: [{ id: ids[0]!, catalog_id: list, quantity: 1.5 }] })
  told.tied = (await amo.leads.links(lead)).map(({ metadata }) => metadata?.quantity)
  const { remove } = createPrivate(amo)
  told.removed = [await remove('catalog_elements', [...ids, 1]), await remove('catalogs', [list])]
  return told
}

export const catalogs: Section = {
  seed: {
    account: { id: 70_000_001, current_user_id: 70_000_002, datetime_settings: { timezone: 'Europe/Moscow' } },
    users: [{ id: 70_000_002, name: 'Administrator' }],
    catalogs: [
      { id: 70_000_301, type: 'products' },
      { id: 70_000_302, type: 'suppliers' },
      { id: 70_000_303, type: 'invoices' },
    ],
  },
  talk,
  work,
  /* What a run that broke off has left. */
  async cleanUp(real, amo) {
    const { remove } = createPrivate(amo)
    const fields = (await real.ask('GET', '/api/v4/leads/custom_fields?limit=250')).body
    for (const field of (fields?._embedded?.custom_fields ?? []) as Json[])
      if (field.name.startsWith('LIB')) await real.ask('DELETE', `/api/v4/leads/custom_fields/${field.id}`)
    const { body } = await real.ask('GET', `${LISTS}?limit=250`)
    for (const list of body._embedded.catalogs as Json[]) {
      if (list.name.startsWith('LIB')) await remove('catalogs', [list.id])
      else {
        const held = (await real.ask('GET', `${LISTS}/${list.id}/elements?limit=250`)).body
        const own = (held?._embedded?.elements ?? []).filter((one: Json) => one.name.startsWith('LIB'))
        await remove(
          'catalog_elements',
          own.map((one: Json) => one.id),
        )
      }
    }
  },
}
