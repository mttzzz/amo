import { z } from '#zod'

import { AmoError } from './errors.ts'
import { everyOf, type ListRequest, type Page, pagesOf } from './pages.ts'
import { checked, checkId, getOne, writeOne } from './requests.ts'
import { selfLinks } from './shapes/common.ts'
import { extra, softObject } from './shapes/soft.ts'
import type { Transport } from './transport.ts'

/* SALESBOT. amo answers 202 to a run and tells nothing more: the bot's work is seen only on the card. */

const id = z.int().positive()

export const botShape = softObject({
  id,
  name: z.string(),
  _links: selfLinks,
  /** `regular`, `greeting`, `marketing`, `nps`. */
  type_functionality: z.string().nullish(),
  is_visual_editor: extra(z.boolean().nullable()),
  settings: softObject({ active: z.boolean() }),
  /** Only when asked by `favorite`. */
  is_favorite: z.boolean().optional(),
})
export type Bot = z.infer<typeof botShape>

export interface BotFilter {
  id?: readonly number[]
  type_functionality?: readonly ('regular' | 'greeting' | 'marketing' | 'nps')[]
  /** Adds `is_favorite` of the key's user. */
  favorite?: boolean
}

/* A deal needs no chat for its bot to work. */
const target = z.strictObject({ entity_id: id, entity_type: z.enum(['leads', 'contacts', 'customers']) })
const launch = z.strictObject({ bot_id: id, ...target.shape })
/* Of deals only. */
const stopped = z.strictObject({ entity_id: id, entity_type: z.literal('leads').default('leads') })
export type BotTarget = z.input<typeof target>
export type BotLaunch = z.input<typeof launch>
/* The older address names kinds by numbers. */
const OLD_KINDS = { contacts: 1, leads: 2 } as const
const oldLaunch = z.strictObject({ bot_id: id, entity_id: id, entity_type: z.enum(['leads', 'contacts']) })
export type OldBotLaunch = z.input<typeof oldLaunch>
const oldAnswer = softObject({ success: z.boolean() })

/* What amo takes of a shown text. */
const shown = z.string().min(1).max(80)
const buttons = z.array(z.string().min(1)).min(1).max(25).readonly()
const handler = z.discriminatedUnion('handler', [
  z.strictObject({
    handler: z.literal('show'),
    params: z.discriminatedUnion('type', [
      z.strictObject({ type: z.literal('text'), value: shown }),
      /* `buttons_url`: the buttons are links. */
      z.strictObject({ type: z.enum(['buttons', 'buttons_url']), value: shown, buttons }),
    ]),
  }),
  z.strictObject({
    handler: z.literal('goto'),
    params: z.strictObject({ type: z.enum(['question', 'answer', 'finish']), step: z.int().nonnegative() }),
  }),
])
const reply = z.strictObject({
  /** The bot reads it as `{{json.…}}`. */
  data: z.record(z.string(), z.unknown()).optional(),
  /** Done one after another before the bot goes on. */
  execute_handlers: z.array(handler).min(1).max(10).readonly().optional(),
})
export type BotReply = z.input<typeof reply>

/** The waiting step of a bot: the `return_url` amo sent to the widget, or its parts. */
export type BotContinuation = string | { bot: 'salesbot' | 'marketingbot'; bot_id: number; continue_id: number }

export interface Bots {
  pages: (filter?: BotFilter) => AsyncGenerator<Page<Bot>, void, void>
  get: (botId: number, options?: { favorite?: boolean }) => Promise<Bot | null>
  /**
   * Asks first whether the bot exists and is on: amo answers 202 to a run of a switched off bot and does nothing
   * (`switched_off`, `bot`). A card that is not there, or not ours, is `forbidden`. On a contact without a chat amo
   * answers 500: `unknown_outcome`.
   */
  run: (botId: number, on: BotTarget) => Promise<void>
  /**
   * At most 100. A card or a bot that is not there refuses the whole call. A contact without a chat fails it too
   * (`unknown_outcome`), **while the others are run all the same**: do not repeat the whole.
   */
  runMany: (launches: readonly BotLaunch[]) => Promise<void>
  /**
   * `/api/v2/salesbot/run`, in no reference, the way older code runs bots. `false`: not every one was run (a contact
   * without a chat), and amo does not say which: those on deals were. Do not repeat the whole.
   */
  runOld: (launches: readonly OldBotLaunch[]) => Promise<boolean>
  stop: (botId: number, on: { entity_id: number }) => Promise<void>
  /**
   * Lets the bot go on after the widget's block. Only the ids of a `return_url` are taken: the key goes to the account of
   * this client and nowhere else. `not_found`: nobody waits, or not any more.
   */
  continue: (waiting: BotContinuation, reply?: BotReply) => Promise<void>
}

