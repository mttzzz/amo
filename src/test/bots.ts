// Salesbot: the list, running, stopping, the waiting step of a widget.

import { ids, list, strings } from './list.ts'
import {
  ACCEPTED,
  fail,
  isInt,
  isObject,
  NO_CONTENT,
  problem,
  refused,
  type Ctx,
  type FieldError,
  type Reply,
} from './reply.ts'
import type { Bot, BotRun } from './types.ts'
import { exists } from './world.ts'

const TYPES = new Set(['regular', 'greeting', 'marketing', 'nps'])
const ENTITIES = new Set(['leads', 'contacts', 'customers'])
/* Only a run of these can be stopped. */
const DEALS = new Set(['leads'])

const view = (ctx: Ctx, bot: Bot) => ({
  id: bot.id,
  name: bot.name,
  type_functionality: bot.type_functionality,
  is_visual_editor: false,
  settings: { active: bot.active },
  ...(ctx.query.get('with') === 'favorite' && { is_favorite: bot.is_favorite }),
})

export function listBots(ctx: Ctx): Reply {
  const wrong = ctx.query.getAll('filter[type_functionality][]').findIndex((type) => !TYPES.has(type))
  if (wrong >= 0) {
    const errors: FieldError[] = []
    fail(errors, 'NotSupportedChoice', `filter.type_functionality.${wrong}`)
    return refused([{ request_id: '0', errors }])
  }
  return list(ctx, {
    key: 'items',
    items: [...ctx.world.bots.values()],
    view: (bot) => view(ctx, bot),
    id: (bot) => bot.id,
    filters: { id: ids((bot) => bot.id), type_functionality: strings((bot) => bot.type_functionality) },
    params: ['with'],
    totals: true,
  })
}

export function getBot(ctx: Ctx): Reply {
  const bot = ctx.world.bots.get(Number(ctx.params[0]))
  return bot ? { status: 200, json: view(ctx, bot) } : NO_CONTENT
}

const unexpected = (path: string) => ({ code: 'FieldNotExpected', path, detail: 'This field was not expected.' })

/** The faults of one element that names an entity, and a bot when `withBot`. */
function faultsOf(item: unknown, withBot: boolean, entities: ReadonlySet<string>): FieldError[] {
  const errors: FieldError[] = []
  const given = isObject(item) ? item : {}
  for (const key of withBot ? ['bot_id', 'entity_id', 'entity_type'] : ['entity_id', 'entity_type'])
    if (given[key] === undefined) fail(errors, 'FieldMissing', key)
  if (given.entity_type !== undefined && !entities.has(given.entity_type as string))
    fail(errors, 'NotSupportedChoice', 'entity_type')
  if (Array.isArray(item)) for (const [index] of item.entries()) errors.push(unexpected(String(index)))
  return errors
}

const isThere = (ctx: Ctx, { entity_type, entity_id }: Omit<BotRun, 'bot_id'>) =>
  entity_type !== 'customers' && exists(ctx.world, { type: entity_type, id: entity_id })

const hidden = (launches: BotRun[]) =>
  `Entity not found or no rights: ${launches.map((one) => one.entity_id).join(', ')}`

/* The refusals of the run have another face than the rest of amo's. */
const detailed = (status: number, title: string, detail: string): Reply => ({
  status,
  json: { title, type: 'https://developers.amocrm.ru/v4/errors/ProblemDetail', status, detail },
})
const noBots = (missing: number[]) => detailed(404, 'Not found', `Bots not found: ${missing.join(', ')}`)

/** A bot needs a chat to speak with a contact; with a deal it works without one. */
const hasChat = (ctx: Ctx, { entity_type, entity_id }: BotRun) =>
  entity_type !== 'contacts' || ctx.world.contactChats.some((chat) => chat.contact_id === entity_id)

