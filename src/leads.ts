import { z } from 'zod'

import { readBody } from './answers.ts'
import type { Directory, FieldEncoder } from './directory.ts'
import { createEntities, type Entities, type Turns } from './entities.ts'
import { AmoError } from './errors.ts'
import type { WriteOptions } from './fields.ts'
import { type LeadListOptions, leadListOptions } from './filters.ts'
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
import { type Subscriber, subscribersOf } from './links.ts'
import { placed } from './requests.ts'
import { type Lead, leadShape } from './shapes.ts'
import type { Transport } from './transport.ts'
import { callMetadata, formMetadata } from './unsorted.ts'

interface Existing {
  id: number
}

/** The metadata of a form or a call: with it the deal goes among the incoming requests, whatever stage is named. */
export type ComplexMetadata =
  | ({ category: 'forms' } & z.input<typeof formMetadata>)
  | ({ category: 'sip' } & z.input<typeof callMetadata>)

export interface ComplexInput {
  lead: LeadInput
  /** A new one, or one that is there; **one that is not is left out without a word**, and the answer names it all the same. */
  contact?: ContactInput | Existing
  company?: CompanyInput | Existing
  metadata?: ComplexMetadata
  /** A source of this integration by its `external_id`; one amo does not know is left out without a word. */
  source?: { external_id: string | number; type?: 'widget' }
}

export interface ComplexAnswer {
  id: number
  contact_id: number | null
  company_id: number | null
  /** amo's own control of duplicates has put the request into a deal that was there. */
  merged: boolean
}

export interface Leads extends Entities<
  Lead,
  'contacts' | 'catalog_elements' | 'loss_reason' | 'source' | 'source_id' | 'is_price_modified_by_robot',
  LinkedLeadInput,
  LeadChange,
  LeadListOptions
> {
  /**
   * A deal with its contact and company in one request: all of them or nothing. Where the control of duplicates is set up
   * for the integration, amo may merge them into what is there (`merged`); not seen by ourselves. 40 custom fields at most
   * for each of the three.
   */
  createComplex: (input: ComplexInput, options?: WriteOptions) => Promise<ComplexAnswer>
  /** `createComplex` for 50 deals, in the order given. */
  createComplexMany: (inputs: readonly ComplexInput[], options?: WriteOptions) => Promise<ComplexAnswer[]>
  /** Who follows the deal. `null`: there is no such deal. */
  subscribers: (id: number) => Promise<Subscriber[] | null>
}

const COMPLEX = 'POST /api/v4/leads/complex'
const COMPLEX_AT_ONCE = 50
const FIELDS_AT_ONCE = 40
const complexAnswer = z.array(
  z.object({
    id: z.int().positive(),
    contact_id: z.int().nullable(),
    company_id: z.int().nullable(),
    merged: z.boolean(),
    /* The places in the request of what became this deal: more than one when amo's control of duplicates has merged them. */
    request_id: z.array(z.coerce.number().int()),
  }),
)
const existing = z.strictObject({ id: z.int().positive() })
/* Only the keys: each part is read by its own shape. */
const complexShape = z.strictObject({
  lead: z.unknown().optional(),
  contact: z.unknown().optional(),
  company: z.unknown().optional(),
  metadata: z.unknown().optional(),
  source: z.unknown().optional(),
})
const metadataShape = z.discriminatedUnion('category', [
  formMetadata.extend({ category: z.literal('forms') }),
  callMetadata.extend({ category: z.literal('sip') }),
])
const sourceShape = z.strictObject({
  external_id: z.union([z.string().min(1), z.int()]),
  type: z.literal('widget').optional(),
})

