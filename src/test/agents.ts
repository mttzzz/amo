// Agents of Amma, amoCRM's assistant, and what Kommo's AI agent reads. The agents answer as a live account did; the AI
// host refuses a key of amoCRM, so its addresses answer as the reference says and nothing more.

import { badBody, batch } from './cards.ts'
import { isObject, link, NO_CONTENT, problem, refused, requestId } from './reply.ts'
import type { Ctx, FieldError, ItemErrors, Reply } from './reply.ts'
import type { Agent } from './types.ts'

const AT_ONCE = 50
const noAgent = () => problem(404, 'Agent not found')

const view = (ctx: Ctx, { mcp: { url, transport, headers }, ...agent }: Agent) => ({
  ...agent,
  mcp: { url, transport, has_headers: Object.keys(headers).length > 0 },
  _links: link(ctx, `amma/agents/${agent.id}`),
})
/** A list tells neither what the agent is nor when it is asked. */
const brief = (ctx: Ctx, agent: Agent) => {
  const { system_prompt: _system, ai_instructions: _instructions, ...shown } = view(ctx, agent)
  return shown
}

export function listAgents(ctx: Ctx): Reply {
  const number = (name: string, otherwise: number) => Number(ctx.query.get(name) ?? otherwise)
  const limit = number('limit', AT_ONCE)
  if (!Number.isInteger(limit) || limit < 1 || limit > AT_ONCE)
    return problem(400, `Query parameter 'limit' must be 1..${AT_ONCE}`)
  const page = number('page', 1)
  if (!Number.isInteger(page) || page < 1) return problem(400, "Query parameter 'page' must be ≥ 1")
  const all = [...ctx.world.agents.values()]
  const shown = all.slice((page - 1) * limit, page * limit)
  if (shown.length === 0) return NO_CONTENT
  return {
    status: 200,
    list: 'agents',
    json: {
      _total_items: all.length,
      _page: page,
      _page_count: Math.ceil(all.length / limit),
      _links: link(ctx, 'amma/agents'),
      _embedded: { agents: shown.map((agent) => brief(ctx, agent)) },
    },
  }
}

export function getAgent(ctx: Ctx): Reply {
  const agent = ctx.world.agents.get(ctx.params[0]!)
  return agent ? { status: 200, json: view(ctx, agent) } : noAgent()
}

const REQUIRED = ['name', 'description', 'system_prompt', 'mcp'] as const

/** What amo keeps of the parts a write names. */
function partsOf(item: Record<string, unknown>): Partial<Agent> {
  const mcp = isObject(item.mcp) ? item.mcp : undefined
  return {
    ...(typeof item.name === 'string' && { name: item.name }),
    ...(typeof item.description === 'string' && { description: item.description }),
    ...(typeof item.system_prompt === 'string' && { system_prompt: item.system_prompt }),
    ...(typeof item.ai_instructions === 'string' && { ai_instructions: item.ai_instructions }),
    ...(typeof item.avatar === 'string' && { avatar: item.avatar }),
    ...(typeof item.model_size === 'string' && { model_size: item.model_size }),
    ...(typeof item.is_active === 'boolean' && { is_active: item.is_active }),
    ...(mcp && {
      mcp: {
        url: String(mcp.url),
        transport: typeof mcp.transport === 'string' ? mcp.transport : 'streamable-http',
        headers: isObject(mcp.headers) ? (mcp.headers as Record<string, string>) : {},
      },
    }),
  }
}

export function createAgents(ctx: Ctx): Reply {
  const { world, now } = ctx
  const items = batch(ctx)
  if (!items) return badBody(ctx)
  const faults: ItemErrors[] = []
  for (const [place, item] of items.entries()) {
    const errors: FieldError[] = []
    for (const key of REQUIRED.filter((one) => !item[one]))
      errors.push({ code: 'NotBlank', path: key, detail: 'This value should not be blank.' })
    if (errors.length > 0) faults.push({ request_id: requestId(item, place), errors })
  }
  if (faults.length > 0) return refused(faults)
  const made = items.map((item) => {
    const serial = String((world.lastId += 1)).padStart(12, '0')
    const agent: Agent = {
      id: `00000000-0000-4000-8000-${serial}`,
      name: '',
      description: '',
      system_prompt: '',
      ai_instructions: '',
      avatar: '',
      model_size: 'M',
      mcp: { url: '', transport: 'streamable-http', headers: {} },
      is_active: true,
      client_uuid: '00000000-0000-4000-8000-000000000002',
      created_by: world.account.current_user_id,
      created_at: now,
      updated_at: now,
      ...partsOf(item),
    }
    world.agents.set(agent.id, agent)
    return view(ctx, agent)
  })
  return { status: 201, list: 'agents', json: { _total_items: made.length, _embedded: { agents: made } } }
}

export function updateAgent(ctx: Ctx): Reply {
  const agent = ctx.world.agents.get(ctx.params[0]!)
  if (!agent) return noAgent()
  if (!isObject(ctx.body)) return badBody(ctx)
  Object.assign(agent, partsOf(ctx.body), { updated_at: ctx.now })
  return { status: 200, json: view(ctx, agent) }
}

export function removeAgent(ctx: Ctx): Reply {
  return ctx.world.agents.delete(ctx.params[0]!) ? NO_CONTENT : noAgent()
}

/* KOMMO'S AI. */

export function addSource(ctx: Ctx): Reply {
  if (!isObject(ctx.body)) return badBody(ctx)
  const { name, url, code } = ctx.body
  const id = (ctx.world.lastId += 1)
  const shown = typeof name === 'string' ? name : String(url)
  const json = {
    id,
    name: shown,
    updated_at: ctx.now,
    updated_by: ctx.world.account.current_user_id,
    code: code ?? null,
  }
  return { status: 200, json }
}

export const importProducts = (): Reply => ({ status: 201, json: { code: 201, status: 'success' } })
