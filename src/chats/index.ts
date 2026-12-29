import { setTimeout as sleep } from 'node:timers/promises'

import { z } from '#zod'

import { readBody } from '../answers.ts'
import { type Budget, createBudget, type Priority } from '../budget.ts'
import { AmoError, isAmoError } from '../errors.ts'
import type { Page } from '../pages.ts'
import { checked } from '../requests.ts'
import { extra, softObject } from '../shapes/soft.ts'
import {
  type AmoFetch,
  type Answer,
  createTransport,
  type Ending,
  type Observation,
  type Parts,
  type Transport,
} from '../transport.ts'
import { signedHeaders } from './sign.ts'

export { type ChatHook, isHookSigned, type MessageHook, type ReactionHook, readHook, type TypingHook } from './hook.ts'
export { signedHeaders } from './sign.ts'
export { AmoError, type AmoErrorKind, type Fault, isAmoError } from '../errors.ts'

/* THE CHATS OF AMO (amojo): a host of its own, where an integration with a channel of chats speaks for a messenger. No key:
   every request is signed with the secret of the channel. Written from the reference and from code running against amo;
   nothing of it has been tried by ourselves, we have no channel. */

export interface AmojoOptions {
  /** The id and the secret of the channel, both given at its registration. */
  channelId: string
  channelSecret: string
  /** `https://amojo.amocrm.ru` by default; `https://amojo.kommo.com` for Kommo. */
  origin?: string
  /** 7 requests a second by default. */
  budget?: Budget
  fetch?: AmoFetch
  /** `off` by default: a copy of production holds live secrets. */
  writes?: 'on' | 'off'
  observe?: (observation: Observation) => void
  ended?: (ending: Ending) => void
  attempts?: number
  priority?: Priority
  timeoutsMs?: readonly number[]
  signal?: AbortSignal
}

const text = z.string().min(1)
const externalId = z.string().regex(/^[\u0020-\u007E]{1,40}$/u)
const profile = z.strictObject({ phone: z.string().optional(), email: z.string().optional() })
const participant = z.strictObject({
  /** Your id of the person (or of the bot). */
  id: text,
  name: text,
  /** The id of amo: of a user of the account (his `amojo_id`) or of the bot of the channel. */
  ref_id: z.string().optional(),
  /* amo takes an empty text for «none», and running code sends it so. */
  avatar: z.union([z.url(), z.literal('')]).optional(),
  profile: profile.optional(),
  profile_link: z.url().optional(),
})

const location = z.strictObject({ lon: z.number(), lat: z.number() })
const contact = z.strictObject({ name: text, phone: text })
const post = z.strictObject({
  id: text,
  url: z.url(),
  preview_url: z.url().optional(),
  preview_permalink: z.url().optional(),
  username: z.string().optional(),
  caption: z.string().optional(),
})
const delivery = z.strictObject({
  status_code: z.int(),
  error_code: z.int().optional(),
  error: z.string().optional(),
})
const extras = {
  callback_data: z.string().optional(),
  delivery_status: delivery.optional(),
  media_duration: z.int().nonnegative().optional(),
  shared_post: z
    .strictObject({
      url: z.url(),
      type: z.literal('post').optional(),
      preview_link: z.url().optional(),
      preview_permalink: z.url().optional(),
      site_name: z.string().optional(),
    })
    .optional(),
  /** A comment on a post: the message goes to the talk of that post. */
  post: post.optional(),
}
/* amo fetches `media` after it has accepted the message: the address has to live for a while. */
const file = { media: z.url(), file_name: text, file_size: z.int().positive(), text: z.string().optional() }
const loose = { media: z.url(), file_name: z.string().optional(), file_size: z.int().positive().optional() }
const content = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('text'), text, ...extras }),
  z.strictObject({ type: z.enum(['picture', 'file', 'video']), ...file, ...extras }),
  z.strictObject({ type: z.enum(['voice', 'audio']), ...loose, text: z.string().optional(), ...extras }),
  z.strictObject({
    type: z.literal('sticker'),
    ...loose,
    media: z.url().optional(),
    sticker_id: z.string().optional(),
    text: z.string().optional(),
    ...extras,
  }),
  z.strictObject({ type: z.literal('location'), location, text: z.string().optional(), ...extras }),
  z.strictObject({ type: z.literal('contact'), contact, text: z.string().optional(), ...extras }),
])
/* A change keeps the file when none is named. */
const changedContent = z.strictObject({
  type: z.enum(['text', 'contact', 'file', 'video', 'picture', 'voice', 'audio', 'sticker', 'location']),
  text: z.string().optional(),
  media: z.url().optional(),
  file_name: z.string().optional(),
  file_size: z.int().positive().optional(),
  location: location.optional(),
  contact: contact.optional(),
})

