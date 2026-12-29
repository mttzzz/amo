import { z } from 'zod'

import { readBody } from './answers.ts'
import type { FieldEncoder } from './directory.ts'
import { createEntities, type Entities } from './entities.ts'
import type { WriteOptions } from './fields.ts'
import {
  companyInput,
  type CompanyInput,
  contactInput,
  type ContactInput,
  Draft,
  leadChange,
  type LeadChange,
  leadInput,
  type LeadInput,
  linkedLeadInput,
  type LinkedLeadInput,
} from './inputs.ts'
import { type Lead, leadShape } from './shapes.ts'
import type { Transport } from './transport.ts'

interface Existing {
  id: number
}

export interface ComplexInput {
  lead: LeadInput
  /** A new one, or one that is there. */
  contact?: ContactInput | Existing
  company?: CompanyInput | Existing
}

export interface ComplexAnswer {
  id: number
  contact_id: number | null
  company_id: number | null
  /** amo's own control of duplicates has put the contact into another one. */
  merged: boolean
}

export interface Leads extends Entities<Lead, 'contacts' | 'catalog_elements', LinkedLeadInput, LeadChange> {
  /** A deal with its contact and company in one request: all of them or nothing. */
  createComplex: (input: ComplexInput, options?: WriteOptions) => Promise<ComplexAnswer>
}

const COMPLEX = 'POST /api/v4/leads/complex'
const complexAnswer = z.tuple([
  z.object({
    id: z.int().positive(),
    contact_id: z.int().nullable(),
    company_id: z.int().nullable(),
    merged: z.boolean(),
  }),
])
const existing = z.strictObject({ id: z.int().positive() })

export function createLeads(transport: Transport, directory: FieldEncoder): Leads {
  const entities = createEntities<Lead, 'contacts' | 'catalog_elements', LinkedLeadInput, LeadChange>(
    transport,
    directory,
    {
      type: 'leads',
      operations: {
        list: 'GET /api/v4/leads',
        get: 'GET /api/v4/leads/{id}',
        add: 'POST /api/v4/leads',
        edit: 'PATCH /api/v4/leads/{id}',
      },
      shape: leadShape,
      newShape: linkedLeadInput,
      changeShape: leadChange,
    },
  )

  return {
    ...entities,
    async createComplex({ lead, contact, company }, options) {
      const draft = new Draft(COMPLEX, options)
      const contacts =
        contact &&
        ('id' in contact
          ? draft.read(existing, contact, 'contact.')
          : await draft.entity(directory, 'contacts', draft.read(contactInput, contact, 'contact.'), 'contact.'))
      const companies =
        company &&
        ('id' in company
          ? draft.read(existing, company, 'company.')
          : await draft.entity(directory, 'companies', draft.read(companyInput, company, 'company.'), 'company.'))
      const body = await draft.entity(directory, 'leads', draft.read(leadInput, lead, 'lead.'), 'lead.', {
        ...(contacts && { contacts: [contacts] }),
        ...(companies && { companies: [companies] }),
      })
      draft.finish()
      const [made] = readBody(complexAnswer, COMPLEX, await transport.send(COMPLEX, { body: [body] }))
      return made
    },
  }
}