/** Runs those that can be run. A switched off bot does nothing; a contact without a chat does not hold the others back. */
function run(ctx: Ctx, launches: BotRun[]): boolean {
  const able = launches.filter((one) => hasChat(ctx, one))
  ctx.world.botRuns.push(...able.filter((one) => ctx.world.bots.get(one.bot_id)!.active))
  return able.length === launches.length
}

/** A card or a bot that is not there refuses all; a contact without a chat fails the answer after the others have run. */
function start(ctx: Ctx, launches: BotRun[]): Reply {
  if (!launches.every((one) => isThere(ctx, one))) return detailed(403, 'Access denied', hidden(launches))
  const missing = launches.filter((one) => !ctx.world.bots.has(one.bot_id)).map((one) => one.bot_id)
  if (missing.length > 0) return noBots(missing)
  return run(ctx, launches) ? ACCEPTED : problem(500, 'Something went wrong')
}

export function runBot(ctx: Ctx): Reply {
  const errors = faultsOf(ctx.body, false, ENTITIES)
  if (errors.length > 0) return refused([{ request_id: '0', errors }])
  const { entity_id, entity_type } = ctx.body as BotRun
  return start(ctx, [{ bot_id: Number(ctx.params[0]), entity_id, entity_type }])
}

const tooMany = () => problem(400, 'Request data  should contain 100 elements or less')

export function runBots(ctx: Ctx): Reply {
  if (!Array.isArray(ctx.body) || ctx.body.length === 0) return problem(400, 'Request data can not be empty')
  if (ctx.body.length > 100) return tooMany()
  const faulty = ctx.body.flatMap((item, index) => {
    const errors = faultsOf(item, true, ENTITIES)
    return errors.length > 0 ? [{ request_id: String(index), errors }] : []
  })
  if (faulty.length > 0) return refused(faulty)
  return start(ctx, ctx.body as BotRun[])
}

/** `/api/v2/salesbot/run`: entities by numbers, a refusal in `message`. */
export function runBotsOld(ctx: Ctx): Reply {
  if (!Array.isArray(ctx.body) || ctx.body.length === 0) return problem(400, 'Empty body')
  const launches: BotRun[] = []
  for (const item of ctx.body) {
    const given = isObject(item) ? item : {}
    const { bot_id, entity_id, entity_type } = given
    if ((entity_type !== 1 && entity_type !== 2) || !isInt(bot_id) || !isInt(entity_id))
      return problem(400, 'Some parameters incorrect. All errors are saved in "errors" key.', {
        errors: { error: 'Invalid field: entity_type' },
      })
    launches.push({ bot_id, entity_id, entity_type: entity_type === 1 ? 'contacts' : 'leads' })
  }
  if (!launches.every((one) => isThere(ctx, one))) return { status: 403, json: { message: hidden(launches) } }
  const missing = launches.filter((one) => !ctx.world.bots.has(one.bot_id)).map((one) => one.bot_id)
  if (missing.length > 0) return noBots(missing)
  return { status: 202, json: { success: run(ctx, launches) } }
}

/** Of deals only. */
export function stopBot(ctx: Ctx): Reply {
  const errors = faultsOf(ctx.body, false, DEALS)
  if (errors.length > 0) return refused([{ request_id: '0', errors }])
  const botId = Number(ctx.params[0])
  if (!ctx.world.bots.has(botId)) return problem(400, 'Invalid bot ID')
  const { entity_id } = ctx.body as BotRun
  if (!exists(ctx.world, { type: 'leads', id: entity_id })) return problem(403, 'Недостаточно прав')
  ctx.world.botRuns = ctx.world.botRuns.filter((one) => one.bot_id !== botId || one.entity_id !== entity_id)
  return ACCEPTED
}

/** A waiting step is answered once. */
export function continueBot(ctx: Ctx): Reply {
  const continueId = Number(ctx.params.at(-1))
  if (!ctx.world.botWaits.delete(continueId)) return problem(404, `There is no continue record with id: ${continueId}`)
  ctx.world.botReplies.push({ continue_id: continueId, body: ctx.body })
  return ACCEPTED
}
