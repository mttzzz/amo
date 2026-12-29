import type { Amo } from '../../src/index.ts'
import { first, type Json, refusal, type Section, type Side, type Tell, until } from './side.ts'

/* SOURCES, BUTTONS FOR A SITE, SALESBOT, TEMPLATES OF CHATS, TALKS, SHORT LINKS, WEBHOOKS. For an account whose key is of an
   integration with a widget: without one amo refuses sources. Nobody is written to: the bots made here only tag a deal of
   our own, no channel of chats exists, and the addresses of webhooks are on example.com. */

const BOTS = ['LIB bot', 'LIB bot off']
const TAG = 'LIB ran'
const BOT_TEXT = JSON.stringify([
  { question: [{ handler: 'action', params: { name: 'set_tag', params: { type: 2, value: TAG } } }] },
])
const HOOK = 'https://example.com/lib-hook'
/* amo remembers removed sources by their external ids: each run has its own, the same on both sides. */
const RUN = Date.now().toString(36)
const [A, B, C, W] = ['a', 'b', 'c', 'w'].map((name) => `lib-${name}-${RUN}`)

/* A short address, a script of a button and the numbers inside a sentence differ between any two accounts. */
function plain(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(plain)
  if (typeof value === 'object' && value !== null)
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => key !== 'script')
        .map(([key, item]) => [
          key,
          key === 'url' && String(item).startsWith('https://amo.sh/') ? '<short>' : plain(item),
        ]),
    )
  return typeof value === 'string' ? value.replaceAll(/\d{6,}/gu, '<number>') : value
}

async function prepare({ ask }: Side): Promise<void> {
  const made: number[] = []
  for (const name of BOTS) {
    const bot = { id: 0, name, text: BOT_TEXT, positions: '[]' }
    made.push(first(await ask('POST', '/ajax/v2/salesbot/', { salesbot: [bot] }), 'items')?.id)
  }
  const off = made[1]!
  await ask('PATCH', '/ajax/v4/bots/', { [off]: { id: off, active: false } })
}

