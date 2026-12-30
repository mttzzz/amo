import { type Amo, isAmoError, type Lead, type Page } from '../../src/index.ts'
import { createPrivate } from '../../src/private/index.ts'
import type { Seed } from '../../src/test/index.ts'
import { first, type Json, refusal, type Reply, type Section, type Side, type Tell } from './side.ts'

/* CARDS AND WHAT HANGS ON THEM: many at once, the filters of the lists and amo's own page beside them, links with cards and
   elements of lists, tags, names of people, the bin. */

const OPTIONS = ['Red', 'Green'].map((value, index) => ({ value, sort: index + 1 }))
const TYPES = ['text', 'numeric', 'date_time', 'checkbox', 'select'] as const
type Type = (typeof TYPES)[number]
const FIELD_NAMES: Record<Type, string> = {
  text: 'LIB text',
  numeric: 'LIB numeric',
  date_time: 'LIB date_time',
  checkbox: 'LIB checkbox',
  select: 'LIB select',
}
const CATALOG = 2001
const ELEMENTS = [2002, 2003] as const
const AT = 1_800_000_000

/* The seed is what `prepare` makes in the account. */
const seed: Seed = {
  fields: {
    leads: TYPES.map((type, index) => ({
      id: 3001 + index,
      type,
      name: FIELD_NAMES[type],
      ...(type === 'select' && { enums: OPTIONS.map((one, place) => ({ ...one, id: 3100 + place })) }),
    })),
  },
  catalogs: [{ id: CATALOG, name: 'LIB list' }],
  catalogElements: ELEMENTS.map((id) => ({ id, catalog_id: CATALOG, name: `LIB element ${id}` })),
}

interface Made {
  catalog: number
  elements: readonly [number, number]
}
/* The ids of the account, once `prepare` has made them; the test server is asked before and keeps those of its seed. */
let ofAccount: Made | undefined

async function prepare(real: Side): Promise<void> {
  const fields = TYPES.map((type) => ({ name: FIELD_NAMES[type], type, ...(type === 'select' && { enums: OPTIONS }) }))
  await real.ask('POST', '/api/v4/leads/custom_fields', fields)
  const list = await real.ask('POST', '/api/v4/catalogs', [{ name: 'LIB list', type: 'regular' }])
  const catalog: number = first(list, 'catalogs')?.id
  const elements = await real.ask('POST', `/api/v4/catalogs/${catalog}/elements`, [
    { name: 'LIB element 1' },
    { name: 'LIB element 2' },
  ])
  const [one, two] = elements.body._embedded.elements.map(({ id }: Json) => id)
  ofAccount = { catalog, elements: [one, two] }
}

const idsOf = (reply: Json, key: string): number[] => reply.body?._embedded?.[key]?.map(({ id }: Json) => id) ?? []
const value = (field: number, ...values: unknown[]) => ({
  field_id: field,
  values: values.map((one) => (typeof one === 'object' ? one : { value: one })),
})

interface World {
  side: Side
  tell: Tell
  say: (what: string, method: string, path: string, body?: unknown) => Promise<Reply>
  /** The names of the cards in an answer, in its order; one not named is its number. */
  who: (ids: readonly number[]) => (string | number)[]
  note: (what: string, body: unknown) => void
  pipeline: number
  stages: number[]
  fields: Record<Type, number>
  options: number[]
  made: Made
}

async function worldOf(side: Side, tell: Tell): Promise<World> {
  const pipelines = await side.ask('GET', '/api/v4/leads/pipelines')
  const pipeline = first(pipelines, 'pipelines')!
  side.name('<pipeline>', pipeline.id)
  const stages: number[] = pipeline._embedded.statuses.map(({ id }: Json) => id)
  for (const [place, id] of stages.entries()) side.name(`<stage ${place}>`, id)
  const known = (await side.ask('GET', '/api/v4/leads/custom_fields?limit=250')).body._embedded.custom_fields
  const fieldOf = (type: Type): Json => known.find((field: Json) => field.name === FIELD_NAMES[type])
  const idOf = (type: Type) => side.name(`<${type}>`, fieldOf(type).id)
  const fields: Record<Type, number> = {
    text: idOf('text'),
    numeric: idOf('numeric'),
    date_time: idOf('date_time'),
    checkbox: idOf('checkbox'),
    select: idOf('select'),
  }
  const options = fieldOf('select').enums.map(({ id }: Json, place: number) => side.name(`<option ${place}>`, id))
  const made = ofAccount ?? { catalog: CATALOG, elements: ELEMENTS }
  side.name('<list>', made.catalog)
  for (const [place, id] of made.elements.entries()) side.name(`<element ${place}>`, id)
  return {
    side,
    tell,
    say: async (what, method, path, body) => {
      const reply = await side.ask(method, path, body)
      tell(what, reply)
      return reply
    },
    who: (ids) => ids.map((id) => side.names.get(id) ?? id),
    note: (what, body) => tell(what, { status: 200, type: '', body }),
    pipeline: pipeline.id,
    stages,
    fields,
    options,
    made,
  }
}

