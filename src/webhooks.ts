import { z } from '#zod'

import { readAll, readList } from './answers.ts'
import { AmoError } from './errors.ts'
import { afterWrite, checked, removeOne, writeOne } from './requests.ts'
import { extra, softObject } from './shapes/soft.ts'
import type { Transport } from './transport.ts'

/* WEBHOOKS. One per address, told apart without regard to the case of letters; a slash at the end makes another. amo switches
   one off by itself when it has not been answering (`disabled`), and tells only the administrators: `ensure` from time to
   time. Reading what arrives is the business of another entry. */

export const WEBHOOK_EVENTS = [
  'responsible_lead',
  'responsible_contact',
  'responsible_company',
  'responsible_task',
  'responsible_customer',
  'restore_lead',
  'restore_contact',
  'restore_company',
  'add_lead',
  'add_unsorted',
  'add_contact',
  'add_company',
  'add_customer',
  'add_task',
  'add_talk',
  'add_message',
  'add_outgoing_message',
  'add_chat_template_review',
  'update_lead',
  'update_unsorted',
  'update_contact',
  'update_company',
  'update_customer',
  'update_talk',
  'update_task',
  'delete_lead',
  'delete_unsorted',
  'delete_contact',
  'delete_company',
  'delete_customer',
  'delete_task',
  'status_lead',
  'note_lead',
  'note_contact',
  'note_company',
  'note_customer',
] as const
/** Beside these, the elements of a list: `add_catalog_{id}`, `update_catalog_{id}`, `delete_catalog_{id}`. */
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number] | `${'add' | 'update' | 'delete'}_catalog_${number}`

const event = z.union([
  z.enum(WEBHOOK_EVENTS),
  z.templateLiteral([z.enum(['add', 'update', 'delete']), '_catalog_', z.int().positive()]),
])

/* The answer to a subscription tells the events as keys (`{ "add_lead": 1 }`), the list as a list. */
const told = z.union([z.array(z.string()), z.record(z.string(), z.unknown()).transform((keys) => Object.keys(keys))])

export const webhookShape = softObject({
  id: z.int().positive(),
  destination: z.string(),
  settings: told,
  disabled: z.boolean(),
  sort: z.int().optional(),
  created_by: extra(z.int()),
  created_at: extra(z.int()),
  updated_at: extra(z.int()),
  account_id: extra(z.int()),
})
export type Webhook = z.infer<typeof webhookShape>

const subscription = z.strictObject({
  /** amo takes `http` and `https` addresses it can reach from outside. */
  destination: z.url({ protocol: /^https?$/u }),
  settings: z.array(event).min(1).readonly(),
  sort: z.int().optional(),
})
export type Subscription = z.input<typeof subscription>

export interface Ensured {
  webhook: Webhook
  /** `revived`: amo had switched it off, it was made anew. `changed`: its events or order were other. */
  done: 'created' | 'revived' | 'changed' | 'kept'
}

export interface Webhooks {
  /** All of the account's (at most 100), for the key of an administrator. */
  all: (filter?: { destination?: string }) => Promise<Webhook[]>
  /** An address already subscribed gets these events instead of those it had; doing it twice is once. */
  subscribe: (input: Subscription) => Promise<Webhook>
  unsubscribe: (destination: string) => Promise<boolean>
  /** Brings the subscription of the address to what is asked and says what it had to do. */
  ensure: (input: Subscription) => Promise<Ensured>
}

const LIST = 'GET /api/v4/webhooks'
const ADD = 'POST /api/v4/webhooks'
const REMOVE = 'DELETE /api/v4/webhooks'

const sameAddress = (one: string, other: string): boolean => one.toLowerCase() === other.toLowerCase()

export function createWebhooks(transport: Transport): Webhooks {
  async function all({ destination }: { destination?: string } = {}): Promise<Webhook[]> {
    /* amo gives all of them at once. Its filter would put the address, often a secret, into the url of a request, which
       a journal keeps. */
    const answer = await transport.send(LIST)
    const found = readAll(webhookShape, LIST, answer, readList('webhooks', LIST, answer).elements)
    return destination === undefined ? found : found.filter((hook) => sameAddress(hook.destination, destination))
  }
  async function subscribe(input: Subscription): Promise<Webhook> {
    return writeOne(transport, ADD, webhookShape, { body: checked(ADD, subscription, input) })
  }
  const unsubscribe = async (destination: string): Promise<boolean> =>
    removeOne(transport, REMOVE, { body: { destination } })
  return {
    all,
    subscribe,
    unsubscribe,
    async ensure(input) {
      const wanted = checked(ADD, subscription, input)
      const [hook] = await all({ destination: wanted.destination })
      if (!hook) return { webhook: await subscribe(wanted), done: 'created' }
      /* A repeated subscription need not switch it on again, as projects have seen: taken away, then made anew. */
      if (hook.disabled) {
        await unsubscribe(wanted.destination)
        /* The hook is gone by now. */
        return afterWrite(ADD, async () => {
          const webhook = await subscribe({ ...wanted, sort: wanted.sort ?? hook.sort })
          if (!webhook.disabled) return { webhook, done: 'revived' as const }
          const faults = [{ path: 'disabled', code: 'still_disabled' }]
          throw new AmoError('unknown_outcome', { operation: ADD, faults })
        })
      }
      const events = new Set<string>(wanted.settings)
      /* amo tells addresses apart without regard to case, whoever answers at them may not. */
      const isSame =
        hook.destination === wanted.destination &&
        events.size === hook.settings.length &&
        hook.settings.every((one) => events.has(one)) &&
        (wanted.sort === undefined || wanted.sort === hook.sort)
      return isSame ? { webhook: hook, done: 'kept' } : { webhook: await subscribe(wanted), done: 'changed' }
    },
  }
}
