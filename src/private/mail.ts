import { z } from '#zod'

import { readBody } from '../answers.ts'
import { AmoError, isAmoError } from '../errors.ts'
import { checkId } from '../requests.ts'
import { extra, softObject } from '../shapes/soft.ts'
import type { Transport } from '../transport.ts'
import { hostOf } from './hosts.ts'

/* MAIL AS THE PAGE READS IT. A note of a letter holds its subject and first line; the body lies with amo's mail host,
   which takes the key. */

const THREAD = 'GET /api/v2/{account_id}/threads/{thread_id}/messages'
const ACCOUNT = 'GET /api/v4/account'
const PAGE = 100
/* A thread of more than this many pages is a host that does not count them. */
const PAGES = 500

const address = softObject({ email: z.string().nullish(), name: z.string().nullish() })
const mailShape = softObject({
  id: z.int(),
  subject: z.string().nullish(),
  date: z.int().nullish(),
  /** `true`: sent from the account. */
  sent: z.boolean(),
  unread: extra(z.boolean().nullable()),
  /** HTML. */
  content: z.string().nullish(),
  preview: extra(z.string().nullable()),
  attachments: extra(z.array(softObject({ name: z.string().nullish() })).nullable()),
  from: z.array(address).nullish(),
  to: z.array(address).nullish(),
  cc: z.array(address).nullish(),
})
export type MailMessage = z.infer<typeof mailShape>

const threadShape = z.object({ items: z.array(mailShape), total: z.coerce.number().int().nonnegative() })

/** `closed`: the owner of the mailbox does not show it to others (403); `gone`: there is no such thread any more (404,
 *  410), though a note may still name it. */
export type MailThread = { state: 'ok'; messages: MailMessage[] } | { state: 'closed' } | { state: 'gone' }

export interface PageMail {
  /** Every letter of a thread (`params.thread_id` of a note of the type `amomail_message`), amo's order. */
  thread: (threadId: number) => Promise<MailThread>
}

const incomplete = (): AmoError =>
  new AmoError('unavailable', { operation: THREAD, faults: [{ path: 'items', code: 'incomplete' }] })

export function createPageMail(transport: Transport): PageMail {
  let account: Promise<number> | undefined

  async function askId(): Promise<number> {
    return readBody(z.object({ id: z.int() }), ACCOUNT, await transport.send(ACCOUNT)).id
  }

  return {
    async thread(threadId) {
      checkId(THREAD, threadId, 'thread_id')
      account ??= askId().catch((error: unknown) => {
        account = undefined
        throw error
      })
      const path = { account_id: await account, thread_id: threadId }
      const host = transport.with({ origin: hostOf(transport.origin, 'amomail') })
      const letters = new Map<number, MailMessage>()
      try {
        for (let page = 1; page <= PAGES; page += 1) {
          // oxlint-disable-next-line no-await-in-loop -- one page after the other
          const answer = await host.send(THREAD, { path, query: { limit: PAGE, page } })
          if (answer.body === null) {
            if (letters.size > 0) throw incomplete()
            break
          }
          const { items, total } = readBody(threadShape, THREAD, answer)
          const before = letters.size
          for (const letter of items) letters.set(letter.id, letter)
          if (letters.size >= total) break
          if (items.length === 0) throw incomplete()
          /* A page that brings nothing new: the host passes over `page`, and the rest cannot be had. */
          if (letters.size === before) {
            throw new AmoError('unavailable', { operation: THREAD, faults: [{ path: 'items', code: 'same_page' }] })
          }
        }
      } catch (error) {
        if (!isAmoError(error)) throw error
        /* 401 means the key, whatever the client makes of it. */
        if (error.status === 403 && error.faults.some(({ code }) => code === 'access_denied'))
          return { state: 'closed' }
        if (error.kind === 'not_found' || error.status === 410) return { state: 'gone' }
        throw error
      }
      return { state: 'ok', messages: [...letters.values()] }
    },
  }
}
