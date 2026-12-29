import type { Directory } from '../directory.ts'
import { AmoError, isAmoError } from '../errors.ts'
import type { Answer, Transport } from '../transport.ts'

/* WHETHER BUYERS ARE ON. While they are off amo answers their addresses with nothing or with «no such card», and takes some
   writes in silence. The account is remembered for minutes: it is asked anew before «off» is believed, and, once in a
   while, after one of their addresses has answered with nothing. */

const AGAIN_AFTER_MS = 10 * 60_000

/** When a client last asked for the account because of an empty answer: one for all its calls. */
export interface Asked {
  at: number
}

export interface BuyersSwitch {
  /** As the account is remembered. */
  mode: () => Promise<string | null>
  /** Asked of amo now: for a rare write that amo takes whatever the mode is. */
  modeNow: () => Promise<string | null>
  /** The transport of the addresses of buyers: `switched_off` instead of nothing, of «no such card» and of silence. */
  transport: Transport
}

const isOff = (mode: string | null): boolean => mode === 'disabled' || mode === 'unavailable'

export const switchedOff = (operation: string, path: string, status?: number): AmoError =>
  new AmoError('switched_off', { operation, status, faults: [{ path, code: 'switched_off' }] })

/* A 204, or a list with nothing in it; a card with no tags is not one. */
function isNothing({ body }: Answer): boolean {
  if (body === null) return true
  if (typeof body !== 'object' || 'id' in body || !('_embedded' in body)) return false
  const { _embedded } = body
  if (typeof _embedded !== 'object' || _embedded === null) return false
  return Object.values(_embedded).every((list) => Array.isArray(list) && list.length === 0)
}

export function createBuyersSwitch(transport: Transport, directory: Directory, asked: Asked): BuyersSwitch {
  const mode = async (): Promise<string | null> => (await directory.account()).customers_mode ?? null
  async function modeNow(): Promise<string | null> {
    await directory.forget('account')
    return mode()
  }

  async function requireOn(operation: string): Promise<void> {
    if (isOff(await mode()) && isOff(await modeNow())) throw switchedOff(operation, 'customers')
  }

  /* They may have been switched off since the account was read. */
  async function confirmOn(operation: string): Promise<void> {
    if (Date.now() - asked.at < AGAIN_AFTER_MS) return requireOn(operation)
    asked.at = Date.now()
    if (isOff(await modeNow())) throw switchedOff(operation, 'customers')
  }

  return {
    mode,
    modeNow,
    transport: {
      ...transport,
      async send(operation, parts) {
        await requireOn(operation)
        let answer: Answer
        try {
          answer = await transport.send(operation, parts)
        } catch (error) {
          if (isAmoError(error, 'not_found')) await confirmOn(operation)
          throw error
        }
        /* A write amo has answered is done: nothing asked after it may say otherwise. */
        if (answer.isRead && isNothing(answer)) await confirmOn(operation)
        return answer
      },
    },
  }
}
