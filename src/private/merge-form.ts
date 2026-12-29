import { z } from '#zod'

import { softObject } from '../shapes/soft.ts'
import type { Scalar } from '../transport.ts'
import type { CardSnapshot, Mergeable } from './merge-card.ts'
import { idShape, mapOf, unescaped } from './shapes.ts'

/* THE FORM OF A MERGE. What it leaves out amo erases, so it is filled from amo's own account of the cards (`info`), and
   beside it stands what the kept card has to hold afterwards. */

export interface MergePrefer {
  /* The ids of the cards whose value is taken. Without a word the first card's is, and where it has none, the next one's. */
  name?: number
  price?: number
  /** The stage and with it the pipeline; by default not that of a deal among the incoming requests. */
  status?: number
  responsible_user_id?: number
  company?: number
  created_at?: number
  /** Only this card's tags; by default all of them. */
  tags?: number
  /** By the id of the field. Several options, phones and mails are all united unless one card is named. */
  fields?: Readonly<Record<number, number>>
}

export const infoShape = z.object({
  status: z.literal('success'),
  response: z.object({
    elements: z.array(idShape),
    controls: mapOf(softObject({ name: z.string(), object: z.string() })),
    compare_values: mapOf(mapOf(softObject({ values: z.unknown() }))),
  }),
})
export type MergeInfo = z.infer<typeof infoShape>['response']

/* Fields that hold several values, which are united. */
const UNITED = new Set(['multiselect', 'multitext'])

/** The cards with the preferred one first. */
const ordered = (cards: readonly CardSnapshot[], preferred: number | undefined): readonly CardSnapshot[] =>
  preferred === undefined
    ? cards
    : [...cards.filter((card) => card.id === preferred), ...cards.filter((card) => card.id !== preferred)]

/** The first that has it, the preferred one before the others. */
function winner(
  cards: readonly CardSnapshot[],
  preferred: number | undefined,
  has: (card: CardSnapshot) => boolean,
): CardSnapshot {
  /* A card that is named wins with what it holds, nought and nothing too. */
  const order = ordered(cards, preferred)
  return (preferred === undefined ? order.find(has) : undefined) ?? order[0]!
}

const united = <T>(lists: readonly (readonly T[])[], key: (item: T) => unknown): T[] => {
  const found = new Map<unknown, T>()
  for (const item of lists.flat()) if (!found.has(key(item))) found.set(key(item), item)
  return [...found.values()]
}

function winners(cards: readonly CardSnapshot[], prefer: MergePrefer) {
  return {
    name: winner(cards, prefer.name, (card) => Boolean(card.name)),
    price: winner(cards, prefer.price, (card) => Boolean(card.price)),
    /* Any deal's stage will do: one among the incoming requests is not merged. */
    status: winner(cards, prefer.status, () => true),
    responsible: winner(cards, prefer.responsible_user_id, (card) => card.responsible_user_id !== 0),
    company: winner(cards, prefer.company, (card) => card.companies.length > 0),
    created: winner(cards, prefer.created_at, () => true),
  }
}