const embedded = z.strictObject({
  /** With `id` (of amo) or `msgid` (yours) amo finds the rest itself. */
  id: z.string().optional(),
  msgid: z.string().optional(),
  type: z.string().optional(),
  text: z.string().optional(),
  file_name: z.string().optional(),
  file_size: z.int().optional(),
  media_duration: z.int().optional(),
  location: location.optional(),
  contact: contact.optional(),
  timestamp: z.int().optional(),
  msec_timestamp: z.int().optional(),
  sender: z
    .strictObject({ id: z.string().optional(), ref_id: z.string().optional(), name: z.string().optional() })
    .optional(),
})

/* Seconds; milliseconds here would be a date in the year 50 000, and seconds for milliseconds one in 1970. */
const seconds = z.int().positive().lt(100_000_000_000)
const milliseconds = z.int().gte(100_000_000_000)
const chatId = {
  /** Your id of the chat. */
  conversation_id: z.string().min(1).optional(),
  /** The id of amo: needed to tie your chat to one begun by «write first». */
  conversation_ref_id: z.string().min(1).optional(),
}
const hasChat = (input: { conversation_id?: string; conversation_ref_id?: string }) =>
  input.conversation_id !== undefined || input.conversation_ref_id !== undefined

const newMessage = z
  .strictObject({
    msgid: text,
    ...chatId,
    sender: participant,
    /** Absent for a message of the person himself; given for one written to him. */
    receiver: participant.optional(),
    message: content,
    /** No incoming request and no notice to the managers: for history. */
    silent: z.boolean().default(false),
    source: z.strictObject({ external_id: externalId }).optional(),
    reply_to: z.strictObject({ message: embedded }).optional(),
    /* amo forwards one message at a time. */
    forwards: z
      .strictObject({
        messages: z.array(embedded).length(1),
        conversation_id: z.string().optional(),
        conversation_ref_id: z.string().optional(),
      })
      .optional(),
    timestamp: seconds.optional(),
    msec_timestamp: milliseconds.optional(),
  })
  .refine(hasChat, { path: ['conversation_id'] })

const editedMessage = z
  .strictObject({
    /** Yours; with `id` (of amo) it becomes yours for that message. */
    msgid: text,
    id: z.string().optional(),
    ...chatId,
    message: changedContent,
    timestamp: seconds.optional(),
    msec_timestamp: milliseconds.optional(),
  })
  .refine(hasChat, { path: ['conversation_id'] })

const chatInput = z.strictObject({
  conversation_id: text,
  source: z.strictObject({ external_id: externalId }).optional(),
  user: z.strictObject({
    id: text,
    name: text,
    avatar: z.url().optional(),
    profile: profile.optional(),
    profile_link: z.url().optional(),
  }),
})
const typingInput = z.strictObject({
  conversation_id: text,
  sender: z.strictObject({ id: text }),
  duration_ms: z.int().positive().optional(),
})
const reactionInput = z
  .strictObject({
    ...chatId,
    /** The message: `id` of amo or your `msgid`. */
    id: z.string().optional(),
    msgid: z.string().optional(),
    /** `ref_id` is needed to react for a manager. */
    user: z.strictObject({ id: text, ref_id: z.string().optional() }),
    type: z.enum(['react', 'unreact']),
    emoji: z.string().optional(),
  })
  .refine(hasChat, { path: ['conversation_id'] })
  .refine((input) => input.id !== undefined || input.msgid !== undefined, { path: ['msgid'] })
