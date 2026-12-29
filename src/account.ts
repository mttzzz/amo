import { z } from '#zod'

import { readBody } from './answers.ts'
import { everyOf } from './pages.ts'
import { checked } from './requests.ts'
import { selfLinks } from './shapes/common.ts'
import { accountShape } from './shapes/setup.ts'
import { extra, softObject } from './shapes/soft.ts'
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

const detailsShape = softObject({
  ...accountShape.shape,
  _links: selfLinks,
  created_at: extra(z.int().nullable()),
  created_by: extra(z.int().nullable()),
  updated_at: extra(z.int().nullable()),
  updated_by: extra(z.int().nullable()),
  mobile_feature_version: extra(z.int().nullable()),
  /** Whose key asks: no part of what `directory` remembers, which several keys may share. */
  current_user_id: z.int().nullish(),
  /** `unavailable`, `disabled`, `segments`, `periodicity`: buyers. */
  customers_mode: z.string().nullish(),
  is_loss_reason_enabled: extra(z.boolean().nullable()),
  is_helpbot_enabled: extra(z.boolean().nullable()),
  is_technical_account: extra(z.boolean().nullable()),
  contact_name_display_order: extra(z.int().nullable()),
  currency_symbol: extra(z.string().nullable()),
  version: extra(z.int().nullable()),
  invoices_settings: extra(softObject({ lang: z.string(), invoices_catalog_id: z.int().nullish() }).nullable()),
  /** By entity, then language: the words amo calls them by. */
  entity_names: extra(z.record(z.string(), z.unknown()).nullable()),
  _embedded: softObject({
    datetime_settings: softObject({
      /** `Europe/Moscow`: midnight of dates is reckoned by it. */
      timezone: z.string(),
      date_pattern: extra(z.string()),
      short_date_pattern: extra(z.string()),
      short_time_pattern: extra(z.string()),
      date_format: extra(z.string()),
      time_format: extra(z.string()),
      /** `+03:00` */
      timezone_offset: extra(z.string()),
    }).optional(),
    amojo_rights: extra(softObject({ can_direct: z.boolean(), can_create_groups: z.boolean() })),
    users_groups: z.array(softObject({ id: z.int(), name: z.string() })).optional(),
    task_types: z
      .array(
        softObject({
          id: z.int(),
          name: z.string(),
          code: extra(z.string().nullable()),
          color: extra(z.string().nullable()),
          icon_id: extra(z.int().nullable()),
          sort: extra(z.int().nullable()),
          client_uuid: extra(z.string().nullable()),
          external_id: extra(z.unknown()),
          is_active: extra(z.boolean().nullable()),
        }),
      )
      .optional(),
  }).optional(),
})
export type AccountDetails = z.infer<typeof detailsShape>

const currencyShape = softObject({ code: z.string() })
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