async function talk(side: Side, tell: Tell): Promise<void> {
  const { ask, name } = side
  const say = async (what: string, method: string, path: string, body?: unknown) => {
    const reply = await ask(method, path, body)
    tell(what, { ...reply, body: plain(reply.body) })
    return reply
  }

  const account = (await ask('GET', '/api/v4/account')).body
  name('<account>', account.id)
  name('<me>', account.current_user_id)
  const pipeline = first(await ask('GET', '/api/v4/leads/pipelines'), 'pipelines')
  const pipelineId = name('<pipeline>', pipeline?.id)

  // Sources.
  const sources = '/api/v4/sources'
  await say('no sources', 'GET', sources)
  await say('missing source', 'GET', `${sources}/1`)
  await say('nothing to make', 'POST', sources, [])
  await say('a source without pipeline that is not', 'POST', sources, [
    { name: 'LIB', external_id: 'lib-0', pipeline_id: 1 },
  ])
  await say('a long name', 'POST', sources, [{ name: 'x'.repeat(129), external_id: 'lib-0' }])
  await say('a name in no letters of ascii', 'POST', sources, [{ name: 'LIB', external_id: 'lib-ы' }])
  await say('an unknown key of a service', 'POST', sources, [
    { name: 'LIB', external_id: 'lib-0', services: [{ type: 'whatsapp', params: { nonsense: 1 }, pages: [] }] },
  ])
  const made = await say('two sources', 'POST', sources, [
    { name: 'LIB a', external_id: A },
    { name: 'LIB b', external_id: B, default: true },
  ])
  const [a = 0, b = 0]: number[] = (made.body?._embedded?.sources ?? []).map((source: Json) => source.id)
  name('<source a>', a)
  name('<source b>', b)
  await say('the same external id', 'POST', sources, [{ name: 'LIB c', external_id: A }])
  await say('an origin code that is none', 'POST', sources, [
    { name: 'LIB c', external_id: C, origin_code: 'lib.none' },
  ])
  await say('a source', 'GET', `${sources}/${a}`)
  await say('sources by external id', 'GET', `${sources}?filter[external_id]=${B}`)
  await say('sources by a list of them', 'GET', `${sources}?filter[external_id][]=${A}&filter[external_id][]=${B}`)
  await say('sources by none', 'GET', `${sources}?filter[external_id]=lib-zzz`)
  await say('an external id that cannot change', 'PATCH', `${sources}/${a}`, { name: 'LIB a2', external_id: 'lib-z' })
  await say('an empty change', 'PATCH', `${sources}/${a}`, {})
  await say('a change of a missing source', 'PATCH', `${sources}/1`, { name: 'LIB' })
  await say('changes with a missing one', 'PATCH', sources, [
    { id: 999_999_999, name: 'x' },
    { id: a, name: 'LIB a3' },
  ])
  await say('nothing of them written', 'GET', `${sources}/${a}`)
  await say('the same one twice', 'PATCH', sources, [
    { id: a, name: 'LIB 1' },
    { id: a, name: 'LIB 2' },
  ])
  await say('removals with a missing one', 'DELETE', sources, [{ id: 999_999_999 }, { id: b }])
  await say('removal of a missing source', 'DELETE', `${sources}/1`)
  await say('a removal', 'DELETE', `${sources}/${b}`)
  await say('removals', 'DELETE', sources, [{ id: a }])
  await say('no sources left', 'GET', sources)
  await say('a removed one comes back', 'POST', sources, [{ name: 'LIB new', external_id: A }])
  await say('with its old name', 'GET', `${sources}/${a}`)
  await say('and goes again', 'DELETE', `${sources}/${a}`)

  // Buttons for a site.
  const buttons = '/api/v4/website_buttons'
  await say('no buttons', 'GET', buttons)
  await say('missing button', 'GET', `${buttons}/1`)
  await say('a button without pipeline', 'POST', buttons, {})
  await say('a button in no pipeline', 'POST', buttons, { pipeline_id: 1, trusted_websites: ['example.com'] })
  await say('a button without domains', 'POST', buttons, { pipeline_id: pipelineId, trusted_websites: [] })
  const button = await say('a button', 'POST', buttons, { pipeline_id: pipelineId, trusted_websites: ['example.com'] })
  const source = name('<button source>', button.body?.source_id)
  const shown = `${buttons}/${source}?with=scripts`
  await until(
    'the button is made',
    async () => (await ask('GET', shown)).body?.creation_status,
    (state) => state === 'created',
  )
  await say('the button', 'GET', shown)
  await say('a domain more', 'PATCH', `${buttons}/${source}`, { trusted_websites: { add: ['example.org'] } })
  await say('an empty change of a button', 'PATCH', `${buttons}/${source}`, {})
  await say('no domain more', 'PATCH', `${buttons}/${source}`, { trusted_websites: { add: [] } })
  await say('the chat of a missing button', 'POST', `${buttons}/1/online_chat`)
  await say('a chat in the button', 'POST', `${buttons}/${source}/online_chat`)
  await say('its source is none of ours', 'GET', `${sources}/${source}`)

  // Salesbot.
  const bots = '/api/v4/bots'
  const list: Json[] = (await ask('GET', bots)).body?._embedded?.items ?? []
  const [on = 0, off = 0] = BOTS.map((wanted) => list.find((bot) => bot.name === wanted)?.id as number)
  name('<bot>', on)
  name('<bot off>', off)
  await say('bots', 'GET', bots)
  await say('a bot with its mark', 'GET', `${bots}/${on}?with=favorite`)
  await say('a missing bot', 'GET', `${bots}/1`)
  await say('a kind of bot that is none', 'GET', `${bots}?filter[type_functionality][]=nonsense`)
  await say('bots of another kind', 'GET', `${bots}?filter[id][]=${on}&filter[type_functionality][]=nps`)

  const contact = first(await ask('POST', '/api/v4/contacts', [{ name: 'LIB contact' }]), 'contacts')?.id
  name('<contact>', contact)
  const deal = first(await ask('POST', '/api/v4/leads', [{ name: 'LIB deal' }]), 'leads')?.id
  name('<lead>', deal)
  const onDeal = { entity_id: deal, entity_type: 'leads' }
  const onContact = { entity_id: contact, entity_type: 'contacts' }
  await say('nothing to run', 'POST', `${bots}/run`, [])
  await say('a run of nothing', 'POST', `${bots}/run`, [{}])
  await say('a company to run on', 'POST', `${bots}/${on}/run`, { entity_id: 1, entity_type: 'companies' })
  await say('a missing deal to run on', 'POST', `${bots}/${on}/run`, { entity_id: 1, entity_type: 'leads' })
  await say('a missing bot to run', 'POST', `${bots}/999999999/run`, onDeal)
  await say('a run', 'POST', `${bots}/${on}/run`, onDeal)
  await say('a run of a switched off bot', 'POST', `${bots}/${off}/run`, onDeal)
  await say('a run on a contact without a chat', 'POST', `${bots}/${on}/run`, onContact)
  await say('runs with a missing deal', 'POST', `${bots}/run`, [
    { bot_id: on, ...onDeal },
    { bot_id: on, entity_id: 1, entity_type: 'leads' },
  ])
  await say('runs with a missing bot', 'POST', `${bots}/run`, [
    { bot_id: on, ...onDeal },
    { bot_id: 999_999_999, ...onDeal },
  ])
  await say('an older run', 'POST', '/api/v2/salesbot/run', [{ bot_id: on, entity_id: deal, entity_type: 2 }])
  await say('an older run on a contact', 'POST', '/api/v2/salesbot/run', [
    { bot_id: on, entity_id: contact, entity_type: 1 },
  ])
  /* The deal's bot runs all the same: seen by its tag, the test server keeps its runs. */
  await say('runs with a contact without a chat', 'POST', `${bots}/run`, [
    { bot_id: on, ...onDeal },
    { bot_id: on, ...onContact },
  ])
  await say('older runs with a contact without a chat', 'POST', '/api/v2/salesbot/run', [
    { bot_id: on, entity_id: contact, entity_type: 1 },
    { bot_id: on, entity_id: deal, entity_type: 2 },
  ])
  await say('a stop', 'POST', `${bots}/${on}/stop`, onDeal)
  await say('a stop of a missing bot', 'POST', `${bots}/999999999/stop`, onDeal)
  await say('a stop on a contact', 'POST', `${bots}/${on}/stop`, onContact)
  await say('nobody waits', 'POST', '/api/v4/salesbot/1/continue/1', {})

  // Templates of chats.
  const templates = '/api/v4/chats/templates'
  await say('no templates', 'GET', templates)
  await say('missing template', 'GET', `${templates}/1`)
  await say('nothing to make of templates', 'POST', templates, [])
  await say('a template of no kind', 'POST', templates, [{ name: 'LIB x', content: 'x', type: 'nonsense' }])
  await say('a long name of a template', 'POST', templates, [{ name: 'x'.repeat(256), content: 'x' }])
  const two = await say('two templates', 'POST', templates, [
    { name: 'LIB a 😀', content: 'LIB 😀', external_id: 'lib-a' },
    {
      name: 'LIB b',
      content: 'LIB b',
      external_id: 'lib-a',
      buttons: [{ type: 'inline', text: 'yes' }],
      request_id: 'r1',
    },
  ])
  const [t = 0, u = 0]: number[] = (two.body?._embedded?.chat_templates ?? []).map((one: Json) => one.id)
  name('<template a>', t)
  name('<template b>', u)
  await say('templates by external id', 'GET', `${templates}?filter[external_id]=lib-a`)
  await say('a template with reviews', 'GET', `${templates}/${t}?with=reviews`)
  await say('a change of a template', 'PATCH', `${templates}/${t}`, { name: 'LIB a2' })
  await say('buttons that cannot go', 'PATCH', `${templates}/${u}`, { buttons: [] })
  await say('a change of a missing template', 'PATCH', `${templates}/999999999`, { name: 'x' })
  await say('template changes with a missing one', 'PATCH', templates, [
    { id: 999_999_999, name: 'x' },
    { id: t, name: 'LIB a3' },
  ])
  await say('nothing of the templates written', 'GET', `${templates}/${t}`)
  await say('a review to nowhere', 'POST', `${templates}/${t}/review`, {})
  await say('a review of nothing', 'POST', `${templates}/999999999/review`, {})
  await say('a decision on nothing', 'POST', `${templates}/${t}/review/999999999`, { status: 'approved' })
  await say('template removals with a missing one', 'DELETE', templates, [{ id: 999_999_999 }, { id: t }])
  await say('removal of a missing template', 'DELETE', `${templates}/999999999`)
  await say('a removal of a template', 'DELETE', `${templates}/${t}`)
  await say('template removals', 'DELETE', templates, [{ id: u }])

  // Talks and chats of contacts.
  await say('no talks', 'GET', '/api/v4/talks')
  await say('no talks of a card', 'GET', `/api/v4/talks?filter[entity_id]=${deal}&filter[entity_type]=lead`)
  await say('a missing talk', 'GET', '/api/v4/talks/1')
  await say('closing a missing talk', 'POST', '/api/v4/talks/1/close', { force_close: true })
  await say('messages for a stranger', 'GET', '/api/v4/talks/1/messages')
  await say('chats without a channel', 'GET', `/api/v4/contacts/chats?contact_id[]=${contact}`)
  await say('a link without a channel', 'POST', '/api/v4/contacts/chats', [{ contact_id: contact, chat_id: 'lib' }])

  // Short links.
  const links = '/api/v4/short_links'
  const linkTo = (entity_id: number, url = 'https://example.com/lib') => ({
    url,
    metadata: { entity_type: 'contacts', entity_id },
  })
  await say('no links', 'POST', links, [])
  await say('a link', 'POST', links, [linkTo(contact), linkTo(contact)])
  await say('a missing contact first', 'POST', links, [linkTo(1), linkTo(contact)])
  await say('a missing contact last', 'POST', links, [linkTo(contact), linkTo(2)])
  await say('no address', 'POST', links, [linkTo(contact, 'not a link')])
  await say('an address not of the web', 'POST', links, [linkTo(contact, 'mailto:a@example.com')])

  // Webhooks.
  const hooks = '/api/v4/webhooks'
  const subscribe = (what: string, body: unknown) => say(what, 'POST', hooks, body)
  await say('no webhooks', 'GET', hooks)
  const made_ = await subscribe('a subscription', { destination: HOOK, settings: ['add_lead'] })
  name('<hook>', made_.body?.id)
  await subscribe('the same again', { destination: HOOK, settings: ['add_lead'] })
  await subscribe('other events', { destination: HOOK.toUpperCase(), settings: ['add_task', 'add_task'], sort: 7 })
  await say('by the address', 'GET', `${hooks}?filter[destination]=${HOOK}`)
  await subscribe('no events', { destination: HOOK, settings: [] })
  await subscribe('an event that is none', { destination: HOOK, settings: ['add_lead', 'nonsense'] })
  await subscribe('no address at all', { settings: ['add_lead'] })
  await subscribe('an address on the machine', { destination: 'http://localhost/lib', settings: ['add_lead'] })
  await subscribe('keys amo has not', { destination: HOOK, settings: ['add_lead'], disabled: true })
  await say('unsubscribing nothing', 'DELETE', hooks, { destination: `${HOOK}-none` })
  await say('unsubscribing', 'DELETE', hooks, { destination: HOOK })
  await say('unsubscribed', 'GET', hooks)
}