/** New cards and changes of many, and what one bad among them does. */
async function batches({ side, say, note, who, stages }: World): Promise<void> {
  const [, open = 0] = stages
  const reply = await say('new deals', 'POST', '/api/v4/leads', [
    { name: 'LIB a', price: 1, request_id: 'zz' },
    { name: 'LIB b' },
    { name: 'LIB c' },
  ])
  const [a, b, c] = ['a', 'b', 'c'].map((name, place) => side.name(`<${name}>`, idsOf(reply, 'leads')[place]))
  const prices = async (what: string) => {
    const read = await side.ask(
      'GET',
      `/api/v4/leads?filter[id][]=${a}&filter[id][]=${b}&filter[id][]=${c}&order[id]=asc`,
    )
    note(
      what,
      read.body._embedded.leads.map((lead: Json) => lead.price),
    )
  }
  await say('changes reversed', 'PATCH', '/api/v4/leads', [
    { id: c, price: 30 },
    { id: a, price: 10 },
  ])
  await say('one that is not there', 'PATCH', '/api/v4/leads', [
    { id: 1, price: 2 },
    { id: a, price: 111 },
  ])
  await prices('the other is written')
  await say('one bad value', 'PATCH', '/api/v4/leads', [{ id: a, price: 112 }, { id: b, price: -1 }, { id: 1 }])
  await prices('nothing is written')
  await say('one twice', 'PATCH', '/api/v4/leads', [
    { id: a, price: 113 },
    { id: a, price: 114 },
  ])
  await prices('the last wins')
  await say('one bad new one', 'POST', '/api/v4/leads', [{ name: 'LIB good' }, { name: 'LIB bad', price: -1 }])
  const many = Array.from({ length: 251 }, () => ({ status_id: open }))
  await say('251 new', 'POST', '/api/v4/leads', many)
  await say(
    '251 changes',
    'PATCH',
    '/api/v4/leads',
    many.map((_, place) => ({ id: place + 1 })),
  )

  const people = await say('new contacts', 'POST', '/api/v4/contacts', [
    { first_name: 'LIB', last_name: 'One', request_id: 'one' },
    { name: 'LIB two' },
  ])
  const [one, two] = ['one', 'two'].map((name, place) => side.name(`<${name}>`, idsOf(people, 'contacts')[place]))
  const firms = await say('new companies', 'POST', '/api/v4/companies', [{ name: 'LIB firm' }])
  const firm = side.name('<firm>', idsOf(firms, 'companies')[0])
  await say('changes of contacts', 'PATCH', '/api/v4/contacts', [{ id: two, name: 'LIB 2' }])
  await say('changes of companies', 'PATCH', '/api/v4/companies', [{ id: firm, name: 'LIB firm!' }])
  await say('a company that is not there', 'PATCH', '/api/v4/companies', [{ id: 1, name: 'x' }])

  const names = async (what: string) => {
    const { name, first_name, last_name } = (await side.ask('GET', `/api/v4/contacts/${one}`)).body
    note(what, { name, first_name, last_name })
  }
  const rename = async (what: string, body: Json) => {
    await say(what, 'PATCH', `/api/v4/contacts/${one}`, body)
    await names(`${what}, then`)
  }
  await rename('the last name alone', { last_name: 'Two' })
  await rename('both parts', { first_name: 'Ann', last_name: 'Lee' })
  await rename('a name beside the parts', { name: 'LIB Whole', first_name: 'Ann', last_name: 'Lee' })
  await rename('the whole made of the parts', { name: 'Ann Lee' })
  await rename('another name', { name: 'LIB Whole' })
  await rename('a part emptied', { first_name: '', last_name: 'Ray' })
  await rename('a part by null', { first_name: null, last_name: 'Ray' })

  /* What amo says of the contact and the company of each. */
  const complex = await side.ask('POST', '/api/v4/leads/complex', [
    { name: 'LIB none' },
    { name: 'LIB new', _embedded: { contacts: [{ name: 'LIB three' }], companies: [{ name: 'LIB second' }] } },
    { name: 'LIB old', _embedded: { contacts: [{ id: two }], companies: [{ id: firm }] } },
    { name: 'LIB after', request_id: 'mark' },
  ])
  for (const [place, deal] of complex.body.entries()) {
    side.name(`<deal ${place}>`, deal.id)
    side.name(`<contact ${place}>`, deal.contact_id)
    side.name(`<company ${place}>`, deal.company_id)
  }
  note(
    'many deals at once',
    complex.body.map(({ id, contact_id, company_id, merged, request_id }: Json) => ({
      deal: who([id]),
      contact: who(contact_id === null ? [] : [contact_id]),
      company: who(company_id === null ? [] : [company_id]),
      merged,
      request_id,
    })),
  )
  for (const [place, deal] of complex.body.entries()) {
    const card = (await side.ask('GET', `/api/v4/leads/${deal.id}?with=contacts`)).body._embedded
    note(`deal ${place} has`, {
      contacts: card.contacts.length,
      companies: card.companies.length,
    })
  }
  const complexRefusals: [string, unknown[]][] = [
    ['51 at once', Array.from({ length: 51 }, () => ({}))],
    ['two contacts', [{ _embedded: { contacts: [{ name: 'a' }, { name: 'b' }] } }]],
    ['no category', [{ _embedded: { metadata: { form_id: '1' } } }]],
    ['a category of chats', [{ _embedded: { metadata: { category: 'chats' } } }]],
    ['a form without its words', [{ _embedded: { metadata: { category: 'forms' } } }]],
    ['a source of another type', [{ _embedded: { source: { external_id: 'x', type: 'other' } } }]],
  ]
  for (const [what, body] of complexRefusals) await say(what, 'POST', '/api/v4/leads/complex', body)
  const unknown = await side.ask('POST', '/api/v4/leads/complex', [
    { name: 'LIB source', _embedded: { source: { external_id: 'LIB nothing', type: 'widget' } } },
  ])
  side.name('<with a source>', unknown.body?.[0]?.id)
  note('a source nobody has', unknown.status)
}