const statusInput = z.discriminatedUnion('status_code', [
  /* 1 delivered, 2 read. */
  z.strictObject({ status_code: z.union([z.literal(1), z.literal(2)]) }),
  z.strictObject({
    status_code: z.literal(-1),
    /* 901 the chat is deleted, 902 the integration is off, 903 a fault of the server, 904 no chat can be opened, 905 other. */
    error_code: z.literal([901, 902, 903, 904, 905]),
    error: text,
  }),
])
const connectInput = z.strictObject({
  /** `amojo_id` of the account (`GET /api/v4/account?with=amojo_id`). */
  account_id: text,
  title: z.string().optional(),
  /* `readHook` reads the second version alone; the first is no longer supported by amo. */
  hook_api_version: z.literal('v2').default('v2'),
  is_time_window_disabled: z.boolean().optional(),
})

export type ChatConnect = z.input<typeof connectInput>
export type NewChat = z.input<typeof chatInput>
export type NewChatMessage = z.input<typeof newMessage>
export type EditedChatMessage = z.input<typeof editedMessage>
export type ChatTyping = z.input<typeof typingInput>
export type ChatReaction = z.input<typeof reactionInput>
export type ChatDeliveryStatus = z.input<typeof statusInput>

const connectionShape = softObject({
  account_id: z.string(),
  scope_id: z.string(),
  title: extra(z.string()),
  hook_api_version: extra(z.string()),
  is_time_window_disabled: extra(z.boolean()),
})
export type ChatConnection = z.infer<typeof connectionShape>
const chatShape = softObject({
  id: z.string(),
  user: softObject({
    id: z.string(),
    client_id: z.string().optional(),
    name: extra(z.string()),
    avatar: extra(z.string()),
    phone: extra(z.string()),
    email: extra(z.string()),
    profile_link: extra(z.string()),
  }),
})
export type CreatedChat = z.infer<typeof chatShape>
const sentShape = softObject({
  new_message: softObject({
    /** Of amo. */
    msgid: z.string(),
    /** Yours. */
    ref_id: z.string().optional(),
    conversation_id: z.string().optional(),
    sender_id: z.string().optional(),
    receiver_id: z.string().nullish(),
  }),
})
export type SentChatMessage = z.infer<typeof sentShape>['new_message']

const person = softObject({ id: z.string(), client_id: z.string().optional(), name: z.string().optional() })
const historyMessageShape = softObject({
  timestamp: z.int(),
  msec_timestamp: extra(z.int()),
  sender: person,
  receiver: person.optional(),
  message: softObject({
    id: z.string(),
    client_id: z.string().optional(),
    type: z.string(),
    text: z.string().optional(),
    media: z.string().optional(),
    file_name: z.string().optional(),
    file_size: extra(z.int()),
  }),
})
export type HistoryMessage = z.infer<typeof historyMessageShape>
const historyShape = softObject({ messages: z.array(z.unknown()) })