async function work(amo: Amo): Promise<Json> {
  const found: Json = {}
  const contact = (await amo.contacts.create({ name: 'LIB contact' })).id
  const deal = (await amo.leads.create({ name: 'LIB deal' })).id

  const made = await amo.sources.create({ name: 'LIB a', external_id: W! })
  found['a source'] = (await amo.sources.all({ external_id: W })).map((source) => source.name)
  found['a source twice'] = await refusal(amo.sources.create({ name: 'LIB', external_id: W! }))
  found['a missing one among changes'] = (
    await amo.sources.updateMany([
      { id: 999_999_999, name: 'x' },
      { id: made.id, name: 'LIB w' },
    ])
  ).map(({ outcome }) => outcome)
  found['missing ones among removals'] = (await amo.sources.removeMany([999_999_999, made.id])).length
  const again = await amo.sources.create({ name: 'LIB again', external_id: W! })
  found['a source that comes back'] = [again.id === made.id, (await amo.sources.get(again.id))?.name]
  await amo.sources.remove(again.id)

  const bots = await Array.fromAsync(amo.bots.pages())
  const [on = 0, off = 0] = BOTS.map((name) => bots.flatMap(({ items }) => items).find((bot) => bot.name === name)?.id)
  found['a switched off bot'] = await refusal(amo.bots.run(off, { entity_id: deal, entity_type: 'leads' }))
  found['a run'] = await refusal(amo.bots.run(on, { entity_id: deal, entity_type: 'leads' }))
  found['an older run on a contact'] = await amo.bots.runOld([
    { bot_id: on, entity_id: contact, entity_type: 'contacts' },
  ])

  const template = await amo.chatTemplates.create({ name: 'LIB t', content: 'LIB' })
  found['a removal of a template'] = await amo.chatTemplates.remove(template.id)
  found['removed already'] = await amo.chatTemplates.remove(template.id)

  const short = await amo.shortLinks.create({ url: 'https://example.com/lib', contact_id: contact })
  found['a short link'] = short.url.startsWith('https://amo.sh/')
  found['a link to nobody'] = await refusal(
    amo.shortLinks.create({ url: 'https://example.com/lib', contact_id: 999_999_999 }),
  )

  const hook = { destination: HOOK, settings: ['add_lead'] as const }
  found.ensured = [(await amo.webhooks.ensure(hook)).done, (await amo.webhooks.ensure(hook)).done]
  found['ensured otherwise'] = (await amo.webhooks.ensure({ ...hook, settings: ['add_task'] })).done
  found.unsubscribed = [await amo.webhooks.unsubscribe(HOOK), await amo.webhooks.unsubscribe(HOOK)]

  found.talks = (await Array.fromAsync(amo.talks.pages())).length
  found['chats without a channel'] = await refusal(amo.contactChats.all({ contact_id: contact }))
  return found
}