/** What the first card has to hold when the others have gone into it. */
export function expectedCard(what: Mergeable, cards: readonly CardSnapshot[], prefer: MergePrefer): CardSnapshot {
  const won = winners(cards, prefer)
  const ids = [...new Set(cards.flatMap((card) => card.fields.map((field) => field.field_id)))]
  const fields = ids.map((field_id) => {
    const preferred = prefer.fields?.[field_id]
    const have = ordered(cards, preferred).flatMap((card) => card.fields.filter((field) => field.field_id === field_id))
    const [first] = have
    const values =
      preferred === undefined && UNITED.has(first!.field_type)
        ? united(
            have.map((field) => field.values),
            (value) => JSON.stringify([value.value, value.enum_id, value.enum_code]),
          )
        : first!.values
    return { field_id, field_type: first!.field_type, values }
  })
  const [survivor] = cards
  const tagged = prefer.tags === undefined ? cards : cards.filter((card) => card.id === prefer.tags)
  const files = cards.map((card) => card.files)
  return {
    id: survivor!.id,
    name: won.name.name,
    first_name: won.name.first_name,
    last_name: won.name.last_name,
    price: won.price.price,
    status_id: won.status.status_id,
    pipeline_id: won.status.pipeline_id,
    loss_reason_id: won.status.loss_reason_id,
    responsible_user_id: won.responsible.responsible_user_id,
    fields,
    tags: united(
      tagged.map((card) => card.tags),
      (tag) => tag.id,
    ),
    contacts: united(
      cards.map((card) => card.contacts),
      (id) => id,
    ),
    leads: united(
      cards.map((card) => card.leads),
      (id) => id,
    ),
    main_contact: survivor!.main_contact ?? cards.find((card) => card.main_contact !== undefined)?.main_contact,
    customers: united(
      cards.map((card) => card.customers),
      (id) => id,
    ),
    /* A company has no companies; a deal and a contact one. */
    companies: what === 'companies' ? [] : won.company.companies.slice(0, 1),
    elements: united(
      cards.map((card) => card.elements),
      (element) => element.id,
    ),
    files: files.includes(null)
      ? null
      : united(
          files.map((list) => list ?? []),
          (uuid) => uuid,
        ),
  }
}

/** What of this card stands in `info` under this key. A chain of lists is told in another shape, and is written after. */
function valuesOf(info: MergeInfo, key: string, card: number): string[] {
  const values = z.array(softObject({ value: z.unknown() })).safeParse(info.compare_values[key]?.[card]?.values)
  return (values.data ?? []).flatMap(({ value }) => {
    if (typeof value === 'object' && value !== null) return Object.keys(value)
    /* amo writes the name, and the values that are objects (a phone, an address by parts, a legal entity), as HTML;
       every other value as it is. */
    const text = String(value)
    return [key === 'NAME' || /^\[?\{&quot;/u.test(text) ? unescaped(text) : text]
  })
}

export function mergeForm(
  what: Mergeable,
  info: MergeInfo,
  cards: readonly CardSnapshot[],
  prefer: MergePrefer,
): Record<string, Scalar | readonly Scalar[]> {
  const won = winners(cards, prefer)
  const single: Readonly<Record<string, CardSnapshot>> = {
    NAME: won.name,
    MAIN_USER_ID: won.responsible,
    DATE_CREATE: won.created,
    PRICE: won.price,
    STATUS: won.status,
    COMPANY_UID: won.company,
  }
  const [survivor] = cards
  const form: Record<string, Scalar | readonly Scalar[]> = {
    'id[]': cards.map((card) => card.id),
    'result_element[ID]': survivor!.id,
  }
  for (const [key, control] of Object.entries(info.controls)) {
    const field = /^cfv_(?<id>\d+)$/u.exec(key)?.groups?.id
    const preferred = key === 'TAGS' ? prefer.tags : field === undefined ? undefined : prefer.fields?.[Number(field)]
    const own = single[key]
    const order = own ? [own, ...cards] : ordered(cards, preferred)
    const isUnion = !own && control.object === 'checkbox' && preferred === undefined
    const first = order.find((card) => valuesOf(info, key, card.id).length > 0)
    const from = isUnion ? order : key === 'TAGS' ? order.slice(0, 1) : first ? [first] : []
    const values = [...new Set(from.flatMap((card) => valuesOf(info, key, card.id)))]
    if (values.length === 0) continue
    form[control.name] = control.name.endsWith('[]') ? values : values[0]!
  }
  /* The page adds the pipeline of the chosen stage itself. */
  if (what === 'leads' && won.status.pipeline_id !== undefined) {
    form['result_element[PIPELINE_ID]'] = won.status.pipeline_id
  }
  return form
}