/** The official filters, and amo's own page where the paid one is missing. */
async function filters({ side, note, who, pipeline, stages, fields, options }: World): Promise<void> {
  const [incoming = 0] = stages
  const reply = await side.ask('POST', '/api/v4/leads', [
    { name: 'LIB alpha', price: 100, custom_fields_values: [value(fields.text, 'alpha'), value(fields.numeric, 10)] },
    { name: 'LIB Alpha', price: 200, custom_fields_values: [value(fields.text, 'alpha beta')] },
    {
      name: 'LIB beta',
      price: 300,
      custom_fields_values: [value(fields.text, 'beta'), value(fields.checkbox, true), value(fields.date_time, AT)],
    },
    { name: 'LIB closed', status_id: 142, custom_fields_values: [value(fields.text, 'alpha')] },
    { name: 'LIB red', custom_fields_values: [value(fields.select, { enum_id: options[0] })] },
  ])
  const deals = idsOf(reply, 'leads')
  for (const [place, id] of deals.entries()) side.name(`<found ${place}>`, id)
  const list = async (what: string, query: string) => {
    const read = await side.ask('GET', `/api/v4/leads?${query}`)
    note(what, { status: read.status, found: who(idsOf(read, 'leads')), detail: read.body?.detail })
  }
  const narrowed = deals.map((id) => `filter[id][]=${id}`).join('&')
  await list('a whole name, another case', `${narrowed}&filter[name]=lib%20ALPHA`)
  await list('a part of a name', `${narrowed}&filter[name]=LIB%20alp`)
  await list('a range of sums', `${narrowed}&filter[price][from]=100&filter[price][to]=200`)
  await list(
    'a closed stage',
    `${narrowed}&filter[statuses][0][pipeline_id]=${pipeline}&filter[statuses][0][status_id]=142`,
  )
  await list('from the top', `${narrowed}&order[id]=desc`)
  await list('a filter by a field', `filter[custom_fields_values][${fields.text}][]=alpha`)

  /* Are the spaces around a name and a text kept: the library asks without them. */
  const padded = await side.ask('POST', '/api/v4/leads', [
    { name: ' LIB pad ', custom_fields_values: [value(fields.text, ' pad ')] },
  ])
  const pad = side.name('<padded>', idsOf(padded, 'leads')[0])
  const kept = (await side.ask('GET', `/api/v4/leads/${pad}`)).body
  note('a padded name and text', { name: kept.name, text: kept.custom_fields_values?.[0]?.values?.[0]?.value })
  await list('a name asked without its spaces', `filter[id][]=${pad}&filter[name]=LIB%20pad`)

  const all: [string, string | number][] = stages
    .filter((id) => id !== incoming)
    .map((id) => [`filter[pipe][${pipeline}][]`, id])
  const page = async (what: string, pairs: [string, string | number][], stagesNamed = all) => {
    const form = new URLSearchParams(
      [['useFilter', 'y'], ...stagesNamed, ...pairs].map(([key, one]) => [key, String(one)]),
    )
    const read = await side.ask('POST', '/ajax/leads/list/', form)
    note(`page: ${what}`, {
      status: read.status,
      found: who(read.body?.response?.items?.map(({ id }: Json) => id) ?? []),
    })
  }
  const of = (type: Type, suffix = '') => `filter[cf][${fields[type]}]${suffix}`
  await page('a text, another case', [[of('text'), 'ALPHA']])
  await page('a part of a text', [[of('text'), 'alph']])
  await page('two texts', [
    [of('text', '[]'), 'alpha'],
    [of('text', '[]'), 'beta'],
  ])
  await page('a number by itself', [[of('numeric'), 10]])
  await page('a range of one number', [
    [of('numeric', '[from]'), 10],
    [of('numeric', '[to]'), 10],
  ])
  await page('a day', [
    [of('date_time', '[from]'), '2027-01-13'],
    [of('date_time', '[to]'), '2027-01-18'],
  ])
  await page('checked', [[of('checkbox'), 'Y']])
  await page('not checked', [[of('checkbox'), 'N']])
  await page('an option', [[of('select', '[]'), options[0]!]])
  await page('a field nobody has', [['filter[cf][1]', 'x']])
  await page('every stage', [[of('text'), 'alpha']], [])
  await page('two a page, the second', [
    ['ELEMENT_COUNT', 2],
    ['PAGEN_1', 2],
  ])
}