/* Whatever a broken run has left. Buttons and their chats have no removal in the API: only the page's own address. */
async function cleanUp({ ask }: Side, amo: Amo): Promise<void> {
  await amo.sources.removeMany((await amo.sources.all()).map((source) => source.id))
  const own: Json[] = (await ask('GET', '/ajax/v4/sources')).body?._embedded?.sources ?? []
  const buttons = (await Array.fromAsync(amo.websiteButtons.pages())).flatMap(({ items }) => items)
  const ids = new Set(buttons.map((button) => button.source_id))
  for (const source of own.filter((one) => one.type === 12)) ids.add(source.id)
  for (const id of ids)
    await ask('POST', '/ajax/settings/pipeline/sources/delete', new URLSearchParams({ 'request[id]': String(id) }))

  const bots: Json[] = (await ask('GET', '/api/v4/bots?limit=250')).body?._embedded?.items ?? []
  const made = bots.filter((bot) => BOTS.includes(bot.name)).map((bot) => bot.id)
  if (made.length > 0) await ask('DELETE', '/ajax/v2/salesbot/', made)

  const templates = (await Array.fromAsync(amo.chatTemplates.pages())).flatMap(({ items }) => items)
  await amo.chatTemplates.removeMany(templates.filter((one) => one.name.startsWith('LIB')).map((one) => one.id))
  for (const hook of await amo.webhooks.all())
    if (hook.destination.toLowerCase().startsWith(HOOK)) await amo.webhooks.unsubscribe(hook.destination)

  const tags: Json[] = (await ask('GET', '/api/v4/leads/tags?limit=250')).body?._embedded?.tags ?? []
  const ran = tags.filter((tag) => tag.name === TAG).map((tag) => tag.id)
  if (ran.length > 0)
    await ask('DELETE', '/ajax/v3/tags', new URLSearchParams(ran.map((id) => ['request[tags][delete][]', String(id)])))
}

export const channels: Section = {
  /* Ids as long as amo's, so that they are called by their names and cut out of sentences alike. */
  seed: {
    account: { id: 9_000_001 },
    users: [{ id: 9_000_002, rights: { is_admin: true } }],
    pipelines: [{ id: 9_000_005, name: 'Sales' }],
    bots: [
      { id: 9_000_003, name: BOTS[0] },
      { id: 9_000_004, name: BOTS[1], active: false },
    ],
  },
  prepare,
  talk,
  work,
  cleanUp,
}
