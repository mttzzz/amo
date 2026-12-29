import { z } from '#zod'

import { readBody } from '../answers.ts'
import { type Field, type Person, type Pipeline, pipelineShape } from '../shapes/setup.ts'
import { softObject } from '../shapes/soft.ts'
import { sorted } from '../sorted.ts'
import type { Transport } from '../transport.ts'
import { idShape, mapOf } from './shapes.ts'

/* PEOPLE AND THE WHOLE ACCOUNT, brought to the shapes the official methods give. */

const PEOPLE = 'GET /ajax/get_managers_with_group/'
const ACCOUNT = 'GET /private/api/v2/json/accounts/current'

export interface Employee extends Person {
  phone_number: string | null
  /** By it he goes in the chats. */
  amojo_id: string | null
  /** The address of the picture; `null`: none. */
  avatar: string | null
  /** The name of his department. */
  group_name: string | null
}

const yes = z.enum(['Y', 'N']).transform((letter) => letter === 'Y')
const filled = z
  .string()
  .nullish()
  .transform((text) => text || null)

const employeeShape = z
  .object({
    id: idShape,
    title: z.string(),
    login: z.string().nullish(),
    active: z.boolean(),
    is_admin: yes,
    free_user: yes,
    /** `group_0` */
    group: z.string().regex(/^group_\d+$/u),
    phone: filled,
    amojo_id: filled,
    avatar: filled,
  })
  .transform(({ id, title, login, active, is_admin, free_user, group, phone, amojo_id, avatar }) => ({
    id,
    name: title,
    email: login,
    rights: { is_admin, is_active: active, is_free: free_user, group_id: Number(group.slice('group_'.length)) },
    phone_number: phone,
    amojo_id,
    avatar,
  }))

export async function readPeople(transport: Transport): Promise<Employee[]> {
  /* The departments are named beside the people, by the same `group_0`. */
  const shape = z.object({ managers: z.record(z.string(), employeeShape), groups: mapOf(z.string()) })
  const { managers, groups } = readBody(shape, PEOPLE, await transport.send(PEOPLE))
  return Object.values(managers).map((person) => ({
    ...person,
    group_name: groups[`group_${person.rights.group_id}`] ?? null,
  }))
}

/* The old numbers of the types. One that is not here is given as its number: such a field is read, and written in amo's own
   words. */
const TYPES: Readonly<Record<string, string>> = {
  1: 'text',
  2: 'numeric',
  3: 'checkbox',
  4: 'select',
  5: 'multiselect',
  6: 'date',
  7: 'url',
  8: 'multitext',
  9: 'textarea',
  10: 'radiobutton',
  11: 'streetaddress',
  13: 'smart_address',
  14: 'birthday',
  15: 'legal_entity',
  19: 'date_time',
  20: 'price',
  21: 'tracking_data',
  25: 'file',
}

const oldField = z
  .object({
    id: idShape,
    name: z.string(),
    code: filled,
    type_id: z.coerce.string(),
    disabled: z.enum(['0', '1']),
    enums: mapOf(z.string()).optional(),
  })
  .transform(({ id, name, code, type_id, disabled, enums }): Field => ({
    id,
    name,
    code,
    type: TYPES[type_id] ?? type_id,
    is_api_only: disabled === '1',
    enums: enums ? Object.entries(enums).map(([option, value]) => ({ id: Number(option), value })) : null,
  }))

const oldPipeline = softObject({ statuses: z.record(z.string(), softObject({ sort: z.int() })) })
  .transform(({ statuses, ...pipeline }) => ({
    ...pipeline,
    _embedded: { statuses: sorted(Object.values(statuses), (a, b) => a.sort - b.sort) },
  }))
  .pipe(pipelineShape)

const oldPerson = z
  .object({
    id: idShape,
    name: z.string(),
    login: z.string().nullish(),
    language: z.string().nullish(),
    active: z.boolean(),
    free_user: z.boolean(),
    is_admin: yes,
    group_id: z.int().nullish(),
  })
  .transform(({ id, name, login, language, active, free_user, is_admin, group_id }): Person => ({
    id,
    name,
    email: login,
    lang: language,
    rights: { is_admin, is_active: active, is_free: free_user, group_id },
  }))

const accountShape = z.object({
  response: z.object({
    account: z.object({
      id: idShape,
      name: z.string(),
      subdomain: z.string(),
      timezone: z.string(),
      language: z.string(),
      currency: z.string(),
      /** Whose key it is. */
      current_user: z.int(),
      users: z.array(oldPerson),
      /** The departments. */
      groups: z.array(z.object({ id: z.int(), name: z.string() })),
      custom_fields: z.object({
        leads: z.array(oldField),
        contacts: z.array(oldField),
        companies: z.array(oldField),
      }),
      pipelines: z
        .record(z.string(), oldPipeline)
        .transform((all) => sorted(Object.values(all), (a, b) => a.sort - b.sort)),
      task_types: z.array(z.object({ id: z.int(), name: z.string() })),
    }),
  }),
})

export type AccountAtOnce = z.infer<typeof accountShape>['response']['account'] & {
  custom_fields: Record<'leads' | 'contacts' | 'companies', Field[]>
  pipelines: Pipeline[]
}

export const readAccount = async (transport: Transport): Promise<AccountAtOnce> =>
  readBody(accountShape, ACCOUNT, await transport.send(ACCOUNT)).response.account