/** The contact and company of an incoming request: amo's page lists show them as the official ones do. */
async function askingOnPages({ side, note, who }: World): Promise<void> {
  const now = Math.floor(Date.now() / 1000)
  const made = await side.ask('POST', '/api/v4/leads/unsorted/forms', [
    {
      source_name: 'LIB',
      source_uid: `lib-${now}`,
      created_at: now,
      metadata: { form_id: 'lib', form_name: 'LIB', form_page: 'https://example.com', form_sent_at: now },
      _embedded: {
        leads: [{ name: 'LIB request' }],
        contacts: [{ name: 'LIB asking' }],
        companies: [{ name: 'LIB asking firm' }],
      },
    },
  ])
  const cards = first(made, 'unsorted')?._embedded
  side.name('<asking>', cards?.contacts?.[0]?.id)
  /* The answer to a form does not name the company. */
  const firms = await side.ask('GET', '/api/v4/companies?limit=250')
  const firm = firms.body?._embedded?.companies?.find((one: Json) => one.name === 'LIB asking firm')
  side.name('<asking firm>', firm?.id)
  for (const kind of ['contacts', 'companies']) {
    const form = new URLSearchParams([['useFilter', 'y']])
    const read = await side.ask('POST', `/ajax/contacts/list/${kind}/`, form)
    const found = who(read.body?.response?.items?.map(({ id }: Json) => id) ?? [])
    note(`page of ${kind} with an incoming request`, {
      status: read.status,
      found: found.filter((name) => String(name).startsWith('<asking')),
    })
  }
}

