import { expect, test } from 'bun:test'

import type { AmoFetch } from '../src/index.ts'
import { createPrivate, type MergeReceipt } from '../src/private/index.ts'
import { startAmo, type StartOptions } from '../src/test/index.ts'
import { clientOf } from './support.ts'

/* A MERGE STOPPED AT EACH OF ITS REQUESTS, by a refusal of a server in front of amo or by an answer lost on the way back:
   what is told is true, and once amo has been asked to merge the receipt is in hand and undoes it. */

const FILE = '00000000-0000-4000-8000-00000000f001'

const SEED: StartOptions = {
  users: [{ id: 1, name: 'Admin', rights: { is_admin: true } }],
  fields: { contacts: [{ id: 602, name: 'Position', type: 'text' }] },
  contacts: [
    { id: 1, name: 'One' },
    { id: 2, name: 'Two', custom_fields_values: [{ field_id: 602, values: [{ value: 'boss' }] }] as never },
  ],
  catalogs: [{ id: 700, name: 'Goods', type: 'products' }],
  catalogElements: [{ id: 710, catalog_id: 700, name: 'Pen' }],
  elementLinks: [{ entity_type: 'contacts', entity_id: 2, element_id: 710, catalog_id: 700, quantity: 2 }],
  drive: { files: [{ uuid: FILE, name: 'a.pdf', cards: [{ entity: 'contacts', id: 2 }] }] },
}

type Way = 'refused' | 'lost'

/* The merge with its `nth` request stopped; `0`: none. */
async function stopped(nth: number, way: Way) {
  const server = await startAmo(SEED)
  let count = 0
  let jobId: number | undefined
  const bend: AmoFetch = async (url, init) => {
    count += 1
    if (count === nth && way === 'refused') return new Response('<html>502</html>', { status: 502 })
    const response = await server.fetch(url, init)
    if (url.endsWith('/save')) {
      const body = (await response.clone().json()) as {
        response: { multiactions: { set: { data: [{ job_id: string }] } } }
      }
      jobId = Number(body.response.multiactions.set.data[0].job_id)
    }
    if (count === nth) throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' })
    return response
  }
  let receipt: MergeReceipt | undefined
  const failure: unknown = await createPrivate(clientOf({ fetch: bend }).with({ attempts: 1 }))
    .duplicates.merge('contacts', [1, 2], {
      onReceipt: (given) => {
        receipt = given
      },
    })
    .then(
      () => undefined,
      (error: unknown) => error,
    )
  const asked = count
  const calm = createPrivate(clientOf({ fetch: server.fetch }))
  let isUndone: boolean | undefined
  if (jobId !== undefined) {
    /* amo finishes its job whatever has become of us: two questions, and it has. */
    await calm.jobs.get(jobId)
    await calm.jobs.get(jobId)
    if (receipt) await calm.duplicates.undo(receipt)
    isUndone = !server.world.contacts.get(2)!.is_deleted
  }
  const isWhole = !server.world.contacts.get(2)!.is_deleted
  await server.close()
  const kind = (failure as { kind?: string } | undefined)?.kind
  return {
    at: `${way} ${nth}`,
    asked,
    kind,
    isAsked: jobId !== undefined,
    hasReceipt: receipt !== undefined,
    isUndone,
    isWhole,
  }
}

test('a merge stopped at any request tells the truth and can be undone', async () => {
  const { asked } = await stopped(0, 'lost')
  expect(asked).toBeGreaterThan(10)
  const ways: Way[] = ['refused', 'lost']
  const runs = await Promise.all(
    ways.flatMap((way) => Array.from({ length: asked }, (_, index) => stopped(index + 1, way))),
  )
  for (const run of runs) {
    if (run.isAsked) {
      /* amo has been asked: the receipt was there before it, nothing says «nothing was written», undoing works. */
      expect(run).toMatchObject({ hasReceipt: true, isUndone: true })
      expect([undefined, 'unknown_outcome'], run.at).toContain(run.kind)
    } else {
      /* Not asked: the cards are as they were, and the call has failed. */
      expect(run).toMatchObject({ isWhole: true })
      expect(run.kind, run.at).toBeDefined()
    }
  }
})
