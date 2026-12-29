// What amo's page reads beside the API: the history of chats on amo's chat host with a token of the page, the letters on
// its mail host, the pictures of people.

import { randomUUID } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'

import { answer } from './private-reply.ts'
import { isObject, problem, type Ctx, type Reply } from './reply.ts'
import type { User, World } from './types.ts'

export const amojoOf = (user: User): string =>
  user.amojo_id ?? `00000000-0000-4000-8000-${String(user.id).padStart(12, '0')}`

const DAYS_3 = 259_200
const tokens = new WeakMap<World, Map<string, number>>()

export function chatSession(ctx: Ctx): Reply {
  const { world, now } = ctx
  const known = tokens.get(world) ?? new Map<string, number>()
  tokens.set(world, known)
  const access_token = randomUUID()
  known.set(access_token, now + DAYS_3)
  const user = world.users.get(world.account.current_user_id)!
  const session = {
    access_token,
    refresh_token: randomUUID(),
    expired_at: now + DAYS_3,
    created_at: now,
    type: 'bearer',
    user: { id: amojoOf(user), name: user.name },
  }
  return answer({ response: { chats: { session } } })
}

const chatRefusal = (status: number, description: string, error: object | null): Reply => ({
  status,
  type: 'application/json; charset=utf-8',
  json: { error, description, status },
})

/** amo's chat host takes no key but the token of a session: what it says to a request without a good one. */
export function refusedSession(world: World, headers: IncomingHttpHeaders, now: number): Reply | undefined {
  const given = headers['x-auth-token']
  const until = typeof given === 'string' ? tokens.get(world)?.get(given) : undefined
  return until !== undefined && until > now ? undefined : chatRefusal(401, '', null)
}

/** The messages of a chat, the newest first; a chat amo does not know is 204, like one without messages. */
export function chatHistory({ world, params, query }: Ctx): Reply {
  if (params[0] !== world.account.amojo_id) return chatRefusal(403, 'Access denied', {})
  const offset = Number(query.get('offset') ?? 0)
  const limit = Number(query.get('limit') ?? 50)
  const messages = world.talkMessages
    .filter((message) => message.chat_id === params[1])
    .toSorted((a, b) => b.created_at - a.created_at)
    .slice(offset, offset + limit)
  if (messages.length === 0) return { status: 204 }
  return answer(
    messages.map(({ id, created_at, text, talk_id, author, message }) => ({
      id,
      created_at,
      msec_created_at: created_at * 1000,
      author: author ?? { id: randomUUID(), origin: 'telegram', name: 'Client' },
      message: message ?? { type: 'text', text, media: '' },
      dialog: { id: talk_id },
    })),
  )
}

/** The page's «write to all»: here the message goes into the chats of nobody. */
export function chatSend(ctx: Ctx): Reply {
  const body = isObject(ctx.body) ? ctx.body : {}
  const ok = typeof body.message === 'string' && body.message !== '' && isObject(body.entity)
  return answer({ response: { status: ok } }, ok ? 200 : 400)
}

const missing = (): Reply => answer({ error_code: 'not_found', message: 'Thread not found', code: 6001 }, 404)

export function mailThread({ world, params, query }: Ctx): Reply {
  if (Number(params[0]) !== world.account.id) return answer({ message: 'Access Denied' }, 403)
  const thread = world.mail.get(Number(params[1]))
  if (!thread) return missing()
  if (thread.closed) return answer({ message: 'Access Denied' }, 403)
  const limit = Number(query.get('limit') ?? 10)
  const page = Number(query.get('page') ?? 1)
  const items = thread.messages.slice((page - 1) * limit, page * limit)
  return answer({ items, total: thread.messages.length })
}

/* One white pixel. */
const PICTURE = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWpcbQAAAABJRU5ErkJggg==',
  'base64',
)

/** The picture of a person who has one (`avatar` of the seed), whoever asks. */
export function avatar({ world, params }: Ctx): Reply {
  const path = `/v3/users/${params[0]}/avatar/`
  const has = [...world.users.values()].some((user) => user.avatar?.startsWith(path))
  return has ? { status: 200, type: 'image/png', bytes: PICTURE } : problem(404, 'User not found')
}
