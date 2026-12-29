import { z } from 'zod'

import { readBody } from './answers.ts'
import { everyOf } from './pages.ts'
import { checked } from './requests.ts'
import { accountShape } from './shapes.ts'
import type { Transport } from './transport.ts'

/* THE ACCOUNT WITH WHATEVER IS ASKED OF IT. `directory.account()` is the quick, remembered way to the few things the
   library itself lives by. */

export const ACCOUNT_WITH = [
  'amojo_id',
  'amojo_rights',
  'users_groups',
  'task_types',
  'version',
  'entity_names',
  'datetime_settings',
  'drive_url',
  'is_api_filter_enabled',
  'invoices_settings',
] as const
export type AccountWith = (typeof ACCOUNT_WITH)[number]

const detailsShape = z.looseObject({
  ...accountShape.shape,
  /** `unavailable`, `disabled`, `segments`, `periodicity`: buyers. */
  customers_mode: z.string().nullish(),
  is_loss_reason_enabled: z.boolean().nullish(),
  is_helpbot_enabled: z.boolean().nullish(),
  is_technical_account: z.boolean().nullish(),
  contact_name_display_order: z.int().nullish(),
  currency_symbol: z.string().nullish(),
  version: z.int().nullish(),
  invoices_settings: z.looseObject({ lang: z.string(), invoices_catalog_id: z.int().nullish() }).nullish(),
  /** By entity, then language: the words amo calls them by. */
  entity_names: z.record(z.string(), z.unknown()).nullish(),
  _embedded: z
    .looseObject({
      datetime_settings: z.looseObject({ timezone: z.string() }).optional(),
      amojo_rights: z.looseObject({ can_direct: z.boolean(), can_create_groups: z.boolean() }).optional(),
      users_groups: z.array(z.looseObject({ id: z.int(), name: z.string() })).optional(),
      task_types: z
        .array(
          z.looseObject({
            id: z.int(),
            name: z.string(),
            code: z.string().nullish(),
            color: z.string().nullish(),
            icon_id: z.int().nullish(),
          }),
        )
        .optional(),
    })
    .optional(),
})
export type AccountDetails = z.infer<typeof detailsShape>

const currencyShape = z.looseObject({ code: z.string() })
export type Currency = z.infer<typeof currencyShape>

export interface AccountResource {
  /** amo refuses the whole question for one value of `with` it does not know (400 «Invalid with»). */
  get: (options?: { with?: readonly AccountWith[] }) => Promise<AccountDetails>
  /** The currencies an amount may stand in, by their codes: in no reference. */
  currencies: () => Promise<Currency[]>
}

const GET = 'GET /api/v4/account'
const CURRENCIES = 'GET /api/v4/currencies'

export function createAccount(transport: Transport): AccountResource {
  return {
    async get(options) {
      const asked = checked(GET, z.array(z.enum(ACCOUNT_WITH)), options?.with ?? [])
      const query = { with: asked.length > 0 ? asked.join(',') : undefined }
      return readBody(detailsShape, GET, await transport.send(GET, { query }))
    },
    currencies: () => everyOf(transport, { operation: CURRENCIES, key: 'currencies', shape: currencyShape, parts: {} }),
  }
}
