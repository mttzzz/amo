import { createHmac, timingSafeEqual } from 'node:crypto'

import { z } from '#zod'

import { faultsOf } from '../answers.ts'
import { AmoError } from '../errors.ts'
import { extra, softObject } from '../shapes/soft.ts'
import { parse } from '../wire.ts'

/* WHAT AMO SENDS TO A CHANNEL (hooks of the second version): a message of a person or a bot of the account, «is typing», a
   reaction, an answer to a comment. It is sent once, and is to be answered with 200 within a few seconds: check the
   signature, put it in a queue, answer. Written from the reference, not seen by ourselves. */

const participant = softObject({
  id: z.string(),
  /** The id on your side; absent for people of the account. */
  client_id: z.string().optional(),
  name: z.string().optional(),
  phone: z.string().optional(),
  email: z.string().optional(),
})
const conversation = softObject({
  id: z.string(),
  /** Your id of the chat; absent when amo has begun it («write first»). */
  client_id: z.string().optional(),
})

const messageHook = softObject({
  account_id: z.string(),
  time: z.int(),
  message: softObject({
    conversation,
    source: softObject({ external_id: z.union([z.string(), z.number(), z.boolean()]).optional() }).nullish(),
    sender: participant,
    receiver: participant,
    timestamp: z.int(),
    msec_timestamp: extra(z.int()),
    message: softObject({
      id: z.string(),
      type: z.string(),
      text: z.string().optional(),
      media: z.string().optional(),
      thumbnail: extra(z.string()),
      file_name: z.string().optional(),
      file_size: extra(z.int()),
      /** Several attachments of one message come as several hooks with one group. */
      media_group_id: z.string().optional(),
      tag: extra(z.string()),
      /** The buttons of the message: `mode`, then `buttons`, or `list_message` of WhatsApp. */
      markup: extra(
        softObject({
          mode: z.unknown().optional(),
          buttons: z.unknown().optional(),
          list_message: z.unknown().optional(),
        }).nullable(),
      ),
      template: extra(
        softObject({
          id: z.int().optional(),
          external_id: z.unknown().optional(),
          content: z.unknown().optional(),
          params: z.unknown().optional(),
        }).nullable(),
      ),
      /** The message this one answers. */
      reply_to: extra(softObject({ message: z.unknown().optional() }).nullable()),
      forwards: extra(z.unknown()),
      post: softObject({ id: z.string() }).nullish(),
    }),
  }),
})

const typingHook = softObject({
  account_id: z.string(),
  time: z.int(),
  action: softObject({
    typing: softObject({
      user: participant,
      conversation,
      /** Until when the person counts as typing. */
      expired_at: z.int(),
      post_id: z.string().optional(),
    }),
  }),
})

const reactionHook = softObject({
  account_id: z.string(),
  time: z.int(),
  action: softObject({
    reaction: softObject({
      user: participant,
      conversation,
      /** `react` or `unreact`; no `emoji` with the latter. */
      type: z.string(),
      emoji: z.string().optional(),
      msgid: z.string().optional(),
      message: softObject({ id: z.string(), client_id: z.string().optional() }).optional(),
    }),
  }),
})

/* `kind` is ours: what to tell the hooks apart by. */
const messageKind = messageHook.transform((body) => ({ ...body, kind: 'message' as const }))
const typingKind = typingHook.transform((body) => ({ ...body, kind: 'typing' as const }))
const reactionKind = reactionHook.transform((body) => ({ ...body, kind: 'reaction' as const }))
export type MessageHook = z.infer<typeof messageKind>
export type TypingHook = z.infer<typeof typingKind>
export type ReactionHook = z.infer<typeof reactionKind>
export type ChatHook = MessageHook | TypingHook | ReactionHook

/* Chosen by what the body holds, so that a fault names its field and not only «none of the three». */
function shapeOf(body: unknown): z.ZodType<ChatHook> | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  if ('message' in body) return messageKind
  if (!('action' in body) || typeof body.action !== 'object' || body.action === null) return undefined
  if ('typing' in body.action) return typingKind
  return 'reaction' in body.action ? reactionKind : undefined
}

const unreadable = (faults: { path: string; code: string }[]) => new AmoError('invalid', { faults })

/* What PHP's `trim` takes off: amo's Russian example signs the body without it, Kommo's signs it as it is. */
const BLANK: ReadonlySet<number> = new Set([0x00, 0x09, 0x0a, 0x0b, 0x0d, 0x20])

function trimmed(bytes: Uint8Array): Uint8Array {
  let from = 0
  let to = bytes.length
  while (from < to && BLANK.has(bytes[from]!)) from += 1
  while (to > from && BLANK.has(bytes[to - 1]!)) to -= 1
  return bytes.subarray(from, to)
}

/** The bytes the signature is of: the raw ones, or those without the blanks at the ends. `null`: it is of neither. */
function signedBytes(
  body: string | Uint8Array,
  signature: string | null | undefined,
  secret: string,
): Uint8Array | null {
  /* A secret nobody has set would let anybody sign. */
  if (!secret) throw unreadable([{ path: 'secret', code: 'too_small' }])
  if (!signature) return null
  const given = Buffer.from(signature, 'hex')
  const isOf = (bytes: Uint8Array) => {
    const expected = createHmac('sha1', secret).update(bytes).digest()
    return given.length === expected.length && timingSafeEqual(expected, given)
  }
  const raw = typeof body === 'string' ? Buffer.from(body) : body
  if (isOf(raw)) return raw
  const bare = trimmed(raw)
  return bare.length < raw.length && isOf(bare) ? bare : null
}

/** Is `signature` (the header `X-Signature`) that of these very bytes? A body parsed and written again will not do. */
export function isHookSigned(body: string | Uint8Array, signature: string | null | undefined, secret: string): boolean {
  return signedBytes(body, signature, secret) !== null
}

/** The hook from the raw body of the request, or `null` when the signature is not the channel's. */
export function readHook(
  body: string | Uint8Array,
  signature: string | null | undefined,
  secret: string,
): ChatHook | null {
  const signed = signedBytes(body, signature, secret)
  if (!signed) return null
  let parsed: unknown
  try {
    parsed = parse(new TextDecoder().decode(signed))
  } catch {
    throw unreadable([{ path: '', code: 'not_json' }])
  }
  const shape = shapeOf(parsed)
  if (!shape) throw unreadable([{ path: '', code: 'unknown_hook' }])
  const hook = shape.safeParse(parsed)
  if (!hook.success) throw unreadable(faultsOf(hook.error))
  return hook.data
}
