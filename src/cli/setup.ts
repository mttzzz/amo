/* WHAT `amo fields` ASKS THE ACCOUNT: custom fields, lists and pipelines, in the order of their ids, so that nothing moves in
   the file when it moves in amo. People are not asked for: they change weekly and are personal data. */

import type { Amo } from '../client.ts'
import type { FieldsOf } from '../shapes/common.ts'
import { sorted } from '../sorted.ts'

export interface Named {
  id: number
  name: string
}

export interface Field extends Named {
  type: string
  code: string | undefined
  options: Named[]
}

export interface Setup {
  leads: Field[]
  contacts: Field[]
  companies: Field[]
  /** `undefined`: buyers are off. */
  customers: Field[] | undefined
  catalogs: (Named & { fields: Field[] })[]
  pipelines: (Named & { stages: Named[] })[]
}

/* Where the options that are written by their id stand. The `enums` of a phone or an address are amo's own words (`MOB`,
   `city`) and are written as words. */
const OPTIONS: Readonly<Record<string, 'enums' | 'nested'>> = {
  select: 'enums',
  radiobutton: 'enums',
  multiselect: 'enums',
  category: 'nested',
}

const byId = <T extends { id: number }>(items: readonly T[]): T[] => sorted(items, (one, other) => one.id - other.id)

async function fieldsOf(amo: Amo, of: FieldsOf): Promise<Field[]> {
  return byId(await amo.directory.fields(of)).map((field) => {
    const where = OPTIONS[field.type]
    const options = (where && field[where]) ?? []
    return {
      id: field.id,
      name: field.name,
      type: field.type,
      code: field.code || undefined,
      options: byId(options).map(({ id, value }) => ({ id, name: value })),
    }
  })
}

async function catalogsOf(amo: Amo): Promise<Setup['catalogs']> {
  const all = byId(await amo.catalogs.all())
  return Promise.all(all.map(async ({ id, name }) => ({ id, name, fields: await fieldsOf(amo, { catalog: id }) })))
}

export async function readSetup(amo: Amo): Promise<Setup> {
  const { customers_mode: mode } = await amo.directory.account()
  const hasBuyers = mode !== 'disabled' && mode !== 'unavailable'
  const [leads, contacts, companies, customers, catalogs, pipelines] = await Promise.all([
    fieldsOf(amo, 'leads'),
    fieldsOf(amo, 'contacts'),
    fieldsOf(amo, 'companies'),
    hasBuyers ? fieldsOf(amo, 'customers') : undefined,
    catalogsOf(amo),
    amo.directory.pipelines(),
  ])
  return {
    leads,
    contacts,
    companies,
    customers,
    catalogs,
    pipelines: byId(pipelines).map(({ id, name, _embedded }) => ({
      id,
      name,
      stages: byId(_embedded.statuses).map((stage) => ({ id: stage.id, name: stage.name })),
    })),
  }
}
