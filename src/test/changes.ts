// What a change of a card tells in the events.

import type { Card, CatalogElement, CustomField, CustomFieldValue, World } from './types.ts'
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
  /* Told by a program that reads the events of a list of goods. */
  price: 20,
}

type Tell = (type: string, old: unknown[], next: unknown[]) => void
type Values = CustomFieldValue[] | null

function tellFields(tell: Tell, fields: readonly CustomField[], before: Values, after: Values): void {
  for (const field of fields) {
    const told = (of: Values) =>
      (of?.find((held) => held.field_id === field.id)?.values ?? []).map(({ value, enum_id }) => ({
        custom_field_value: {
          field_id: field.id,
          field_type: FIELD_NUMBERS[field.type] ?? 1,
          enum_id: enum_id ?? null,
          text: String(value),
          is_masked: false,
        },
      }))
    const [old, next] = [told(before), told(after)]
    if (JSON.stringify(old) !== JSON.stringify(next)) tell(`custom_field_${field.id}_value_changed`, old, next)
  }
}

/** The same of an element of a list: its name and its fields. That it was made or removed no event tells. */
export function watchElement(world: World, element: CatalogElement, fields: readonly CustomField[], now: number) {
  const { name, custom_fields_values } = element
  return () => {
    const tell: Tell = (type, old, next) =>
      emit(world, type, { type: 'catalog_elements', id: element.id }, now, { before: old, after: next })
    if (element.name !== name) {
      tell('name_field_changed', [{ name_field_value: { name } }], [{ name_field_value: { name: element.name } }])
    }
    tellFields(tell, fields, custom_fields_values, element.custom_fields_values)
  }
}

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
    const tell: Tell = (type, old, next) => emit(world, type, ref, now, { before: old, after: next })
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
    tellFields(tell, world.fields[ref.type], before?.custom_fields_values ?? null, card.custom_fields_values)
    const oldTags = before?._embedded.tags.map((tag) => tag.name) ?? []
    const newTags = card._embedded.tags.map((tag) => tag.name)
    for (const name of newTags.filter((tag) => !oldTags.includes(tag)))
      tell('entity_tag_added', [], [{ tag: { name } }])
    for (const name of oldTags.filter((tag) => !newTags.includes(tag)))
      tell('entity_tag_deleted', [{ tag: { name } }], [])
  }
}