/** Ties: what amo writes of a request it refuses, and what its filters heed. */
async function ties({ side, say, note, who, made }: World): Promise<void> {
  const [leads, contacts] = [
    await side.ask('POST', '/api/v4/leads', [{ name: 'LIB tied' }, { name: 'LIB other' }]),
    await side.ask('POST', '/api/v4/contacts', [{ name: 'LIB p' }, { name: 'LIB q' }, { name: 'LIB r' }]),
  ]
  const [deal, other] = idsOf(leads, 'leads').map((id, place) => side.name(`<tied ${place}>`, id))
  const [p = 0, q = 0, r = 0] = idsOf(contacts, 'contacts').map((id, place) => side.name(`<person ${place}>`, id))
  const contact = (id: number, main?: boolean) => ({
    to_entity_id: id,
    to_entity_type: 'contacts',
    ...(main !== undefined && { metadata: { is_main: main } }),
  })
  const element = (quantity: number, catalog_id = made.catalog) => ({
    to_entity_id: made.elements[0],
    to_entity_type: 'catalog_elements',
    metadata: { catalog_id, quantity },
  })
  const at = `/api/v4/leads/${deal}`
  const links = async (what: string, query = '') => {
    const read = await side.ask('GET', `${at}/links${query}`)
    note(
      what,
      read.body?._embedded?.links?.map((link: Json) => ({
        to: who([link.to_entity_id]),
        kind: link.to_entity_type,
        main: link.metadata?.main_contact,
        quantity: link.metadata?.quantity,
      })),
    )
  }
  await say('link', 'POST', `${at}/link`, [contact(p), element(2.5)])
  await links('tied')
  await say('one that is not there', 'POST', `${at}/link`, [contact(1), contact(q)])
  await links('the other is tied')
  await say('a quantity of nought', 'POST', `${at}/link`, [contact(r), element(0)])
  await links('nothing more')
  await say('a list that is not the element’s', 'POST', `${at}/link`, [element(1, made.catalog + 1), contact(r)])
  await say('the main one', 'POST', `${at}/link`, [contact(q, true), element(4)])
  await links('after')
  await links('a type alone', '?filter[to_entity_type]=contacts')
  await links(
    'an element without its list',
    `?filter[to_entity_type]=catalog_elements&filter[to_entity_id]=${made.elements[0]}`,
  )
  await links(
    'an element with its list',
    `?filter[to_entity_type]=catalog_elements&filter[to_entity_id]=${made.elements[0]}&filter[to_catalog_id]=${made.catalog}`,
  )
  await say('a card that is not there', 'GET', '/api/v4/leads/1/links')
  await say('untie an element without its list', 'POST', `${at}/unlink`, [
    { to_entity_id: made.elements[0], to_entity_type: 'catalog_elements' },
  ])
  await links('still tied')
  await say('untie with one that is not there', 'POST', `${at}/unlink`, [contact(r), contact(1)])
  await say('untie from a card that is not there', 'POST', '/api/v4/leads/1/unlink', [contact(p)])

  await say('many ties, one card not there', 'POST', '/api/v4/leads/link', [
    { entity_id: other, ...contact(p) },
    { entity_id: 1, ...contact(p) },
  ])
  const bulk = async (what: string, ids: number[]) => {
    const read = await side.ask('GET', `/api/v4/leads/links?${ids.map((id) => `filter[entity_id][]=${id}`).join('&')}`)
    note(what, { status: read.status, links: read.body?._embedded?.links?.length, detail: read.body?.detail })
  }
  await bulk('of two', [deal!, other!])
  await bulk('of one that is not there among them', [other!, 1])
  await bulk(
    '51 ids',
    Array.from({ length: 51 }, (_, place) => place + 1),
  )
  await bulk('no ids', [])
  await say('followers', 'GET', `${at}/subscriptions`)
  await say('followers of nobody', 'GET', '/api/v4/leads/1/subscriptions')
}

