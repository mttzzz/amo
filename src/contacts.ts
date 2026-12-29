import type { Directory, FieldEncoder } from './directory.ts'
import { type ByPhone, createEntities, type Entities, type EntityKind, type Turns, withPhones } from './entities.ts'
import {
  companyChange,
  type CompanyChange,
  companyInput,
  type CompanyInput,
  contactChange,
  type ContactChange,
  contactInput,
  type ContactInput,
} from './inputs.ts'
import { type Company, companyShape, type Contact, contactShape } from './shapes/cards.ts'
import type { Transport } from './transport.ts'

/* CONTACTS AND COMPANIES: they differ in their addresses and shapes alone. */

const CONTACTS: EntityKind<Contact, ContactInput, ContactChange> = {
  type: 'contacts',
  operations: {
    list: 'GET /api/v4/contacts',
    get: 'GET /api/v4/contacts/{id}',
    add: 'POST /api/v4/contacts',
    edit: 'PATCH /api/v4/contacts/{id}',
    editMany: 'PATCH /api/v4/contacts',
  },
  shape: contactShape,
  newShape: contactInput,
  changeShape: contactChange,
}
const COMPANIES: EntityKind<Company, CompanyInput, CompanyChange> = {
  type: 'companies',
  operations: {
    list: 'GET /api/v4/companies',
    get: 'GET /api/v4/companies/{id}',
    add: 'POST /api/v4/companies',
    edit: 'PATCH /api/v4/companies/{id}',
    editMany: 'PATCH /api/v4/companies',
  },
  shape: companyShape,
  newShape: companyInput,
  changeShape: companyChange,
}

type Embedded = 'leads' | 'catalog_elements' | 'customers'
export type Contacts = Entities<Contact, Embedded, ContactInput, ContactChange> & ByPhone<Contact, Embedded>
export type Companies = Entities<Company, 'contacts' | Embedded, CompanyInput, CompanyChange> &
  ByPhone<Company, 'contacts' | Embedded>

/** What contacts and companies have in common, for code that takes either: `const clients: Clients = isFirm ? amo.companies :
 *  amo.contacts`. */
export type Clients = Entities<Company, Embedded, CompanyInput, CompanyChange> & ByPhone<Company, Embedded>

type Fields = Directory & FieldEncoder

export const createContacts = (transport: Transport, directory: Fields, turns: Turns): Contacts =>
  withPhones(CONTACTS.operations.list, createEntities(transport, directory, CONTACTS, turns))

export const createCompanies = (transport: Transport, directory: Fields, turns: Turns): Companies =>
  withPhones(COMPANIES.operations.list, createEntities(transport, directory, COMPANIES, turns))
