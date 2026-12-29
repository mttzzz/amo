// Talks and the chats of contacts. There is a channel only when the seed gives one: without it amo refuses both the chats
// and the messages. The account it is written from has none, so what a channel opens is as the reference tells it.

import { list, range, readFilters } from './list.ts'
import { ACCEPTED, isObject, NO_CONTENT, problem, type Ctx, type Reply } from './reply.ts'
import type { Talk, TalkMessage } from './types.ts'
import { exists, nextId } from './world.ts'

const EMBEDDED = { lead: 'leads', customer: 'customers' } as const

const view = (ctx: Ctx, talk: Talk) => ({
  ...talk,
  account_id: ctx.world.account.id,
  _embedded: {
    contacts: [{ id: talk.contact_id }],
    ...(talk.entity_type && talk.entity_id && { [EMBEDDED[talk.entity_type]]: [{ id: talk.entity_id }] }),
  },
})

/** A filter by ids: a number or a list. `entity_id` obeys the single form only, a list of it is ignored. */
function filtered(ctx: Ctx, talks: Talk[]): Talk[] {
  let found = talks
  for (const [name, parts] of readFilters(ctx.query)) {
    const wanted = new Set(parts.map((part) => part.value))
    const test: ((talk: Talk) => boolean) | undefined = ctx.noFilters
      ? undefined
      : name === 'talk_id'
        ? (talk) => wanted.has(String(talk.talk_id))
        : name === 'contact_id'
          ? (talk) => wanted.has(String(talk.contact_id))
          : name === 'entity_id' && parts.every((part) => part.keys.length === 0)
            ? (talk) => wanted.has(String(talk.entity_id))
            : name === 'entity_type'
              ? (talk) => wanted.has(talk.entity_type ?? '')
              : name === 'only_in_work'
                ? (talk) => talk.is_in_work
                : undefined
    if (test) found = found.filter(test)
    else for (const part of parts) ctx.ignore(part.param)
  }
  return found
}

/** Neither `_links` nor `_page`; `_total_items` is the size of the page. */
export function listTalks(ctx: Ctx): Reply {
  const talks = filtered(ctx, [...ctx.world.talks.values()]).toSorted((a, b) => a.talk_id - b.talk_id)
  const limit = Math.min(Number(ctx.query.get('limit')) || 250, 250)
  const page = ctx.firstPage ? 1 : Number(ctx.query.get('page')) || 1
  const some = talks.slice((page - 1) * limit, page * limit)
  if (some.length === 0) return NO_CONTENT
  return {
    status: 200,
    list: 'talks',
    json: { _total_items: some.length, _embedded: { talks: some.map((talk) => view(ctx, talk)) } },
  }
}

const talkOf = (ctx: Ctx) => ctx.world.talks.get(Number(ctx.params[0]))
const noTalk = () => problem(404, 'Requested entity not found')

export function getTalk(ctx: Ctx): Reply {
  const talk = talkOf(ctx)
  return talk ? { status: 200, json: view(ctx, talk) } : noTalk()
}

export function closeTalk(ctx: Ctx): Reply {
  const talk = talkOf(ctx)
  if (!talk) return noTalk()
  if (!talk.is_in_work) return { status: 422, json: { title: 'Unprocessable Entity', status: 422 } }
  Object.assign(talk, { status: 'closed', is_in_work: false, updated_at: ctx.now })
  return ACCEPTED
}

/* For the owner of the channel alone. */
const noScope = () => problem(403, 'Invalid scope')

export function listMessages(ctx: Ctx): Reply {
  /* The right is looked at before the talk. */
  if (!ctx.world.channel) return noScope()
  const talk = talkOf(ctx)
  if (!talk) return noTalk()
  return list<TalkMessage>(ctx, {
    key: 'messages',
    items: ctx.world.talkMessages.filter((message) => message.talk_id === talk.talk_id),
    view: ({ talk_id: _, ...message }) => message,
    id: (message) => message.id,
    filters: { created_at: range((message) => message.created_at) },
    natural: (a, b) => a.created_at - b.created_at,
  })
}

export function sendMessage(ctx: Ctx): Reply {
  if (!ctx.world.channel) return noScope()
  const talk = talkOf(ctx)
  if (!talk) return noTalk()
  const body = isObject(ctx.body) ? ctx.body : {}
  if (typeof body.text !== 'string' && !isObject(body.attachment)) return problem(400, 'Invalid request data')
  const id = `00000000-0000-4000-8000-${String(ctx.world.talkMessages.length + 1).padStart(12, '0')}`
  ctx.world.talkMessages.push({
    talk_id: talk.talk_id,
    id,
    chat_id: talk.chat_id,
    text: typeof body.text === 'string' ? body.text : '',
    created_at: ctx.now,
  })
  return { status: 202, json: { id } }
}

const noChannel = () =>
  problem(400, 'Channel must be linked to your client, please setup channel first', {
    see: 'https://www.amocrm.ru/developers/content/chats/chat-capabilities',
  })

export function listContactChats(ctx: Ctx): Reply {
  if (!ctx.world.channel) return noChannel()
  const contacts = new Set(ctx.query.getAll('contact_id[]').map(Number))
  const chats = new Set(ctx.query.getAll('chat_id[]'))
  const found = ctx.world.contactChats.filter(
    (chat) => (contacts.size === 0 || contacts.has(chat.contact_id)) && (chats.size === 0 || chats.has(chat.chat_id)),
  )
  if (found.length === 0) return NO_CONTENT
  return { status: 200, list: 'chats', json: { _total_items: found.length, _embedded: { chats: found } } }
}

/** A chat belongs to one contact: linking it anew moves it. What amo says of a contact that is not there is not known. */
export function linkContactChats(ctx: Ctx): Reply {
  if (!ctx.world.channel) return noChannel()
  if (!Array.isArray(ctx.body) || ctx.body.length === 0) return problem(400, 'Invalid request data')
  const items = ctx.body.map((item) => (isObject(item) ? item : {}))
  if (!items.every((item) => exists(ctx.world, { type: 'contacts', id: item.contact_id as number })))
    return problem(400, 'Invalid request data')
  const chats = items.map((item, index) => {
    const chat = {
      id: nextId(ctx.world, new Set()),
      contact_id: item.contact_id as number,
      chat_id: item.chat_id as string,
    }
    ctx.world.contactChats = [...ctx.world.contactChats.filter((one) => one.chat_id !== chat.chat_id), chat]
    return { ...chat, request_id: typeof item.request_id === 'string' ? item.request_id : String(index) }
  })
  return { status: 200, list: 'chats', json: { _total_items: chats.length, _embedded: { chats } } }
}