async function tags({ side, say, note }: World): Promise<void> {
  const add = (what: string, kind: string, body: unknown[]) => say(what, 'POST', `/api/v4/${kind}/tags`, body)
  await add('new tags', 'leads', [{ name: 'LIB tag', color: 'DDEBB5', request_id: 'x' }, { name: 'LIB other' }])
  await add('again, one twice', 'leads', [
    { name: 'LIB tag', color: 'FF8F92' },
    { name: 'LIB new' },
    { name: 'LIB new' },
  ])
  await add('a colour of nothing', 'leads', [{ name: 'LIB bad', color: '123456' }])
  await add('an emoji', 'leads', [{ name: 'LIB a😀b' }])
  await add('tags of contacts', 'contacts', [{ name: 'LIB shared' }])
  await add('of companies', 'companies', [{ name: 'LIB shared' }])
  await add(
    '251 tags',
    'leads',
    Array.from({ length: 251 }, (_, place) => ({ name: `LIB ${place}` })),
  )
  const found = async (what: string, query: string) => {
    const read = await side.ask('GET', `/api/v4/leads/tags?${query}`)
    note(what, {
      status: read.status,
      tags: read.body?._embedded?.tags?.map(({ name, color }: Json) => [name, color]),
    })
  }
  await found('a whole name, another case', 'filter[name]=lib%20TAG')
  await found('two names', 'filter[name][]=LIB%20tag&filter[name][]=LIB%20other')
  await found('a part', 'query=B%20ta')
  for (const query of ['query=0', 'query=00', 'filter[name]=0']) {
    const { status, body } = await side.ask('GET', `/api/v4/leads/tags?${query}`)
    note(`tags by ${query}`, { status, isAll: (body?._embedded?.tags?.length ?? 0) > 1 })
  }
}

/** In what order cards come, and how a search is cut into pages. */
async function orders({ side, note }: World): Promise<void> {
  for (const type of ['leads', 'contacts', 'companies'] as const) {
    const ids: number[] = []
    for (let place = 1; place <= 4; place += 1)
      ids.push(...idsOf(await side.ask('POST', `/api/v4/${type}`, [{ name: `LIB order ${place}` }]), type))
    for (const place of [2, 0]) {
      await Bun.sleep(1100)
      await side.ask('PATCH', `/api/v4/${type}/${ids[place]}`, { name: `LIB order ${place + 1} changed` })
    }
    /* The words of a card just changed are found a moment later. */
    await Bun.sleep(3000)
    const named = ids.map((id) => `filter[id][]=${id}`).join('&')
    for (const asked of [named, 'query=LIB%20order'])
      for (const order of ['', '&order[id]=desc', '&order[updated_at]=asc'])
        for (const limit of [4, 2]) {
          const { body } = await side.ask('GET', `/api/v4/${type}?${asked}${order}&limit=${limit}`)
          note(`${type} by ${asked === named ? 'ids' : 'words'}${order}, ${limit} a page`, {
            order: body?._embedded?.[type]?.map((card: Json) => ids.indexOf(card.id) + 1),
          })
        }
  }
}

/** The bin. */
async function bin({ side, note, who }: World): Promise<void> {
  const reply = await side.ask('POST', '/api/v4/leads', [{ name: 'LIB gone' }])
  const gone = side.name('<gone>', idsOf(reply, 'leads')[0])
  await side.ask('POST', '/ajax/leads/multiple/delete/', new URLSearchParams([['ID[]', String(gone)]]))
  const read = await side.ask('GET', `/api/v4/leads?with=only_deleted&filter[id][]=${gone}`)
  const card = read.body?._embedded?.leads?.[0]
  note('in the bin', {
    who: who(card ? [card.id] : []),
    name: card?.name,
    price: card?.price,
    deleted: card?.is_deleted,
    updated: typeof card?.updated_at,
  })
}

async function talk(side: Side, tell: Tell): Promise<void> {
  const world = await worldOf(side, tell)
  await batches(world)
  await filters(world)
  await askingOnPages(world)
  await ties(world)
  await tags(world)
  await bin(world)
  await orders(world)
}

async function idsInPages(pages: AsyncIterable<Page<Lead>>): Promise<string[]> {
  const names: string[] = []
  for await (const { items } of pages) names.push(...items.map((lead) => lead.name ?? ''))
  return names
}

