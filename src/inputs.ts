import { z } from '#zod'

import { faultsOf } from './answers.ts'
import type { FieldEncoder } from './directory.ts'
import { AmoError, type Fault } from './errors.ts'
import type { FieldInputs, WriteOptions } from './fields.ts'
import type { FieldsOf } from './shapes/common.ts'
import { keepable, trimmed } from './text.ts'

/* WHAT IS WRITTEN. amo swallows a key it does not know in silence, so the keys are ours to check. */

const id = z.int().positive()
/* Milliseconds are a mistake amo would take for a year far away. */
export const seconds = z.int().positive().max(99_999_999_999)
const tag = z.string().min(1)

const common = {
  name: z.string().min(1).optional(),
  responsible_user_id: z.int().nonnegative().optional(),
  created_by: z.int().nonnegative().optional(),
  updated_by: z.int().nonnegative().optional(),
  created_at: seconds.optional(),
  updated_at: seconds.optional(),
  fields: z.custom<FieldInputs>((value) => typeof value === 'object' && value !== null).optional(),
}
const lead = {
  ...common,
  /** Whole units: amo refuses a fraction, and a sum below 0. */
  price: z.int().nonnegative().optional(),
  pipeline_id: id.optional(),
  status_id: id.optional(),
  closed_at: seconds.optional(),
  loss_reason_id: id.optional(),
}
const contact = { ...common, first_name: z.string().min(1).optional(), last_name: z.string().min(1).optional() }
/* amo takes one part of a person's name for the whole of it and empties the other (docs/facts.md): a change names both. */
const namePart = z.string().min(1).nullable().optional()
const newTags = { tags: z.array(tag).readonly().optional() }
const changedTags = {
  /** The other tags stay. A comma does not divide tags. */
  tags: z
    .strictObject({ add: z.array(tag).readonly().optional(), remove: z.array(tag).readonly().optional() })
    .optional(),
}

export const leadInput = z.strictObject({ ...lead, ...newTags })
/** The first contact is the main one. **amo leaves out a contact or company that does not exist, without a word.** */
export const linkedLeadInput = z.strictObject({
  ...lead,
  ...newTags,
  contacts: z.array(id).readonly().optional(),
  company: id.optional(),
})
export const contactInput = z.strictObject({ ...contact, ...newTags })
export const companyInput = z.strictObject({ ...common, ...newTags })
export const leadChange = z.strictObject({ ...lead, ...changedTags })
export const contactChange = z.strictObject({ ...contact, first_name: namePart, last_name: namePart, ...changedTags })
export const companyChange = z.strictObject({ ...common, ...changedTags })

export type LeadInput = z.input<typeof leadInput>
export type LinkedLeadInput = z.input<typeof linkedLeadInput>
export type ContactInput = z.input<typeof contactInput>
export type CompanyInput = z.input<typeof companyInput>
export type LeadChange = z.input<typeof leadChange>
export type ContactChange = z.input<typeof contactChange>
export type CompanyChange = z.input<typeof companyChange>

/* In characters. A longer name amo cuts in silence, a longer text it refuses. */
export const NAME_LIMIT = 255
export const NOTE_LIMIT = 20_000
export const TASK_LIMIT = 4000

type Body = Record<string, unknown>

interface Names {
  name?: string
  first_name?: string
  last_name?: string
}

export const tagNames = (tags: readonly string[]): { name: string }[] =>
  tags
    .map(keepable)
    .filter((name) => name.trim() !== '')
    .map((name) => ({ name }))

/** A contact or a company that is there already. */
export interface Existing {
  id: number
}
const existing = z.strictObject({ id: z.int().positive() })

/* Nothing of it is left at amo. */
const isBlank = (text: string): boolean => keepable(text).trim() === ''

/** One write being put together: every part adds its faults, then all of them are told at once. */
export class Draft {
  readonly #operation: string
  readonly #options: WriteOptions
  readonly #faults: Fault[] = []

  constructor(operation: string, options: WriteOptions = {}) {
    this.#operation = operation
    this.#options = options
  }

  /** The input in its shape. When it is not, the faults are noted and `finish` throws. `at` says where it stands. */
  read<T>(shape: z.ZodType<T>, input: unknown, at = ''): T | undefined {
    const parsed = shape.safeParse(input)
    if (!parsed.success) this.#add(at, faultsOf(parsed.error))
    return parsed.data
  }

  /** A fault that no shape tells of. */
  fault(path: string, code: string): void {
    this.#faults.push({ path, code })
  }

  /** A text of limited length; one of nothing but blanks and emoji is empty to amo: a fault, never left out in silence. */
  text(given: string, max: number, path: string): string {
    const value = keepable(given)
    if (value.trim() === '') this.#faults.push({ path, code: 'empty' })
    if (value.length <= max) return value
    if (!this.#options.cut) this.#faults.push({ path, code: 'too_long', max })
    return value.slice(0, max)
  }

  /** The name of a card or element: amo keeps it without the spaces around, and compares it as sent. */
  name(given: string, max: number, path: string): string {
    return this.text(trimmed(keepable(given)), max, path)
  }

  /** Tags of a card in amo's words, as they are: amo keeps their spaces. A long name it would cut in silence. */
  tags(names: readonly string[], path: string): { name: string }[] {
    return names.map((name) => ({ name: this.text(name, NAME_LIMIT, path) }))
  }

  /** A change to a name of nothing would leave the former one without a word. */
  renamed(name: string | undefined, at: string): void {
    if (name !== undefined && isBlank(name)) this.fault(`${at}name`, 'empty')
  }

  /** A deal, contact, company or buyer in amo's words. A new one is not refused for a name or a tag of nothing: whoever
   *  has typed an emoji for his name into a form is a client all the same. amo names a deal itself. */
  async entity(
    directory: FieldEncoder,
    entity: FieldsOf,
    input: Names & { fields?: FieldInputs; tags?: readonly string[] } = {},
    at = '',
    links: Body = {},
  ): Promise<Body> {
    const { name, first_name, last_name, fields = {}, tags, ...plain } = input
    const names = Object.entries({ name, first_name, last_name }).flatMap(([key, value]) =>
      value === undefined || isBlank(value) ? [] : [[key, this.name(value, NAME_LIMIT, at + key)]],
    )
    const { encoded, problems } = await directory.encode(entity, fields, this.#options)
    this.#add(at, problems)
    const told = tags?.filter((one) => !isBlank(one))
    const embedded = { ...links, ...(told && { tags: this.tags(told, `${at}tags`) }) }
    return {
      ...plain,
      ...Object.fromEntries(names),
      ...(encoded.length > 0 && { custom_fields_values: encoded }),
      ...(Object.keys(embedded).length > 0 && { _embedded: embedded }),
    }
  }

  /** The contact or company of a new deal: one that is there by its id, or a new one in amo's words. */
  async tied(
    directory: FieldEncoder,
    entity: 'contacts' | 'companies',
    input: object,
    at: string,
  ): Promise<Body | undefined> {
    if ('id' in input) return { ...this.read(existing, input, at) }
    const shape = entity === 'contacts' ? contactInput : companyInput
    return this.entity(directory, entity, this.read(shape, input, at), at)
  }

  /** Nothing is sent when anything is wrong. */
  finish(): void {
    if (this.#faults.length > 0) throw new AmoError('invalid', { operation: this.#operation, faults: this.#faults })
  }

  #add(at: string, faults: readonly Fault[]): void {
    this.#faults.push(
      ...faults.map(({ path, code, max, name }) => ({
        path: at + path,
        code,
        ...(max && { max }),
        ...(name !== undefined && { name }),
      })),
    )
  }
}
