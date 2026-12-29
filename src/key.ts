import { z } from '#zod'

/** What a key says of itself, unproven: good for a hint, never for a permission. `undefined`: it is no key of amo. */
export function claimsOf(key: string): unknown {
  try {
    const [, payload = ''] = key.split('.')
    return JSON.parse(atob(payload.replaceAll('-', '+').replaceAll('_', '/')))
  } catch {
    return undefined
  }
}

const claims = z.object({
  scopes: z.array(z.string()).optional().catch(undefined),
  exp: z.int().optional().catch(undefined),
  base_domain: z.enum(['amocrm.ru', 'amocrm.com', 'kommo.com']).optional().catch(undefined),
})

/** What the key may do; `undefined` when it does not say. */
export const keyScopes = (key: string): readonly string[] | undefined => claims.safeParse(claimsOf(key)).data?.scopes

/** Which amo has issued the key: another one does not know it. */
export const keyZone = (key: string): string | undefined => claims.safeParse(claimsOf(key)).data?.base_domain

/** When it ends, in seconds. */
export const keyEnd = (key: string): number | undefined => claims.safeParse(claimsOf(key)).data?.exp
