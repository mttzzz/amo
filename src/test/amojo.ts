// The chats of amo (amojo): requests signed by the secret of the channel of the seed. Its refusals are as amo's host has
// shown them; what a connected channel does is as the reference tells it, not seen by ourselves.

import { createHash, createHmac, randomUUID } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'

import { isObject, type Ctx, type Reply } from './reply.ts'
import type { World } from './types.ts'

const refusal = (status: number, type: string, description: string): Reply => ({
  status,
  type: 'application/json; charset=utf-8',
  json: { status: 0, error_code: status, error_type: type, error_description: description },
})
const notFound = (type: string) => refusal(404, type, 'NOT_FOUND')
const badSignature = () => refusal(403, 'ORIGIN_INVALID_SIGNATURE', 'invalid signature')
const ok = (json: unknown): Reply => ({ status: 200, type: 'application/json; charset=utf-8', json })
const done: Reply = { status: 200 }

/** `{channel}` or `{channel}_{account}` after `/v2/origin/custom/`. */
function addressed(path: string): { channel: string; account: string | undefined } {
  const [channel = '', account] = (path.split('/')[4] ?? '').split('_')
  return { channel, account }
}

/** What amo says before anything is done: of the signature, of the channel and of the account. */
export function refusedSignature(
  world: World,
  method: string,
  path: string,
  headers: IncomingHttpHeaders,
  body: Buffer,
): Reply | undefined {
  const { 'x-signature': given, 'content-md5': md5, 'content-type': type, date } = headers
  if (!given) return badSignature()
  const { channel, account } = addressed(path)
  if (channel !== world.channel?.id) return notFound('ORIGIN_NOT_REGISTERED')
  const signed = [method, md5, type, date, path].join('\n')
  const expected = createHmac('sha1', world.channel.secret).update(signed).digest('hex')
  if (md5 !== createHash('md5').update(body).digest('hex') || given !== expected) return badSignature()
  if (account !== undefined && !world.amojo.accounts.has(account)) return notFound('ORIGIN_ACCOUNT_NOT_FOUND')
  return undefined
}

const bodyOf = (ctx: Ctx) => (isObject(ctx.body) ? ctx.body : {})
const invalid = () => refusal(400, 'BAD_REQUEST', 'BAD_REQUEST')

export function connectChannel(ctx: Ctx): Reply {
  const { account_id, title = 'Channel', hook_api_version, is_time_window_disabled = false } = bodyOf(ctx)
  if (typeof account_id !== 'string') return invalid()
  ctx.world.amojo.accounts.add(account_id)
  const scope_id = `${addressed(ctx.path).channel}_${account_id}`
  return ok({ account_id, scope_id, title, hook_api_version, is_time_window_disabled })
}

export function disconnectChannel(ctx: Ctx): Reply {
  const { account_id } = bodyOf(ctx)
  return ctx.world.amojo.accounts.delete(account_id as string) ? done : notFound('ORIGIN_ACCOUNT_NOT_FOUND')
}

/** The chat of your `conversation_id` (or the one `refId` of amo names); made by the first message when there is none. */
function chatOf(ctx: Ctx, conversation: string, user?: Record<string, unknown>, refId?: unknown) {
  const named = [...ctx.world.amojo.chats.values()].find((one) => one.id === refId)
  if (named) return named
  const key = `${ctx.path.split('/')[4]!} ${conversation}`
  let chat = ctx.world.amojo.chats.get(key)
  if (!chat) {
    const profile = isObject(user?.profile) ? user.profile : {}
    chat = {
      id: randomUUID(),
      conversation_id: conversation,
      user: { id: randomUUID(), client_id: user?.id, name: user?.name, avatar: user?.avatar ?? '', ...profile },
    }
    ctx.world.amojo.chats.set(key, chat)
  }
  return chat
}

export function createChat(ctx: Ctx): Reply {
  const { conversation_id, user } = bodyOf(ctx)
  if (typeof conversation_id !== 'string' || !isObject(user) || typeof user.id !== 'string') return invalid()
  const { id, user: known } = chatOf(ctx, conversation_id, user)
  return ok({ id, user: known })
}

export function postMessage(ctx: Ctx): Reply {
  const { event_type, payload } = bodyOf(ctx)
  if (!isObject(payload) || !isObject(payload.message)) return invalid()
  if (event_type === 'edit_message') {
    const known = ctx.world.amojo.messages.find((one) => one.ref_id === payload.msgid || one.msgid === payload.id)
    if (!known) return notFound('NOT_FOUND')
    Object.assign(known.message, payload.message)
    return done
  }
  const { msgid, sender, receiver, conversation_id, conversation_ref_id } = payload
  const conversation = conversation_id ?? conversation_ref_id
  if (
    event_type !== 'new_message' ||
    typeof msgid !== 'string' ||
    !isObject(sender) ||
    typeof conversation !== 'string'
  )
    return invalid()
  const scope = ctx.path.split('/')[4]!
  /* amo's guide: the chats do not take two messages of one `msgid`. How it refuses the second has not been seen. */
  if (ctx.world.amojo.messages.some((one) => one.scope === scope && one.ref_id === msgid)) return invalid()
  const chat = chatOf(ctx, conversation, isObject(receiver) ? receiver : sender, conversation_ref_id)
  const message = {
    scope,
    msgid: randomUUID(),
    ref_id: msgid,
    conversation_id: conversation,
    chat_id: chat.id,
    sender,
    ...(isObject(receiver) && { receiver }),
    message: payload.message,
    timestamp: payload.timestamp as number,
    msec_timestamp: payload.msec_timestamp as number,
    silent: payload.silent === true,
  }
  ctx.world.amojo.messages.push(message)
  return ok({
    new_message: {
      conversation_id: message.conversation_id,
      sender_id: sender.id,
      receiver_id: isObject(receiver) ? receiver.id : null,
      msgid: message.msgid,
      ref_id: msgid,
    },
  })
}

export function typing(ctx: Ctx): Reply {
  return typeof bodyOf(ctx).conversation_id === 'string' ? { status: 204 } : invalid()
}

export function react(ctx: Ctx): Reply {
  const { id, msgid } = bodyOf(ctx)
  const known = ctx.world.amojo.messages.some((one) => one.ref_id === msgid || one.msgid === id)
  return known ? done : notFound('NOT_FOUND')
}

export function deliveryStatus(ctx: Ctx): Reply {
  const msgid = decodeURIComponent(ctx.params[1]!)
  const message = ctx.world.amojo.messages.find((one) => one.msgid === msgid)
  if (!message) return notFound('NOT_FOUND')
  message.delivery_status = bodyOf(ctx)
  return done
}

/** Newest first, 50 at most; by amo's id of the chat. */
export function history(ctx: Ctx): Reply {
  const [scope, chatId] = ctx.params.map((param) => decodeURIComponent(param))
  const found = ctx.world.amojo.messages.filter((one) => one.scope === scope && one.chat_id === chatId).toReversed()
  const offset = Number(ctx.query.get('offset')) || 0
  const limit = Math.min(Number(ctx.query.get('limit')) || 50, 50)
  const messages = found.slice(offset, offset + limit).map((one) => ({
    timestamp: one.timestamp,
    msec_timestamp: one.msec_timestamp,
    sender: { id: one.sender.id, client_id: one.sender.id, name: one.sender.name },
    ...(one.receiver && { receiver: { id: one.receiver.id, name: one.receiver.name } }),
    message: { ...one.message, id: one.msgid, client_id: one.ref_id },
  }))
  return messages.length === 0 ? { status: 204 } : ok({ messages })
}
