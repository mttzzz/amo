import { z } from '#zod'

import { readAll, readList } from './answers.ts'
import { AmoError, isAmoError } from './errors.ts'
import { inRange, type Page, pagesOf, rangeQuery, type TimeRange } from './pages.ts'
import { checked, checkId, getNamed, writeOne } from './requests.ts'
import { links as cardRefs, selfLinks } from './shapes/common.ts'
import { extra, softObject } from './shapes/soft.ts'
import type { Transport } from './transport.ts'

/* TALKS, and the chats of contacts. The messages of a talk are given only to the owner of its channel of chats. The talks
   themselves, their messages and the links of chats are written from the reference and from code running against amo: the
   account we try on has no channel, so there is no talk in it. */

const id = z.int().positive()
export const talkShape = softObject({
  talk_id: id,
  chat_id: z.string(),
  contact_id: z.int().nullish(),
  entity_id: z.int().nullish(),
  /** `lead` or `customer`. */
  entity_type: z.string().nullish(),
  /** `in_work`, `closed`, `nps_scheduled`, `nps_in_progress`, `with_error`. */
  status: z.string().optional(),
  is_in_work: z.boolean().optional(),
  is_read: z.boolean().optional(),
  /** The mark the client has given. */
  rate: z.int().nullish(),
  /** `null` in old talks. */
  origin: z.string().nullish(),
  source_id: z.int().nullish(),
  created_at: z.int(),
  updated_at: z.int(),
  account_id: extra(z.int()),
  _links: selfLinks,
  /** The cards the talk is of. */
  _embedded: extra(softObject({ contacts: cardRefs, leads: cardRefs, customers: cardRefs })),
})
export type Talk = z.infer<typeof talkShape>

const side = softObject({ id: z.string().optional(), type: z.string().nullish(), name: z.string().nullish() })
export const talkMessageShape = softObject({
  id: z.string(),
  talk_id: extra(z.int()),
  created_at: z.int(),
  chat_id: z.string().optional(),
  type: z.string().optional(),
  text: z.string().nullish(),
  author: side.optional(),
  recipient: side.optional(),
  delivery_status: z.string().nullish(),
  attachment: softObject({
    type: z.string().optional(),
    link: z.string().optional(),
    file_name: z.string().nullish(),
  }).nullish(),
})
export type TalkMessage = z.infer<typeof talkMessageShape>

export const contactChatShape = softObject({
  contact_id: id,
  chat_id: z.string(),
  /** Of the link, not of the chat: it changes when the chat is linked anew. */
  id: z.int().optional(),
  request_id: z.coerce.string().optional(),
})
export type ContactChat = z.infer<typeof contactChatShape>

const many = z.union([id, z.array(id)])
export type TalkFilter = {
  talk_id?: number | readonly number[]
  contact_id?: number | readonly number[]
  /** Only talks not closed. */
  only_in_work?: boolean
} & (
  | { entity_type: 'lead' | 'customer'; entity_id: number }
  /* One at a time: amo ignores a list of them and gives every talk. */
  | { entity_type?: never; entity_id?: never }
)

const reply = z
  .strictObject({
    text: z.string().min(1).optional(),
    attachment: z
      .strictObject({
        type: z.enum(['file', 'video', 'picture']),
        drive_uuid: z.uuid(),
        drive_version_uuid: z.uuid(),
      })
      .optional(),
  })
  .refine((input) => input.text !== undefined || input.attachment !== undefined, { path: ['text'] })
export type TalkReply = z.input<typeof reply>
const sentShape = softObject({ id: z.string() })

const link = z.strictObject({ contact_id: id, chat_id: z.string().min(1), request_id: z.string().optional() })
export type ContactChatLink = z.input<typeof link>

export interface Talks {
  pages: (filter?: TalkFilter, options?: { limit?: number }) => AsyncGenerator<Page<Talk>, void, void>
  get: (talkId: number) => Promise<Talk | null>
  /** `force_close`: without starting the bot that asks for a mark. A closed one is `invalid` (`talk_id`, `closed`). */
  close: (talkId: number, options?: { force_close?: boolean }) => Promise<void>
  /** `forbidden` («Invalid scope») for whoever does not own the channel of the talk. */
  messages: (talkId: number, options?: { created?: TimeRange }) => AsyncGenerator<Page<TalkMessage>, void, void>
  /** **Writes to a person.** Not tried by ourselves. */
  send: (talkId: number, message: TalkReply) => Promise<{ id: string }>
}

export interface ContactChats {
  /** `switched_off` (`channel`) for an integration without a channel of chats. */
  all: (
    filter: { contact_id: number | readonly number[] } | { chat_id: string | readonly string[] },
  ) => Promise<ContactChat[]>
  /** A chat belongs to one contact, a contact may have several. */
  link: (links: readonly ContactChatLink[]) => Promise<ContactChat[]>
}

const LIST = 'GET /api/v4/talks'
const GET = 'GET /api/v4/talks/{id}'
const CLOSE = 'POST /api/v4/talks/{id}/close'
const MESSAGES = 'GET /api/v4/talks/{talk_id}/messages'
const SEND = 'POST /api/v4/talks/{talk_id}/send_message'
const CHATS = 'GET /api/v4/contacts/chats'
const LINK = 'POST /api/v4/contacts/chats'
/* What projects have asked for at once without a refusal. */
const TALKS_AT_ONCE = 25
const MESSAGE_PAGE = 50

