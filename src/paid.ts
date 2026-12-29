import type { Directory } from './directory.ts'
import { AmoError, isAmoError } from './errors.ts'
import type { Transport } from './transport.ts'

/**
 * The transport of a function the plan may lack. amo says of it what it says of an unpaid account (402): an account that
 * opens has paid, so it is the function that is off, and `name` says which.
 */
export const paidTransport = (transport: Transport, directory: Directory, name: string): Transport => ({
  ...transport,
  async send(operation, parts) {
    try {
      return await transport.send(operation, parts)
    } catch (error) {
      if (!isAmoError(error, 'not_paid')) throw error
      await directory.forget('account')
      try {
        await directory.account()
      } catch {
        throw error
      }
      const faults = [{ path: name, code: 'switched_off' }]
      throw new AmoError('switched_off', { operation, status: error.status, faults })
    }
  },
})
