import { z } from '#zod'

import { readBody } from '../answers.ts'
import { AmoError } from '../errors.ts'
import { afterWrite, checked } from '../requests.ts'
import { keepable } from '../text.ts'
import type { Scalar, Transport } from '../transport.ts'
import { mapOf } from './shapes.ts'

/* THE TABS OF A CARD: those of widgets and of lists. amo names them by the widget's code or the list's id. */

const SET = 'POST /ajax/v1/linked_types/set/'
const LIST = 'GET /ajax/v1/linked_types/list/'
const CARD_TYPES = { contacts: 1, leads: 2, companies: 3, customers: 12 } as const

export type TabsOf = keyof typeof CARD_TYPES

export interface Tab {
  /** The code of a widget, the id of a list, or a word of amo's own (`statistic`). */
  id: string
  name: string
  original_name: string
  sort: number
  type: string
}

const tabShape = z.object({
  id: z.coerce.string(),
  name: z.string(),
  original_name: z.string(),
  sort: z.int(),
  type: z.string(),
})
const tabsShape = mapOf(z.array(tabShape))
const listShape = z.object({ response: z.object({ linked_types: tabsShape }) })
/* A refusal is a number inside a 200. */
const doneShape = z.object({
  linked_types: tabsShape,
  errors: mapOf(z.object({ code: z.coerce.number() })),
})
const updatedShape = z.object({ response: z.object({ linked_types: z.object({ update: doneShape }) }) })
const unlinkedShape = z.object({ response: z.object({ linked_types: z.object({ delete: doneShape }) }) })

export interface Tabs {
  list: (of: TabsOf) => Promise<Tab[]>
  /** The tab of a widget (by its code) or of a list gets this name in the cards of this kind. */
  rename: (of: TabsOf, id: string | number, name: string) => Promise<void>
  /** Takes the tab off the card: a widget's comes back with its own name when a card is opened next. `false`: there was
   *  none. */
  unlink: (of: TabsOf, id: string | number) => Promise<boolean>
}

const idShape = z.coerce.string().min(1)

export function createTabs(transport: Transport): Tabs {
  async function list(of: TabsOf): Promise<Tab[]> {
    const type = CARD_TYPES[of]
    const answer = await transport.send(LIST, { query: { element_type: type } })
    const tabs = readBody(listShape, LIST, answer).response.linked_types[type]
    if (!tabs) throw new AmoError('unavailable', { operation: LIST, faults: [{ path: String(type), code: 'missing' }] })
    return tabs
  }

  async function unlink(of: TabsOf, tab: string | number): Promise<boolean> {
    const id = checked(SET, idShape, tab)
    const type = CARD_TYPES[of]
    const isOn = async () => (await list(of)).some((one) => one.id === id)
    const wasThere = await isOn()
    const answer = await transport.send(SET, { form: { [`request[linked_types][delete][${type}][]`]: id } })
    const refused = readBody(unlinkedShape, SET, answer).response.linked_types.delete.errors[type]
    /* 284, 287 (a 400): it is not on the card. */
    if (refused && refused.code !== 400) {
      const faults = [{ path: 'id', code: `error_${refused.code}` }]
      throw new AmoError('invalid', { operation: SET, status: answer.status, faults })
    }
    /* A refusal told in other words must not pass for a removal: the card is asked. */
    if (await afterWrite(SET, isOn)) {
      throw new AmoError('unknown_outcome', { operation: SET, faults: [{ path: 'id', code: 'still_there' }] })
    }
    return wasThere
  }

  return {
    list,
    unlink,
    async rename(of, tab, name) {
      const id = checked(SET, idShape, tab)
      const wanted = checked(SET, z.string().transform(keepable).pipe(z.string().regex(/\S/u)), name)
      const type = CARD_TYPES[of]
      const known = (await list(of)).find((one) => one.id === id)
      /* A widget's tab takes a new name only when it is put on the card anew: so does amo's own page. */
      const wasThere = await unlink(of, id)
      const prefix = `request[linked_types][update][${type}][0]`
      const form: Record<string, Scalar> = {
        [`${prefix}[id]`]: id,
        [`${prefix}[name]`]: wanted,
        [`${prefix}[custom_name]`]: 'true',
        [`${prefix}[sort]`]: known?.sort ?? 1,
      }
      const put = async (): Promise<void> => {
        const answer = await transport.send(SET, { form })
        const { linked_types, errors } = readBody(updatedShape, SET, answer).response.linked_types.update
        if (errors[type]) {
          throw new AmoError('not_found', { operation: SET, faults: [{ path: 'id', code: 'not_found' }] })
        }
        if (linked_types[type]?.find((one) => one.id === id)?.name !== wanted) {
          throw new AmoError('unknown_outcome', { operation: SET, faults: [{ path: 'name', code: 'not_kept' }] })
        }
      }
      /* Once the tab is off the card, a failure leaves it off. */
      await (wasThere ? afterWrite(SET, put) : put())
    },
  }
}
