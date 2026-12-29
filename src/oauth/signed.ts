import { z } from '#zod'

/* WHAT AMO SIGNS WITH THE SECRET OF THE INTEGRATION. Nothing here is believed before its signature is proven. */

const encoder = new TextEncoder()

/** Compared by the runtime's own check, which takes the same time for every wrong signature. */
export async function isSigned(
  hash: 'SHA-256' | 'SHA-512',
  secret: string,
  text: string,
  signature: string,
  encoding: 'hex' | 'base64url',
): Promise<boolean> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash }, false, ['verify'])
  return crypto.subtle.verify('HMAC', key, Buffer.from(signature, encoding), encoder.encode(text))
}

const HASHES = { HS256: 'SHA-256', HS512: 'SHA-512' } as const
/* The clocks of two computers. */
const LEEWAY_S = 60

const lifetime = { exp: z.number(), nbf: z.number().optional(), client_uuid: z.string() }

interface Integration {
  clientId: string
  clientSecret: string
}

/** The claims of a token, or `null`: forged, expired, for another integration, or no token at all. The algorithm is ours to
 *  say, never the token's. */
async function claimsOf<T extends { exp: number; nbf?: number | undefined; client_uuid: string }>(
  token: string,
  alg: keyof typeof HASHES,
  { clientId, clientSecret }: Integration,
  shape: z.ZodType<T>,
): Promise<T | null> {
  const [header = '', payload = '', signature = '', ...rest] = token.split('.')
  if (rest.length > 0) return null
  if (!(await isSigned(HASHES[alg], clientSecret, `${header}.${payload}`, signature, 'base64url'))) return null
  const { data } = shape.safeParse(JSON.parse(Buffer.from(payload, 'base64url').toString()))
  const now = Date.now() / 1000
  const isTimely = data !== undefined && data.exp > now - LEEWAY_S && (data.nbf ?? 0) < now + LEEWAY_S
  return isTimely && data.client_uuid === clientId ? data : null
}

const id = z.coerce.number().int().positive()

const pageShape = z.object({
  ...lifetime,
  /** `https://example.amocrm.ru` */
  iss: z.string(),
  /** The origin of the integration's redirect address. */
  aud: z.union([z.string(), z.array(z.string())]),
  account_id: id,
  subdomain: z.string().optional(),
  user_id: id,
  is_admin: z.boolean().optional(),
})
/** `exp` is half an hour after the issue. Which account it is stands here and nowhere else in the request. */
export type PageToken = z.infer<typeof pageShape>

const botShape = z.object({
  ...lifetime,
  account_id: id,
  entity_id: id,
  /** 1 a contact, 2 a deal, 3 a company, 12 a customer. */
  entity_type: id,
})
export type BotToken = z.infer<typeof botShape>

export async function readPageToken(
  token: string,
  { audience, ...integration }: Integration & { audience: string },
): Promise<PageToken | null> {
  const claims = await claimsOf(token, 'HS256', integration, pageShape)
  return claims && [claims.aud].flat().includes(audience) ? claims : null
}

export const readBotToken = (token: string, integration: Integration): Promise<BotToken | null> =>
  claimsOf(token, 'HS512', integration, botShape)
