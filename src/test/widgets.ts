// Widgets, as amo answers a key that belongs to none of them: docs/facts.md, «Widgets».

import {
  type Ctx,
  fail,
  type FieldError,
  isObject,
  link,
  NO_CONTENT,
  ok,
  problem,
  refused,
  type Reply,
} from './reply.ts'
import type { Widget } from './types.ts'

const widgetView = (ctx: Ctx, widget: Widget, settings = false) => {
  const { settings: own, ...rest } = widget
  return {
    ...rest,
    /* PHP answers an empty object as a list. */
    ...(settings ? { settings: Object.keys(own).length > 0 ? own : [] } : {}),
    _links: link(ctx, `widgets/${widget.code}`),
  }
}

const noWidget = () => problem(404, 'Widget not found')

export function listWidgets(ctx: Ctx): Reply {
  const all = [...ctx.world.widgets.values()]
  const limit = Math.min(Number(ctx.query.get('limit')) || 250, 250)
  const page = ctx.firstPage ? 1 : Number(ctx.query.get('page')) || 1
  const slice = all.slice((page - 1) * limit, page * limit)
  /* A page past the end is an empty list, not a 204. */
  return ok({
    _page: page,
    _links: {
      ...link(ctx, `widgets?limit=${limit}&page=${page}`),
      ...(all.length > page * limit
        ? { next: { href: `${ctx.origin}/api/v4/widgets?limit=${limit}&page=${page + 1}` } }
        : {}),
    },
    _embedded: { widgets: slice.map((widget) => widgetView(ctx, widget)) },
  })
}

export function getWidget(ctx: Ctx): Reply {
  const widget = ctx.world.widgets.get(ctx.params[0]!)
  return widget ? ok(widgetView(ctx, widget)) : noWidget()
}

export function installWidget(ctx: Ctx): Reply {
  const widget = ctx.world.widgets.get(ctx.params[0]!)
  if (!widget) return noWidget()
  /* A list is taken for no settings. */
  const given = isObject(ctx.body) ? ctx.body : {}
  const errors: FieldError[] = []
  for (const { key, is_required } of widget.settings_template) {
    if (is_required && given[key] === undefined) fail(errors, 'FieldMissing', key)
  }
  for (const key of Object.keys(given)) {
    if (!widget.settings_template.some((one) => one.key === key))
      errors.push({ code: 'FieldNotExpected', path: key, detail: 'This field was not expected.' })
  }
  if (errors.length > 0) return refused([{ request_id: '0', errors }])
  widget.settings = given
  widget.is_active_in_account = true
  return ok(widgetView(ctx, widget, true))
}

export function removeWidget(ctx: Ctx): Reply {
  const widget = ctx.world.widgets.get(ctx.params[0]!)
  if (!widget) return noWidget()
  widget.is_active_in_account = false
  widget.settings = {}
  return NO_CONTENT
}