/** The chats of one account connected to the channel. */
export interface ChatScope {
  /** For `conversation_id` that is known already, gives its chat. A chat without messages is not seen in amo. */
  createChat: (chat: NewChat) => Promise<CreatedChat>
  /** A message of the person, or written to him, or history (`silent`). The chat appears by itself. */
  send: (message: NewChatMessage) => Promise<SentChatMessage>
  edit: (message: EditedChatMessage) => Promise<void>
  typing: (who: ChatTyping) => Promise<void>
  react: (reaction: ChatReaction) => Promise<void>
  /** What became of a message amo has sent out; `msgid` is amo's, as the hook gives it. */
  deliveryStatus: (msgid: string, status: ChatDeliveryStatus) => Promise<void>
  /** Newest first. `amoChatId` is amo's id of the chat: `id` of `createChat`, `conversation.id` of a hook. Empty for a chat that is not
   *  there, and by the reference for your own `conversation_id` too. */
  history: (amoChatId: string) => AsyncGenerator<Page<HistoryMessage>, void, void>
}

export interface Amojo {
  /** Again after every installation of the integration: amo disconnects a removed one. */
  connect: (account: ChatConnect) => Promise<ChatConnection>
  /** `false`: the account was not connected. */
  disconnect: (account: { account_id: string }) => Promise<boolean>
  scope: (scopeId: string) => ChatScope
}

const ORIGIN = 'https://amojo.amocrm.ru'
/* Every address of the chats stands under this; errors and the reference name them without it. */
const BASE = '/v2/origin/custom'
const CONNECT = 'POST /{channel_id}/connect'
const DISCONNECT = 'DELETE /{channel_id}/disconnect'
const CHAT = 'POST /{scope_id}/chats'
const SEND = 'POST /{scope_id}'
const TYPING = 'POST /{scope_id}/typing'
const REACT = 'POST /{scope_id}/react'
const STATUS = 'POST /{scope_id}/{msgid}/delivery_status'
const HISTORY = 'GET /{scope_id}/chats/{conversation_id}/history'
/* amo gives no more. */
const HISTORY_PAGE = 50
/* A message is now and then refused with 404 for a while, and the same one is taken later (seen by projects). */
const RETRY_MS = [300, 1000] as const

/** `timestamp` and `msec_timestamp` of a message: what is given, the rest from the other or from the clock. */
function moments(timestamp: number | undefined, msec: number | undefined) {
  const msecond = msec ?? (timestamp === undefined ? Date.now() : timestamp * 1000)
  return { timestamp: timestamp ?? Math.floor(msecond / 1000), msec_timestamp: msecond }
}

/* A 404 says that amo has taken nothing, with words or without them; an account that is not connected is no passing
   thing. */
const isPassing404 = (error: unknown) => isAmoError(error) && error.status === 404 && error.kind !== 'switched_off'

const channelShape = z.object({ channelId: text, channelSecret: text })

