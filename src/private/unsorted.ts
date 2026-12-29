import { z } from '#zod'

import { readBody } from '../answers.ts'
import type { Directory } from '../directory.ts'
import { AmoError } from '../errors.ts'
import { checked, checkId } from '../requests.ts'
import type { Scalar, Transport } from '../transport.ts'
import { readPeople } from './account.ts'
import { inTurn } from './cards.ts'
import { mapOf } from './shapes.ts'

/* INCOMING REQUESTS IN BATCHES, addressed by their deals (`_embedded.leads` of `unsorted.pages`), not by their uids. */

const ACCEPT = 'POST /ajax/unsorted/accept'
const DECLINE = 'POST /ajax/unsorted/decline'
const AT_ONCE = 100

export interface AcceptTo {
  /** The stage they go to, the first ordinary one of their pipeline by default. A stage of another pipeline takes them
   *  there, 143 accepts them as lost. */
  status_id?: number
  /** Who becomes responsible, whose key it is by default. */
  user_id?: number
}

export interface IncomingBatch {
  /** Resolves with the deals that were requests and are accepted now; the others are passed over. */
  accept: (leadIds: readonly number[], to?: AcceptTo) => Promise<number[]>
  /** Their deals go to the bin. Resolves with the deals of the requests declined. */
  decline: (leadIds: readonly number[]) => Promise<number[]>
}

const id = z.int().positive()
const toShape = z.strictObject({ status_id: id.optional(), user_id: id.optional() })
const doneShape = z.object({
  status: z.literal('success'),
  data: mapOf(z.object({ leads: z.array(id) })),
})
const acceptedShape = z.object({ response: z.object({ unsorted: z.object({ accept: doneShape }) }) })
const declinedShape = z.object({ response: z.object({ unsorted: z.object({ decline: doneShape }) }) })

const unknown = (path: string): AmoError =>
  new AmoError('not_found', { operation: ACCEPT, faults: [{ path, code: 'not_found' }] })

export function createIncomingBatch(transport: Transport, directory: Directory): IncomingBatch {
  /* amo passes over a stage or a person it does not know and accepts the requests all the same. */
  async function known({ status_id, user_id }: AcceptTo): Promise<void> {
    if (status_id !== undefined) {
      const has = async () =>
        (await directory.pipelines()).some((one) => one._embedded.statuses.some((stage) => stage.id === status_id))
      if (!(await has())) {
        /* A stage made a moment ago is not in what is remembered. */
        await directory.forget('pipelines')
        if (!(await has())) throw unknown('status_id')
      }
    }
    if (user_id !== undefined && !(await readPeople(transport)).some((person) => person.id === user_id))
      throw unknown('user_id')
  }

  async function send(kind: 'accept' | 'decline', leadIds: readonly number[], more: Record<string, Scalar>) {
    const operation = kind === 'accept' ? ACCEPT : DECLINE
    for (const lead of leadIds) checkId(operation, lead, 'leadIds')
    return inTurn(operation, leadIds, AT_ONCE, async (chunk) => {
      const form = { ...more, [`request[unsorted][${kind}][]`]: chunk }
      const answer = await transport.send(operation, { form })
      const data =
        kind === 'accept'
          ? readBody(acceptedShape, operation, answer).response.unsorted.accept.data
          : readBody(declinedShape, operation, answer).response.unsorted.decline.data
      return Object.values(data).flatMap((request) => request.leads)
    })
  }

  return {
    async accept(leadIds, to = {}) {
      const checkedTo = checked(ACCEPT, toShape, to)
      if (leadIds.length === 0) return []
      await known(checkedTo)
      const { status_id, user_id } = checkedTo
      return send('accept', leadIds, {
        ...(status_id !== undefined && { 'request[unsorted][status_id]': status_id }),
        ...(user_id !== undefined && { 'request[unsorted][user_id]': user_id }),
      })
    },
    decline: (leadIds) => send('decline', leadIds, {}),
  }
}