/** The library itself at work. */
async function work(amo: Amo): Promise<Json> {
  const told: Json = {}
  const byName = new Map((await amo.directory.fields('leads')).map((one) => [one.name, one.id]))
  const idOf = (type: Type) => byName.get(FIELD_NAMES[type]) ?? 0
  const [text, numeric, checkbox] = [idOf('text'), idOf('numeric'), idOf('checkbox')]

  const made = await amo.leads.createMany([
    { name: 'LIB lib one', price: 5, fields: { [text]: 'gamma', [numeric]: 7, [checkbox]: true } },
    { name: 'LIB lib two', fields: { [text]: 'gamma', [idOf('select')]: 'Green' } },
    { name: 'LIB lib three', status_id: 142, fields: { [text]: 'gamma' } },
  ])
  const [one = 0, two = 0] = made.map(({ id }) => id)
  const changed = await amo.leads.updateMany([{ id: 1, price: 2 }, { id: one, price: 6 }, { id: two }])
  told.changes = changed.map(({ outcome }) => outcome)

  told.byText = await idsInPages(amo.leads.pages({ fields: { [text]: 'gamma' } }))
  told.byNumberFromTop = await idsInPages(
    amo.leads.pages({ fields: { [numeric]: { from: 7 } }, direction: 'desc', price: { from: 1 } }),
  )
  told.unchecked = await idsInPages(amo.leads.pages({ fields: { [text]: 'gamma', [checkbox]: false } }))
  told.byOption = await idsInPages(amo.leads.pages({ fields: { [idOf('select')]: 'Green' } }))
  told.byName = await idsInPages(amo.leads.pages({ name: 'lib LIB ONE' }))

  const complex = await amo.leads.createComplexMany([
    { lead: { name: 'LIB lib c1' }, contact: { name: 'LIB lib contact' } },
    { lead: { name: 'LIB lib c2' } },
  ])
  const [c1 = 0, c2 = 0] = complex.map(({ id }) => id)
  told.complex = complex.map(({ contact_id, merged }) => [contact_id === null, merged])
  const contact = complex[0]?.contact_id ?? 0
  told.links = [...(await amo.leads.linksOf([c1, c2, 1])).values()].map((links) => links.length)
  const elements = ofAccount ?? { catalog: CATALOG, elements: ELEMENTS }
  await amo.leads.link(c2, {
    contacts: [{ id: contact, is_main: true }],
    catalog_elements: [{ id: elements.elements[1], catalog_id: elements.catalog, quantity: 3 }],
  })
  told.tied = (await amo.leads.links(c2)).map(({ to_entity_type, metadata }) => [to_entity_type, metadata?.quantity])
  told.oneFails = await refusal(amo.leads.link(c2, { contacts: [1, contact] }))
  told.tags = (await amo.tags('leads').createMany(['LIB lib', 'LIB lib'])).map(({ name }) => name)
  told.subscribers = [await amo.leads.subscribers(c1), await amo.leads.subscribers(1)]
  told.namesRefused = await refusal(amo.contacts.update(contact, { last_name: 'x' }))
  await createPrivate(amo).remove('leads', [c1])
  const binned: Json[] = []
  for await (const { items } of amo.leads.deleted({ id: [c1] })) binned.push(...items)
  told.binned = binned.map((card) => [card.id === c1, typeof card.updated_at, typeof card.updated_by])
  told.addPhone = [
    (await amo.contacts.addValues(contact, { PHONE: '375290000001' })) !== null,
    await amo.contacts.addValues(contact, { PHONE: '+375290000001' }),
  ]
  told.byPhone = (await amo.contacts.byPhone('+375 (29) 000-00-01')).length
  const error: unknown = await amo.leads.get(0).then(
    () => undefined,
    (reason: unknown) => reason,
  )
  told.nought = isAmoError(error) ? error.kind : 'taken'
  return told
}

async function cleanUp(real: Side, amo: Amo): Promise<void> {
  const own = createPrivate(amo)
  const unsorted = (await real.ask('GET', '/api/v4/leads/unsorted?limit=100')).body?._embedded?.unsorted ?? []
  for (const request of unsorted) {
    if (JSON.stringify(request).includes('LIB'))
      await real.ask('DELETE', `/api/v4/leads/unsorted/${request.uid}/decline`)
  }
  const fields = (await real.ask('GET', '/api/v4/leads/custom_fields?limit=250')).body?._embedded?.custom_fields ?? []
  for (const field of fields) {
    if (field.name.startsWith('LIB ')) await real.ask('DELETE', `/api/v4/leads/custom_fields/${field.id}`)
  }
  if (ofAccount) await own.remove('catalogs', [ofAccount.catalog])
  for (const kind of ['leads', 'contacts'] as const) {
    const found: number[] = []
    for await (const { items } of amo.tags(kind).pages({ query: 'LIB' })) found.push(...items.map(({ id }) => id))
    await own.remove('tags', found)
  }
}

export const cards: Section = { seed, prepare, talk, work, cleanUp }
