import { z } from '#zod'

import { AmoError } from '../errors.ts'
import { parseForm } from '../form.ts'
import { type HookEvent, READERS } from './events.ts'
import { anything, elementsOf, id, text, whole } from './values.ts'

/* WHAT AMO SENDS TO AN ADDRESS OF YOURS: the events of a subscription (`amo.webhooks`), the hook of a pipeline's stage, the
   action of a widget in a pipeline, the block of a widget in a bot. amo waits two seconds: put it in a queue and answer 200.
   Nothing of this is signed but the token of a bot, so the address itself has to hold a secret. */

/** The raw body, or what a framework has made of it: `{ 'leads[add][0][id]': '5' }`, or the tree itself. */
export type HookBody = string | URLSearchParams | Readonly<Record<string, unknown>>

const isTree = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const unreadable = (code: string, path = ''): AmoError => new AmoError('invalid', { faults: [{ path, code }] })

function treeOf(body: HookBody): Record<string, unknown> {
  const isFlat = typeof body === 'string' || body instanceof URLSearchParams
  const tree = parseForm(isFlat ? body : Object.entries(body))
  if (!isTree(tree)) throw unreadable('unknown_hook')
  return tree
}

export interface HookAccount {
  id: number | null
  /** The address at this moment; an account may change it. */
  subdomain: string | null
}

export interface WebhookEvents {
  account: HookAccount
  events: HookEvent[]
  /** What could not be read, by its place (`leads.add.0`). Log it: nothing else tells that amo has changed. */
  rejected: { path: string; raw: unknown }[]
}

const accountShape = z.object({ id: id.nullable().catch(null), subdomain: text }).catch({ id: null, subdomain: null })

/** The events of a subscription and of a pipeline's own hook. Throws `invalid` when the body is no webhook of amo
 *  (`unknown_hook`), has more than 20 000 pairs (`too_many`) or is nested deeper than 16 (`too_deep`): so do the other
 *  readers here. */
export function readWebhook(body: HookBody): WebhookEvents {
  const { account, ...entities } = treeOf(body)
  if (!Object.values(entities).some(isTree)) throw unreadable('unknown_hook')
  const events: HookEvent[] = []
  const rejected: WebhookEvents['rejected'] = []
  for (const [entity, actions] of Object.entries(entities)) {
    if (!isTree(actions)) {
      rejected.push({ path: entity, raw: actions })
      continue
    }
    for (const [action, list] of Object.entries(actions)) {
      /* A single value in the place of a list would give no event and no word of it. */
      if (!Array.isArray(list) && !isTree(list)) {
        rejected.push({ path: `${entity}.${action}`, raw: list })
        continue
      }
      for (const [place, raw] of elementsOf(list).entries()) {
        try {
          if (!Object.hasOwn(READERS, entity)) throw unreadable('unknown_hook', entity)
          events.push(READERS[entity]!(action, raw))
        } catch {
          rejected.push({ path: `${entity}.${action}.${place}`, raw })
        }
      }
    }
  }
  return { account: accountShape.parse(account), events, rejected }
}

const ENTITIES: Readonly<Record<number, 'leads' | 'customers'>> = { 2: 'leads', 12: 'customers' }
const actionShape = z.object({
  account_id: id,
  subdomain: text,
  event: z.object({
    /** 1 a new deal, 14 moved, 15 moved within a wide trigger, 16 mail, 17 a call, 18 a visit, 19 a chat; 20 to 22 buyers. */
    type: whole,
    type_code: text,
    time: whole,
    data: z
      .object({
        id,
        element_type: anything,
        status_id: whole,
        pipeline_id: whole,
        /** `went_to_trigger`, `went_in_trigger`, `went_from_trigger`: of a deal. */
        direction_of_movement: text,
      })
      /* A hook that names no kind is of a deal; one that names what cannot be read is of none we know. */
      .transform(({ element_type = 2, ...rest }) => ({ ...rest, entity_type: ENTITIES[Number(element_type)] ?? null })),
  }),
  /* PHP leaves an empty array out of a form: of an action nobody has set anything in, any part of this may be missing. */
  action: z
    .object({ settings: z.object({ widget: z.object({ settings: z.record(z.string(), z.unknown()) }) }) })
    .catch({ settings: { widget: { settings: {} } } }),
})
export interface StageAction extends Omit<z.output<typeof actionShape>, 'action'> {
  /** What a person has set in the action, by the keys of the manifest. */
  settings: Record<string, unknown>
}

/** The action of a widget in a pipeline (`dp.webhook_url` of the manifest). */
export function readStageAction(body: HookBody): StageAction {
  const { data } = actionShape.safeParse(treeOf(body))
  if (!data) throw unreadable('unknown_hook')
  const { action, ...rest } = data
  return { ...rest, settings: { ...action.settings.widget.settings } }
}

const blockShape = z.object({
  token: z.string().min(1),
  /** What the bot's designer has put there, as it came: an object, a list, a text, or nothing. */
  data: anything,
  return_url: z.string().min(1),
})
/** `token` proves that it is amo (`oauth.readBotToken`), `return_url` goes to `amo.bots.continue`: the bot stands until then. */
export type BotBlock = z.output<typeof blockShape>

/** The block `widget_request` of a bot. Believe nothing of it before its `token` has been read. */
export function readBotBlock(body: HookBody): BotBlock {
  const { data } = blockShape.safeParse(treeOf(body))
  if (!data) throw unreadable('unknown_hook')
  return data
}

export type {
  HookCard,
  HookCardType,
  HookElement,
  HookEvent,
  HookIncoming,
  HookMessage,
  HookNote,
  HookTalk,
  HookTask,
  HookTemplate,
} from './events.ts'