export function createAmojo(options: AmojoOptions): Amojo {
  const { channelId, channelSecret } = checked('createAmojo', channelShape, options)
  const {
    origin = ORIGIN,
    writes = 'off',
    priority = 'high',
    attempts = 4,
    observe,
    ended,
    timeoutsMs,
    signal,
  } = options
  if (new URL(origin).origin !== origin) throw new TypeError(`origin must be bare, like ${ORIGIN}`)
  const transport: Transport = createTransport({
    origin: `${origin}${BASE}`,
    tokens: { get: () => '' },
    budget: options.budget ?? createBudget({ perSecond: 7 }),
    fetch: options.fetch ?? ((url, init) => globalThis.fetch(url, init)),
    writes,
    priority,
    attempts,
    timeoutsMs,
    signal,
    observe,
    ended,
    sign: ({ method, url, body }) =>
      signedHeaders(channelSecret, { method, path: new URL(url).pathname, body, date: new Date() }),
  })

  async function pause(ms: number): Promise<void> {
    try {
      await sleep(ms, undefined, { signal })
    } catch (error) {
      /* The caller's own reason and not the timer's. */
      signal?.throwIfAborted()
      throw error
    }
  }

  /** A new message refused with 404 is asked again. */
  async function sendNew(parts: Parts): Promise<Answer> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- one attempt after another
        return await transport.send(SEND, parts)
      } catch (error) {
        const wait = RETRY_MS[attempt - 1]
        if (wait === undefined || attempt >= transport.attempts || !isPassing404(error)) throw error
        // oxlint-disable-next-line no-await-in-loop -- the pause between them
        await pause(wait)
      }
    }
  }

  function scope(scopeId: string): ChatScope {
    if (!scopeId) throw new AmoError('invalid', { faults: [{ path: 'scope_id', code: 'wrong_kind' }] })
    const path = { scope_id: scopeId }
    return {
      async createChat(chat) {
        const body = checked(CHAT, chatInput, chat)
        return readBody(chatShape, CHAT, await transport.send(CHAT, { path, body }))
      },
      async send(message) {
        const { timestamp, msec_timestamp, ...rest } = checked(SEND, newMessage, message)
        const payload = { ...rest, ...moments(timestamp, msec_timestamp) }
        const answer = await sendNew({ path, body: { event_type: 'new_message', payload } })
        return readBody(sentShape, SEND, answer).new_message
      },
      async edit(message) {
        const { timestamp, msec_timestamp, ...rest } = checked(SEND, editedMessage, message)
        const payload = { ...rest, ...moments(timestamp, msec_timestamp) }
        await transport.send(SEND, { path, body: { event_type: 'edit_message', payload }, mayBeEmpty: true })
      },
      async typing(who) {
        await transport.send(TYPING, { path, body: checked(TYPING, typingInput, who), mayBeEmpty: true })
      },
      async react(reaction) {
        await transport.send(REACT, { path, body: checked(REACT, reactionInput, reaction), mayBeEmpty: true })
      },
      async deliveryStatus(msgid, status) {
        const { status_code, ...rest } = checked(STATUS, statusInput, status)
        /* The reference calls the field `status_code`, amo's own guide and code running against amo `delivery_status`: both
           are sent, which of them is read we have not seen. */
        const body = { msgid, status_code, delivery_status: status_code, ...rest }
        await transport.send(STATUS, { path: { ...path, msgid }, body, mayBeEmpty: true })
      },
      async *history(amoChatId) {
        let firstBefore = ''
        for (let offset = 0; ; offset += HISTORY_PAGE) {
          // oxlint-disable-next-line no-await-in-loop -- the next page is asked for when the caller has taken this one
          const answer = await transport.send(HISTORY, {
            path: { ...path, conversation_id: amoChatId },
            query: { offset, limit: HISTORY_PAGE },
          })
          if (answer.body === null) return
          const { messages } = readBody(historyShape, HISTORY, answer)
          if (messages.length === 0) return
          const first = JSON.stringify(messages[0])
          /* A server that ignores `offset` would repeat a page for ever. */
          if (first === firstBefore)
            throw new AmoError('unavailable', { operation: HISTORY, faults: [{ path: 'messages', code: 'same_page' }] })
          firstBefore = first
          const read = messages.map((element) => ({ element, item: historyMessageShape.safeParse(element).data }))
          yield {
            items: read.flatMap(({ item }) => (item === undefined ? [] : [item])),
            rejected: read.filter(({ item }) => item === undefined).map(({ element }) => element),
          }
          /* A page may come a little short although there is more, as lists of amo do (`pages.ts`). */
          if (messages.length <= HISTORY_PAGE / 2) return
        }
      },
    }
  }

  const channel = { channel_id: channelId }
  return {
    async connect(account) {
      const body = checked(CONNECT, connectInput, account)
      return readBody(connectionShape, CONNECT, await transport.send(CONNECT, { path: channel, body }))
    },
    async disconnect(account) {
      const body = checked(DISCONNECT, z.strictObject({ account_id: text }), account)
      try {
        await transport.send(DISCONNECT, { path: channel, body, mayBeEmpty: true })
        return true
      } catch (error) {
        /* amo disconnects a removed integration by itself, and then does not know the account. */
        if (isAmoError(error, 'switched_off') && error.faults[0]?.path === 'channel') return false
        throw error
      }
    },
    scope,
  }
}