const listed = <T>(value: T | readonly T[] | undefined): readonly T[] | undefined =>
  value === undefined ? undefined : ([] as readonly T[]).concat(value)

export function createTalks(transport: Transport): Talks {
  async function* pages(filter: TalkFilter = {}, { limit }: { limit?: number } = {}) {
    const { entity_id, entity_type, only_in_work } = filter
    const named = listed(filter.talk_id === undefined ? undefined : checked(LIST, many, filter.talk_id))
    /* One named twice must not come twice from two portions. */
    const talkIds = named && [...new Set(named)]
    const contactIds = listed(filter.contact_id === undefined ? undefined : checked(LIST, many, filter.contact_id))
    if (entity_id !== undefined) checkId(LIST, entity_id, 'entity_id')
    /* Nobody asked for is nobody found. */
    if (talkIds?.length === 0 || contactIds?.length === 0) return
    const contacts = contactIds && new Set(contactIds)
    for (let from = 0; from < (talkIds?.length ?? 1); from += TALKS_AT_ONCE) {
      const some = talkIds?.slice(from, from + TALKS_AT_ONCE)
      const talks = some && new Set(some)
      yield* pagesOf(transport, {
        operation: LIST,
        key: 'talks',
        shape: talkShape,
        limit,
        parts: {
          query: {
            'filter[talk_id][]': some,
            [contactIds?.length === 1 ? 'filter[contact_id]' : 'filter[contact_id][]']: contactIds,
            'filter[entity_id]': entity_id,
            'filter[entity_type]': entity_type,
            'filter[only_in_work]': only_in_work ? 1 : undefined,
          },
        },
        fits: (talk) =>
          (talks?.has(talk.talk_id) ?? true) &&
          (contacts?.has(talk.contact_id ?? 0) ?? true) &&
          (entity_id === undefined || talk.entity_id === entity_id) &&
          (entity_type === undefined || talk.entity_type === entity_type) &&
          !(only_in_work && talk.is_in_work === false),
      })
    }
  }
  return {
    pages,
    async get(talkId) {
      checkId(GET, talkId)
      return getNamed(transport, GET, talkShape, { path: { id: talkId } })
    },
    async close(talkId, { force_close = false } = {}) {
      checkId(CLOSE, talkId)
      try {
        await transport.send(CLOSE, { path: { id: talkId }, body: { force_close } })
      } catch (error) {
        /* By the reference 422: closed already, or being closed. */
        if (!isAmoError(error, 'invalid') || error.status !== 422) throw error
        const faults = [{ path: 'talk_id', code: 'closed' }]
        throw new AmoError('invalid', { operation: CLOSE, status: error.status, faults })
      }
    },
    async *messages(talkId, { created } = {}) {
      checkId(MESSAGES, talkId, 'talk_id')
      yield* pagesOf(transport, {
        operation: MESSAGES,
        key: 'messages',
        shape: talkMessageShape,
        limit: MESSAGE_PAGE,
        parts: { path: { talk_id: talkId }, query: rangeQuery(MESSAGES, 'created_at', created) },
        fits: (message, slack) => inRange(message.created_at, created, slack),
      })
    },
    async send(talkId, message) {
      checkId(SEND, talkId, 'talk_id')
      const body = checked(SEND, reply, message)
      return writeOne(transport, SEND, sentShape, { path: { talk_id: talkId }, body })
    },
  }
}

export function createContactChats(transport: Transport): ContactChats {
  return {
    async all(filter) {
      const contactIds = 'contact_id' in filter ? listed(filter.contact_id) : undefined
      const chatIds = 'chat_id' in filter ? listed(filter.chat_id) : undefined
      for (const contactId of contactIds ?? []) checkId(CHATS, contactId, 'contact_id')
      const wanted = contactIds ?? chatIds ?? []
      if (wanted.length === 0) return []
      const answer = await transport.send(CHATS, {
        query: { 'contact_id[]': contactIds, 'chat_id[]': chatIds },
      })
      const found = readAll(contactChatShape, CHATS, answer, readList('chats', CHATS, answer).elements)
      const asked = new Set<number | string>(wanted)
      const ours = found.filter((chat) => asked.has(contactIds ? chat.contact_id : chat.chat_id))
      /* Strangers alone: amo has not filtered, and «none of yours» would be a guess. */
      if (found.length > 0 && ours.length === 0)
        throw new AmoError('unavailable', {
          operation: CHATS,
          status: answer.status,
          faults: [{ path: '_embedded.chats', code: 'filter_ignored' }],
        })
      return ours
    },
    async link(links) {
      const body = links.map((one) => checked(LINK, link, one))
      if (body.length === 0) return []
      const answer = await transport.send(LINK, { body })
      const made = readAll(contactChatShape, LINK, answer, readList('chats', LINK, answer).elements)
      if (made.length !== body.length)
        throw new AmoError('unknown_outcome', {
          operation: LINK,
          status: answer.status,
          faults: [{ path: 'chats', code: 'not_all' }],
        })
      return made
    },
  }
}
