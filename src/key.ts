import { z } from 'zod'

const claims = z.object({ scopes: z.array(z.string()) })

/** What the key may do, as it says itself; `undefined` when it does not. */
export function keyScopes(key: string): readonly string[] | undefined {
  try {
    const [, payload = ''] = key.split('.')
    return claims.safeParse(JSON.parse(Buffer.from(payload, 'base64url').toString())).data?.scopes
  } catch {
    return undefined
  }
}
