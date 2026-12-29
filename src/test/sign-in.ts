// The exchange of keys: codes and refresh keys that behave as amo's, and what amo signs with the secret of an integration.

import { createHmac, randomUUID } from 'node:crypto'

import { isObject, type Ctx, type Reply } from './reply.ts'
import type { World } from './types.ts'

export interface SignInSettings {
  clientId?: string
  clientSecret?: string
  /** `https://example.com/oauth` by default. */
  redirectUri?: string
  scopes?: string[]
  zone?: 'amocrm.ru' | 'kommo.com'
}

export interface SignIn {
  readonly clientId: string
  readonly clientSecret: string
  readonly redirectUri: string
  /** Somebody installs the integration: the query amo comes with to the redirect address. A code of before dies. */
  install: (state?: string) => URLSearchParams
  /** The client switches the integration off: every key dies. The query of the hook of a removal. */
  remove: () => URLSearchParams
  /** What `$authorizedAjax` of amo's page puts into `X-Auth-Token`. */
  pageToken: (claims?: Record<string, unknown>) => string
  /** What a bot sends with the block of a widget. */
  botToken: (claims?: Record<string, unknown>) => string
}

interface Grant {
  /** The refresh keys of one step are worth the same: amo gives a new pair for a spent one, until a key of the next step has
   *  been exchanged, for half an hour. */
  step: number
  chain: Chain
  /** Of a refresh key: when it was exchanged first, in seconds. */
  spentAt?: number
}
interface Chain {
  /** The last step whose keys have been given out. */
  step: number
  isRemoved: boolean
}

const DAY_S = 86_400
/* Seen to work after 29 minutes and not after 44. */
const SPENT_LIVES_S = 1800
const base64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')

function signed(claims: Record<string, unknown>, secret: string, bits: 256 | 512): string {
  const text = `${base64({ typ: 'JWT', alg: `HS${bits}` })}.${base64(claims)}`
  return `${text}.${createHmac(`sha${bits}`, secret).update(text).digest('base64url')}`
}

const refusal = (status: number, title: string, detail: string, hint?: string): Reply => ({
  status,
  json: {
    ...(hint !== undefined && { hint }),
    title,
    type: 'https://developers.amocrm.ru/v3/errors/OAuthProblemJson',
    status,
    detail,
  },
})
const hinted = (status: number, hint: string) =>
  refusal(status, 'Некорректный запрос', 'В запросе отсутствует ряд параметров или параметры невалидны', hint)
const DENIED = refusal(401, 'Доступ запрещен', 'Владелец аккаунта или сервер авторизации отклонил запрос')
const NO_ACCOUNT = refusal(404, 'Аккаунт не найден', 'Данный аккаунт не найден в amoCRM')

const PAGE_TOKEN = /^\/ajax\/v2\/integrations\/(?<uuid>[^/]+)\/disposable_token$/u

/** The addresses answered here: no route of the server names them. */
export const isSignIn = (method: string, path: string): boolean =>
  (method === 'POST' && path === '/oauth2/access_token') ||
  (method === 'GET' && (path === '/oauth2/account/current/subdomain' || PAGE_TOKEN.test(path)))

export interface SignInServer extends SignIn {
  /** Is it a key this account has given out, and alive? `undefined`: it has given out none yet, any key is good. */
  knows: (key: string) => boolean | undefined
  /** The answer of the addresses that need no key; `undefined`: it is not one of them. */
  answer: (ctx: Ctx, method: string, headers: Readonly<Record<string, unknown>>) => Reply | undefined
  /** The token of the page asked past its cache, which amo gives to a browser only; `undefined`: another address. */
  disposable: (method: string, path: string, withKey: boolean) => Reply | undefined
}

