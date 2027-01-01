import { z } from '#zod'

import { readBody } from '../answers.ts'
import { AmoError, isAmoError } from '../errors.ts'
import { ALL_BAD, type Page } from '../pages.ts'
import { checked, checkId } from '../requests.ts'
import { extra, softObject } from '../shapes/soft.ts'
import type { Transport } from '../transport.ts'
import { hostOf } from './hosts.ts'

/* CHATS AS THE PAGE READS THEM. The history of the official API is given only to the owner of the channel; the page asks
   amo's chat host with a token of its own, which the key may have. */

const SESSION = 'POST /ajax/v1/chats/session'
const HISTORY = 'GET /v1/chats/{amojo_id}/{chat_id}/messages'
const SEND = 'POST /ajax/v2/multiple/leads/chat_send'
const ACCOUNT = 'GET /api/v4/account'
/* A token nearer to its end than this is exchanged before it is used. */
const SPARE_MS = 3_600_000

export interface ChatSession {
  /** `X-Auth-Token` of amo's chat host: a secret, not for a journal. */
  token: string
  /** Seconds; three days from its making. */
  expired_at: number
  /** Whose it is. */
  user: { id: string; name: string }
}

const messageShape = softObject({
  id: z.string().min(1),
  created_at: z.int(),
  msec_created_at: extra(z.number()),
  author: softObject({
    id: z.string(),
    /** `amocrm`: a manager; otherwise the messenger a client writes from. */
    origin: z.string().nullish(),
    name: z.string().nullish(),
  }),
  message: softObject({ type: z.string(), text: z.string().nullish(), media: z.string().nullish() }),
  /** The talk it belongs to. */
  dialog: softObject({ id: z.int() }).nullish(),
})
export type ChatHistoryMessage = z.infer<typeof messageShape>

export interface PageChats {
  /** The token of the chat host, asked once and exchanged when it is over; `renew` asks for another. */
  session: (options?: { renew?: boolean }) => Promise<ChatSession>
  /** The messages of a chat (`chat_id` of a talk), the newest first, page by page. */
  messages: (chatId: string, options?: { limit?: number }) => AsyncGenerator<Page<ChatHistoryMessage>>
  /** **Writes to people**: the message goes into the chats of these deals, as the page's «write to all». Never tried on a
   *  live account. */
  sendToLeads: (leadIds: readonly number[], message: string) => Promise<void>
}

const sessionShape = z.object({
  response: z.object({
    chats: z.object({
      session: z.object({
        access_token: z.string().min(1),
        expired_at: z.int(),
        user: softObject({ id: z.string(), name: z.string() }),
      }),
    }),
  }),
})
/* The only word of success that is known. */
const sentShape = z.object({ response: softObject({ status: z.unknown() }) })
const limitShape = z.strictObject({ limit: z.int().positive().max(200).optional() })

export function createPageChats(transport: Transport): PageChats {
  let account: Promise<string> | undefined
  let current: Promise<ChatSession> | undefined

  async function askAmojoId(): Promise<string> {
    const shape = z.object({ amojo_id: z.string().min(1) })
    const answer = await transport.send(ACCOUNT, { query: { with: 'amojo_id' } })
    return readBody(shape, ACCOUNT, answer).amojo_id
  }

  /* A failure is not remembered. */
  const amojoId = (): Promise<string> => {
    account ??= askAmojoId().catch((error: unknown) => {
      account = undefined
      throw error
    })
    return account
  }

  async function makeSession(): Promise<ChatSession> {
    const body = { request: { chats: { session: { amojo_id: await amojoId() } } } }
    /* It gives a token and changes nothing: it goes with writes off too. */
    const answer = await transport.send(SESSION, { body, isRead: true })
    const { access_token, expired_at, user } = readBody(sessionShape, SESSION, answer).response.chats.session
    return { token: access_token, expired_at, user: { id: user.id, name: user.name } }
  }

  function renewed(): Promise<ChatSession> {
    current = makeSession().catch((error: unknown) => {
      current = undefined
      throw error
    })
    return current
  }

  async function session({ renew = false } = {}): Promise<ChatSession> {
    if (renew || !current) return renewed()
    const known = await current
    return known.expired_at * 1000 - Date.now() < SPARE_MS ? renewed() : known
  }

  /* One page, with a token exchanged once when the host refuses it. */
  async function page(chatId: string, offset: number, limit: number, isSecond = false): Promise<unknown[]> {
    const { token } = await session({ renew: isSecond })
    const host = transport.with({ origin: hostOf(transport.origin, 'amojo'), sign: () => ({ 'x-auth-token': token }) })
    try {
      const path = { amojo_id: await amojoId(), chat_id: chatId }
      const answer = await host.send(HISTORY, { path, query: { offset, limit } })
      return answer.body === null ? [] : readBody(z.array(z.unknown()), HISTORY, answer)
    } catch (error) {
      if (!isAmoError(error, 'unauthorized')) throw error
      if (!isSecond) return page(chatId, offset, limit, true)
      /* The token of the chats is refused, not the key of the account. */
      const faults = [{ path: 'token', code: 'refused' }]
      throw new AmoError('forbidden', { operation: HISTORY, status: 401, faults })
    }
  }

  return {
    session,
    async *messages(chatId, options = {}) {
      const { limit = 50 } = checked(HISTORY, limitShape, options)
      checked(HISTORY, z.uuid(), chatId)
      let before = new Set<string>()
      for (let offset = 0; ;) {
        // oxlint-disable-next-line no-await-in-loop -- the next page is asked for when the caller has taken this one
        const elements = await page(chatId, offset, limit)
        if (elements.length === 0) return
        const read = elements.map((element) => ({ element, item: messageShape.safeParse(element).data }))
        const rejected = read.filter(({ item }) => item === undefined).map(({ element }) => element)
        const items = read.flatMap(({ item }) => (item === undefined ? [] : [item]))
        /* A page that is not full is the last one here (told by a program that has read tens of thousands of chats so). */
        const hasNext = elements.length >= limit
        if (items.length === 0 && (hasNext || elements.length >= ALL_BAD)) {
          throw new AmoError('unavailable', { operation: HISTORY, faults: [{ path: '', code: 'unreadable' }] })
        }
        /* A message that has come since pushes one of the page before into this one. A page with nothing new is a host
           that passes over `offset`: it would be read for ever. */
        const fresh = items.filter((message) => !before.has(message.id))
        if (items.length > 0 && fresh.length === 0) {
          if (!hasNext) return
          throw new AmoError('unavailable', { operation: HISTORY, faults: [{ path: '', code: 'same_page' }] })
        }
        before = new Set(items.map((message) => message.id))
        yield { items: fresh, rejected, count: elements.length, hasNext }
        if (!hasNext) return
        offset += elements.length
      }
    },
    async sendToLeads(leadIds, message) {
      for (const lead of leadIds) checkId(SEND, lead, 'leadIds')
      checked(SEND, z.string().min(1), message)
      if (leadIds.length === 0) return
      const body = { message, entity: { type: 2, parties: { id: [...new Set(leadIds)] } } }
      const answer = await transport.send(SEND, { body })
      if (readBody(sentShape, SEND, answer).response.status !== true) {
        throw new AmoError('invalid', {
          operation: SEND,
          status: answer.status,
          faults: [{ path: '', code: 'not_sent' }],
        })
      }
    },
  }
}
