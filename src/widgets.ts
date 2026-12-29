import { z } from '#zod'

import { everyOf, type ListRequest, type Page, pagesOf } from './pages.ts'
import { checked, getNamed, removeOne, writeOne } from './requests.ts'
import { listOf, selfLinks } from './shapes/common.ts'
import { extra, softObject } from './shapes/soft.ts'
import type { Transport } from './transport.ts'

/* WIDGETS: the public ones, the installed, and those the key's person has uploaded. A key that belongs to no widget reads
   them all, installs and removes; the settings of one are answered to its own key, and to whoever installs it. */

/* amo answers an empty object of PHP as `[]`. */
const settings = z.union([z.record(z.string(), z.unknown()), z.array(z.unknown()).transform(() => ({}))])

const widgetShape = softObject({
  id: z.int().positive(),
  code: z.string().min(1),
  version: z.union([z.int(), z.string()]).nullish(),
  rating: extra(z.union([z.number(), z.string()]).nullable()),
  /** What an installation takes: `text`, `pass`, `custom`, `list`, `users` (person → extension), `users_lp`. */
  settings_template: listOf(
    softObject({ key: z.string(), name: z.string().nullish(), type: z.string(), is_required: z.boolean() }),
  ).nullish(),
  is_lead_source: extra(z.boolean().nullable()),
  is_work_with_dp: extra(z.boolean().nullable()),
  is_crm_template: extra(z.boolean().nullable()),
  client_uuid: z.string().nullish(),
  is_active_in_account: z.boolean(),
  pipeline_id: z.int().nullish(),
  settings: settings.nullish(),
  _links: selfLinks,
})
export type Widget = z.infer<typeof widgetShape>

const code = z.object({ code: z.string().regex(/^[\w-]+$/u) })
const installation = z.record(z.string().min(1), z.unknown())
export type WidgetSettings = z.input<typeof installation>

export interface Widgets {
  /** Over a thousand of them, 250 to a page: six requests for all. */
  pages: (options?: { limit?: number }) => AsyncGenerator<Page<Widget>, void, void>
  all: () => Promise<Widget[]>
  /** `null`: there is no such widget, or it is not the key's to see. */
  get: (code: string) => Promise<Widget | null>
  /**
   * Installs, or gives an installed one its settings anew: **what is not named is gone.** Which keys a widget takes and
   * which it requires stands in its `settings_template`; amo refuses any other (`invalid`).
   */
  install: (code: string, settings?: WidgetSettings) => Promise<Widget>
  /** `true` also for one that was not installed; `false`: there is no such widget. */
  uninstall: (code: string) => Promise<boolean>
}

const LIST = 'GET /api/v4/widgets'
const GET = 'GET /api/v4/widgets/{widget_code}'
const INSTALL = 'POST /api/v4/widgets/{widget_code}'
const REMOVE = 'DELETE /api/v4/widgets/{widget_code}'

const listRequest = (limit?: number): ListRequest<Widget> => ({
  operation: LIST,
  key: 'widgets',
  shape: widgetShape,
  limit,
  parts: {},
})

const pathOf = (operation: string, widget: string) => ({
  widget_code: checked(operation, code, { code: widget }).code,
})

export function createWidgets(transport: Transport): Widgets {
  return {
    pages: (options) => pagesOf(transport, listRequest(options?.limit)),
    all: () => everyOf(transport, listRequest()),
    get: async (widget) => getNamed(transport, GET, widgetShape, { path: pathOf(GET, widget) }),
    async install(widget, given = {}) {
      const path = pathOf(INSTALL, widget)
      /* amo installs on a list as well, so only an object is sent. */
      const body = checked(INSTALL, installation, given)
      return writeOne(transport, INSTALL, widgetShape, { path, body })
    },
    uninstall: async (widget) => removeOne(transport, REMOVE, { path: pathOf(REMOVE, widget) }),
  }
}