export function createSignIn(settings: SignInSettings, world: World): SignInServer {
  const {
    clientId = randomUUID(),
    clientSecret = randomUUID(),
    redirectUri = 'https://example.com/oauth',
    scopes = ['crm', 'files', 'files_delete', 'notifications', 'push_notifications'],
    zone = 'amocrm.ru',
  } = settings
  const { account } = world
  const accessKeys = new Map<string, Grant>()
  const refreshKeys = new Map<string, Grant>()
  const chains: Chain[] = []
  const codes = new Set<unknown>()
  let code: { value: string; isSpent: boolean } | undefined
  let given = 0

  const seconds = () => Math.floor(Date.now() / 1000)

  function pairOf(grant: Grant): Reply {
    given += 1
    const now = seconds()
    const access_token = signed(
      {
        aud: clientId,
        jti: `${given}`,
        iat: now,
        nbf: now,
        exp: now + DAY_S,
        sub: String(account.current_user_id),
        grant_type: '',
        account_id: account.id,
        base_domain: zone,
        version: 2,
        scopes,
        api_domain: `api-a.${zone}`,
      },
      clientSecret,
      256,
    )
    const refresh_token = `def502${given}${randomUUID()}`
    accessKeys.set(access_token, grant)
    refreshKeys.set(refresh_token, grant)
    return {
      status: 200,
      json: { token_type: 'Bearer', expires_in: DAY_S, server_time: now, access_token, refresh_token },
    }
  }

  function byCode(body: Record<string, unknown>): Reply {
    if (body.client_secret !== clientSecret) return hinted(400, 'Check the `client_secret` parameter')
    if (body.code === undefined) return hinted(400, 'Check the `code` parameter')
    if (body.redirect_uri !== undefined && body.redirect_uri !== redirectUri)
      return hinted(400, 'Redirect URI is not associated with client')
    if (!codes.has(body.code)) return hinted(400, 'Cannot decrypt the authorization code')
    if (code?.value !== body.code || code?.isSpent) return hinted(400, 'Authorization code has been revoked')
    code.isSpent = true
    const chain: Chain = { step: 1, isRemoved: false }
    chains.push(chain)
    return pairOf({ step: 1, chain })
  }

  function byRefreshKey(body: Record<string, unknown>): Reply {
    // The secret is not looked at here: seen on the real amo, nothing to build on.
    if (body.redirect_uri !== undefined && body.redirect_uri !== redirectUri)
      return refusal(401, 'Некорректный клиент', 'Авторизация клиента не прошла')
    if (body.refresh_token === undefined) return hinted(400, 'Check the `refresh_token` parameter')
    const grant = typeof body.refresh_token === 'string' ? refreshKeys.get(body.refresh_token) : undefined
    if (!grant) return hinted(401, 'Cannot decrypt the refresh token')
    const { step, chain } = grant
    if (chain.isRemoved) return hinted(401, 'Token has been revoked')
    if (step < chain.step - 1) return hinted(401, 'Invalid exchange access token')
    const now = seconds()
    grant.spentAt ??= now
    if (now - grant.spentAt > SPENT_LIVES_S) return hinted(401, 'Token has been expired')
    chain.step = step + 1
    return pairOf({ step: step + 1, chain })
  }

  const invalid = (path: string, detail: string): Reply => ({
    status: 400,
    json: {
      'validation-errors': [{ request_id: '0', errors: [{ code: 'NotSupportedChoice', path, detail }] }],
      title: 'Bad Request',
      status: 400,
      detail: 'Request validation failed',
    },
  })

  function exchange({ body, origin, renamed }: Ctx): Reply {
    if (!isObject(body)) return hinted(400, 'Check the `client_id` parameter')
    const { hostname } = new URL(origin)
    const isOtherZone = !hostname.endsWith(zone)
    const isKnown = hostname === `${renamed ? 'renamed' : account.subdomain}.${zone}` || hostname === '127.0.0.1'
    if (body.client_id !== clientId) return hinted(400, 'Check the `client_id` parameter')
    if (body.grant_type === 'authorization_code') {
      if (isOtherZone && !isKnown) return hinted(400, 'Authorization code has been revoked')
      return isKnown ? byCode(body) : hinted(400, 'Invalid account')
    }
    if (body.grant_type !== 'refresh_token')
      return refusal(400, 'Некорректный тип доступа', 'Передано некорректное значение')
    /* Another amo calls a key it has never seen revoked, though it is alive at home. */
    if (isOtherZone && !isKnown) return hinted(401, 'Token has been revoked')
    if (hostname.startsWith('www.')) return DENIED
    return isKnown ? byRefreshKey(body) : NO_ACCOUNT
  }

  return {
    clientId,
    clientSecret,
    redirectUri,
    install(state) {
      code = { value: `def502${randomUUID()}`, isSpent: false }
      codes.add(code.value)
      return new URLSearchParams({
        code: code.value,
        referer: `${account.subdomain}.${zone}`,
        platform: '1',
        client_id: clientId,
        ...(state === undefined ? { from_widget: '1' } : { state }),
      })
    },
    remove() {
      for (const chain of chains) chain.isRemoved = true
      const signature = createHmac('sha256', clientSecret).update(`${clientId}|${account.id}`).digest('hex')
      return new URLSearchParams({ account_id: String(account.id), client_uuid: clientId, signature })
    },
    pageToken(claims) {
      const now = seconds()
      return signed(
        {
          iss: `https://${account.subdomain}.${zone}`,
          aud: new URL(redirectUri).origin,
          jti: randomUUID(),
          iat: now,
          nbf: now,
          exp: now + 1800,
          account_id: account.id,
          subdomain: account.subdomain,
          client_uuid: clientId,
          user_id: account.current_user_id,
          is_admin: true,
          ...claims,
        },
        clientSecret,
        256,
      )
    },
    botToken(claims) {
      const now = seconds()
      const lead = [...world.leads.keys()][0] ?? 1
      return signed(
        {
          iat: now,
          nbf: now,
          exp: now + 600,
          account_id: account.id,
          client_uuid: clientId,
          entity_id: lead,
          entity_type: 2,
          ...claims,
        },
        clientSecret,
        512,
      )
    },
    knows(key) {
      if (accessKeys.size === 0) return undefined
      const grant = accessKeys.get(key)
      /* The access key of a step dies as soon as its refresh key is exchanged. */
      return grant !== undefined && !grant.chain.isRemoved && grant.step === grant.chain.step
    },
    disposable(method, path, withKey) {
      const uuid = PAGE_TOKEN.exec(path)?.groups?.uuid
      if (method !== 'GET' || uuid === undefined) return undefined
      if (withKey) return invalid('headers', 'Only web client allowed.')
      if (uuid !== clientId) return invalid('client_uuid', 'Integration not installed in account.')
      return { status: 200, json: { token: this.pageToken() } }
    },
    answer(ctx, method, headers) {
      if (method === 'POST' && ctx.path === '/oauth2/access_token') return exchange(ctx)
      if (method !== 'GET' || ctx.path !== '/oauth2/account/current/subdomain') return undefined
      const grant = refreshKeys.get(String(headers['x-refresh-token']))
      if (!grant || grant.chain.isRemoved || grant.step < grant.chain.step)
        return refusal(401, 'Доступ запрещен', 'Владелец аккаунта или сервер авторизации отклонил запрос')
      const subdomain = ctx.renamed ? 'renamed' : account.subdomain
      return {
        status: 200,
        json: { id: account.id, subdomain, domain: `${subdomain}.${zone}`, top_level_domain: zone.split('.')[1] },
      }
    },
  }
}
