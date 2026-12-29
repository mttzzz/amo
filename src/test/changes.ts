// What a change of a card tells in the events.

import type { Card, World } from './types.ts'
import { emit, type Ref } from './world.ts'

/** Numbers amo knows the types of fields by, as events tell them. */
const FIELD_NUMBERS: Record<string, number> = {
  text: 1,
  numeric: 2,
  checkbox: 3,
  select: 4,
  multiselect: 5,
  date: 6,
  url: 7,
  multitext: 8,
  textarea: 9,
  radiobutton: 10,
}

const fieldTexts = (card: Card, id: number) =>
  card.custom_fields_values?.find((field) => field.field_id === id)?.values ?? []

const priceOf = (card: Card | undefined) => (card && 'price' in card ? Number(card.price) : undefined)

/**
 * Tells what a write has made of a card in the events: its name, price, person, fields and tags. Take it before the write,
 * call what it returns after.
 */
export function watchCard(world: World, ref: Ref, now: number): () => void {
  const current = world[ref.type].get(ref.id)
  const before = current && structuredClone(current)
  return () => {
    const card = world[ref.type].get(ref.id)!
    const tell = (type: string, old: unknown[], next: unknown[]) =>
      emit(world, type, ref, now, { before: old, after: next })
    const changed = <T>(type: string, old: T | undefined, next: T, wrap: (value: T) => unknown) => {
      if (old === next || (!old && !next)) return
      tell(type, old ? [wrap(old)] : [], next ? [wrap(next)] : [])
    }
    changed('name_field_changed', before?.name, card.name, (name) => ({ name_field_value: { name } }))
    changed('sale_field_changed', priceOf(before), priceOf(card), (sale) => ({
      sale_field_value: { sale, sale_with_minor_units: sale },
    }))
    if (before) {
      changed('entity_responsible_changed', before.responsible_user_id, card.responsible_user_id, (id) => ({
        responsible_user: { id },
      }))
    }
    for (const field of world.fields[ref.type]) {
      const values = (of: Card) =>
        fieldTexts(of, field.id).map(({ value, enum_id }) => ({
          custom_field_value: {
            field_id: field.id,
            field_type: FIELD_NUMBERS[field.type] ?? 1,
            enum_id: enum_id ?? null,
            text: String(value),
            is_masked: false,
          },
        }))
      const old = before ? values(before) : []
      const next = values(card)
      if (JSON.stringify(old) !== JSON.stringify(next)) tell(`custom_field_${field.id}_value_changed`, old, next)
    }
    const oldTags = before?._embedded.tags.map((tag) => tag.name) ?? []
    const newTags = card._embedded.tags.map((tag) => tag.name)
    for (const name of newTags.filter((tag) => !oldTags.includes(tag)))
      tell('entity_tag_added', [], [{ tag: { name } }])
    for (const name of oldTags.filter((tag) => !newTags.includes(tag)))
      tell('entity_tag_deleted', [{ tag: { name } }], [])
  }
}