const LIST = 'GET /api/v4/bots'
const GET = 'GET /api/v4/bots/{id}'
const RUN = 'POST /api/v4/bots/{id}/run'
const RUN_MANY = 'POST /api/v4/bots/run'
const RUN_OLD = 'POST /api/v2/salesbot/run'
const STOP = 'POST /api/v4/bots/{id}/stop'
const CONTINUE = 'POST /api/v4/{bot}/{bot_id}/continue/{continue_id}'
/* A whole address, with nothing but a query behind it: `URL.parse` is newer than the browsers of a widget. */
const RETURN_URL =
  /^https:\/\/[^/?#]+\/api\/v4\/(?<bot>salesbot|marketingbot)\/(?<bot_id>\d+)\/continue\/(?<continue_id>\d+)\/?(?:\?.*)?$/u
const MOST = 100

function listOf({ id: ids, type_functionality, favorite }: BotFilter): ListRequest<Bot> {
  const asked = ids && new Set(ids)
  const types = type_functionality && new Set<string>(type_functionality)
  return {
    operation: LIST,
    key: 'items',
    shape: botShape,
    parts: {
      query: {
        'filter[id][]': ids,
        'filter[type_functionality][]': type_functionality,
        with: favorite ? 'favorite' : undefined,
      },
    },
    fits: (bot) => (asked?.has(bot.id) ?? true) && (types?.has(bot.type_functionality ?? '') ?? true),
  }
}

/* 100 at most, and the same bot on the same card once: twice it would speak twice. */
function checkLaunches(
  operation: string,
  launches: readonly { bot_id: number; entity_id: number; entity_type: string }[],
): void {
  if (launches.length > MOST)
    throw new AmoError('invalid', { operation, faults: [{ path: '', code: 'too_many', max: MOST }] })
  const seen = new Set<string>()
  for (const [place, { bot_id, entity_id, entity_type }] of launches.entries()) {
    const one = `${bot_id} ${entity_type} ${entity_id}`
    if (seen.has(one))
      throw new AmoError('invalid', { operation, faults: [{ path: `${place}.bot_id`, code: 'twice' }] })
    seen.add(one)
  }
}

export function createBots(transport: Transport): Bots {
  /* Each of the bots exists and is on, or nothing is sent. */
  async function checkRunnable(operation: string, botIds: readonly number[]): Promise<void> {
    const found = await everyOf(transport, listOf({ id: [...new Set(botIds)] }))
    const bots = new Map(found.map((bot) => [bot.id, bot]))
    for (const [place, botId] of botIds.entries()) {
      const bot = bots.get(botId)
      if (!bot) throw new AmoError('not_found', { operation, faults: [{ path: `${place}.bot_id`, code: 'not_found' }] })
      if (bot.settings.active) continue
      const faults = [
        { path: 'bot', code: 'switched_off' },
        { path: `${place}.bot_id`, code: 'switched_off' },
      ]
      throw new AmoError('switched_off', { operation, faults })
    }
  }
  return {
    pages: (filter = {}) => pagesOf(transport, listOf(filter)),
    async get(botId, { favorite } = {}) {
      checkId(GET, botId)
      return getOne(transport, GET, botShape, { path: { id: botId }, query: listOf({ favorite }).parts.query })
    },
    async run(botId, on) {
      checkId(RUN, botId)
      const body = checked(RUN, target, on)
      await checkRunnable(RUN, [botId])
      await transport.send(RUN, { path: { id: botId }, body })
    },
    async runMany(launches) {
      const body = launches.map((one) => checked(RUN_MANY, launch, one))
      if (body.length === 0) return
      checkLaunches(RUN_MANY, body)
      const botIds = body.map((one) => one.bot_id)
      await checkRunnable(RUN_MANY, botIds)
      await transport.send(RUN_MANY, { body })
    },
    async runOld(launches) {
      const asked = launches.map((one) => checked(RUN_OLD, oldLaunch, one))
      if (asked.length === 0) return true
      checkLaunches(RUN_OLD, asked)
      const botIds = asked.map((one) => one.bot_id)
      await checkRunnable(RUN_OLD, botIds)
      const body = asked.map((one) => ({ ...one, entity_type: OLD_KINDS[one.entity_type] }))
      return (await writeOne(transport, RUN_OLD, oldAnswer, { body })).success
    },
    async stop(botId, on) {
      checkId(STOP, botId)
      await transport.send(STOP, { path: { id: botId }, body: checked(STOP, stopped, on) })
    },
    async continue(waiting, answer = {}) {
      const path = typeof waiting === 'string' ? RETURN_URL.exec(waiting)?.groups : waiting
      if (!path)
        throw new AmoError('invalid', { operation: CONTINUE, faults: [{ path: 'return_url', code: 'wrong_kind' }] })
      const { bot, bot_id, continue_id } = path
      checkId(CONTINUE, Number(bot_id), 'bot_id')
      checkId(CONTINUE, Number(continue_id), 'continue_id')
      const body = checked(CONTINUE, reply, answer)
      const at = { bot, bot_id: Number(bot_id), continue_id: Number(continue_id) }
      await transport.send(CONTINUE, { path: at, body, mayBeEmpty: true })
    },
  }
}
