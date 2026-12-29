import { z } from '#zod'

import { readBody } from '../answers.ts'
import type { Tokens, Transport } from '../transport.ts'

/* DRIVE FROM AMO'S OWN PAGE. Drive is another host: it takes neither the cookies of the employee nor a key, only a token the
   page is given for him, in `X-Auth-Token`. It names no right, so no right of an integration is needed for it, and it lives
   hours, while a page may stay open for days. */

const ISSUE = 'POST /ajax/v4/files/issue_token'
const issued = z.object({ token: z.string().min(1) })

/** The token of one page: asked when first needed, kept, and asked anew after Drive has refused it. */
export function pageToken(amo: Transport): Tokens {
  let held: Promise<string> | undefined

  function issue(): Promise<string> {
    const asked = amo.send(ISSUE, { isRead: true }).then((answer) => readBody(issued, ISSUE, answer).token)
    held = asked
    /* A failure is not kept: the next request asks again. */
    asked.catch(() => {
      if (held === asked) held = undefined
    })
    return asked
  }

  return {
    get: () => held ?? issue(),
    async renew(stale) {
      const kept = held
      /* Of several requests that have met one dead token only the first asks. */
      if (kept && (await kept) === stale && held === kept) held = undefined
      return held ?? issue()
    },
  }
}
