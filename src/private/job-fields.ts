import { dayOf, type EncodedField } from '../fields.ts'
import type { Field } from '../shapes/setup.ts'

/* VALUES OF FIELDS AS A JOB TAKES THEM. It is not the API: what it cannot read it passes over without a word, or clears
   the field, so only the kinds seen to work are sent, each in the one shape that works for it. */

const TEXTS = ['text', 'url', 'textarea', 'streetaddress', 'tracking_data']
const NUMBERS = ['numeric', 'price', 'monetary']
const OPTIONS = ['select', 'radiobutton']
const DAYS = ['date', 'birthday']
const TAKEN = new Set([...TEXTS, ...NUMBERS, ...OPTIONS, ...DAYS, 'date_time', 'checkbox', 'multiselect'])

export const isJobField = ({ type }: Field): boolean => TAKEN.has(type)

type Written = NonNullable<EncodedField['values']>

/** `data[custom_fields_values][i]` of one field; `values` in the shape of its kind. */
export function jobValues({ type }: Field, values: Written | null): unknown {
  /* A list of several is cleared by an empty text in the place of the list, the others by an empty value: the one does
     nothing where the other works. */
  if (values === null) {
    if (type === 'multiselect') return ''
    return [{ value: type === 'checkbox' ? 0 : '' }]
  }
  if (type === 'multiselect') return values.map(({ enum_id }) => enum_id)
  return values.map(({ value, enum_id }) => {
    if (OPTIONS.includes(type)) return { value: enum_id }
    if (type === 'checkbox') return { value: value === true ? 1 : 0 }
    /* Ten in the morning of the day, in seconds: amo cuts to the account's midnight. */
    if (DAYS.includes(type)) return { value: Date.parse(String(value)) / 1000 }
    return { value }
  })
}

interface Read {
  value?: unknown
  enum_id?: number | null | undefined
}

/** Does the card hold what was to be written? */
export function holds({ type }: Field, written: Written | null, read: readonly Read[] | undefined): boolean {
  if (written === null) return !read || read.length === 0
  const [first] = written
  const [kept] = read ?? []
  if (type === 'checkbox') return first?.value === true ? kept?.value === true : kept === undefined
  if (!kept) return false
  if (OPTIONS.includes(type)) return kept.enum_id === first?.enum_id
  if (type === 'multiselect') {
    const have = new Set(read?.map(({ enum_id }) => enum_id))
    return have.size === written.length && written.every(({ enum_id }) => have.has(enum_id))
  }
  if (NUMBERS.includes(type)) return Number(kept.value) === Number(first?.value)
  if (DAYS.includes(type)) return dayOf(Number(kept.value)) === String(first?.value).slice(0, 10)
  if (type === 'date_time') return Number(kept.value) === first?.value
  /* amo puts `http://` before a link that has none. */
  if (type === 'url' && kept.value === `http://${String(first?.value)}`) return true
  return kept.value === first?.value
}