export function createLeads(transport: Transport, directory: Directory & FieldEncoder, turns: Turns): Leads {
  const entities = createEntities<
    Lead,
    'contacts' | 'catalog_elements' | 'loss_reason' | 'source' | 'source_id' | 'is_price_modified_by_robot',
    LinkedLeadInput,
    LeadChange,
    LeadListOptions
  >(
    transport,
    directory,
    {
      type: 'leads',
      operations: {
        list: 'GET /api/v4/leads',
        get: 'GET /api/v4/leads/{id}',
        add: 'POST /api/v4/leads',
        edit: 'PATCH /api/v4/leads/{id}',
        editMany: 'PATCH /api/v4/leads',
      },
      shape: leadShape,
      newShape: linkedLeadInput,
      changeShape: leadChange,
      options: leadListOptions,
    },
    turns,
  )

  /** One deal of a complex creation in amo's words. */
  async function complexBody(draft: Draft, input: ComplexInput, at: string) {
    draft.read(complexShape, input, at)
    const { lead, contact, company, metadata, source } = input
    const contacts =
      contact &&
      ('id' in contact
        ? draft.read(existing, contact, `${at}contact.`)
        : await draft.entity(
            directory,
            'contacts',
            draft.read(contactInput, contact, `${at}contact.`),
            `${at}contact.`,
          ))
    const companies =
      company &&
      ('id' in company
        ? draft.read(existing, company, `${at}company.`)
        : await draft.entity(
            directory,
            'companies',
            draft.read(companyInput, company, `${at}company.`),
            `${at}company.`,
          ))
    for (const [name, part] of Object.entries({ lead, contact, company })) {
      const count = part && 'fields' in part ? Object.keys(part.fields ?? {}).length : 0
      if (count > FIELDS_AT_ONCE) draft.fault(`${at}${name}.fields`, 'too_many')
    }
    return draft.entity(directory, 'leads', draft.read(leadInput, lead, `${at}lead.`), `${at}lead.`, {
      ...(contacts && { contacts: [contacts] }),
      ...(companies && { companies: [companies] }),
      ...(metadata && { metadata: draft.read(metadataShape, metadata, `${at}metadata.`) }),
      ...(source && { source: { type: 'widget', ...draft.read(sourceShape, source, `${at}source.`) } }),
    })
  }

  async function sendComplex(inputs: readonly ComplexInput[], options: WriteOptions | undefined, isOne: boolean) {
    if (inputs.length === 0) return []
    if (inputs.length > COMPLEX_AT_ONCE) {
      const faults = [{ path: '', code: 'too_many', max: COMPLEX_AT_ONCE }]
      throw new AmoError('invalid', { operation: COMPLEX, faults })
    }
    const draft = new Draft(COMPLEX, options)
    const body: object[] = []
    for (const [index, input] of inputs.entries()) {
      // oxlint-disable-next-line no-await-in-loop -- the faults are noted in the order of the input
      body.push(await complexBody(draft, input, isOne ? '' : `${index}.`))
    }
    draft.finish()
    const answer = await transport.send(COMPLEX, { body }).catch((error: unknown) => {
      throw isOne ? error : placed(error)
    })
    const made = readBody(complexAnswer, COMPLEX, answer)
    return inputs.map(({ contact, company }, index): ComplexAnswer => {
      const one = made.find(({ request_id }) => request_id.includes(index))
      if (!one) throw new AmoError('unknown_outcome', { operation: COMPLEX, status: answer.status })
      const { id, contact_id, company_id, merged } = one
      /* For several deals amo repeats the contact of one of them at those that have none or one that was there, and names no
         company that was there. What was asked for is known here; only a merged request is amo's own story. */
      const told = (asked: ContactInput | CompanyInput | Existing | undefined, said: number | null) => {
        if (merged || (asked && !('id' in asked))) return said
        return asked && 'id' in asked ? asked.id : null
      }
      return { id, merged, contact_id: told(contact, contact_id), company_id: told(company, company_id) }
    })
  }

  return {
    ...entities,
    async createComplex(input, options) {
      const [made] = await sendComplex([input], options, true)
      /* One input has one answer, or `sendComplex` has thrown. */
      if (!made) throw new AmoError('unknown_outcome', { operation: COMPLEX })
      return made
    },
    createComplexMany: (inputs, options) => sendComplex(inputs, options, false),
    subscribers: (id) => subscribersOf(transport, 'leads', id),
  }
}
