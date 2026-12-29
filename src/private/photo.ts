import { AmoError, isAmoError } from '../errors.ts'
import type { Transport } from '../transport.ts'

/* THE PICTURE OF A PERSON. It needs no key: whoever has the address sees it. */

const PHOTO = 'GET /v3/users/{uuid}/avatar/'
/* As `people()` gives it: with the moment of its change, or without. */
const ADDRESS = /^\/v3\/users\/[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\/avatar\/(?:\?\d+)?$/iu

/** The picture at `avatar` of `people()`, unread: `await response.bytes()`, or pipe its body. `null`: there is none. */
export async function readAvatar(transport: Transport, address: string): Promise<Response | null> {
  if (!ADDRESS.test(address)) {
    throw new AmoError('invalid', { operation: PHOTO, faults: [{ path: 'address', code: 'wrong_kind' }] })
  }
  try {
    const answer = await transport.send(PHOTO, { url: `${transport.origin}${address}`, isStream: true })
    const response = answer.body
    if (response instanceof Response && response.headers.get('content-type')?.startsWith('image/')) return response
    /* A page of amo instead of the picture says nothing of the picture. */
    if (response instanceof Response) await response.body?.cancel()
    throw new AmoError('unavailable', {
      operation: PHOTO,
      status: answer.status,
      faults: [{ path: '', code: 'not_a_picture' }],
    })
  } catch (error) {
    if (isAmoError(error, 'not_found') || (isAmoError(error) && error.status === 410)) return null
    throw error
  }
}
