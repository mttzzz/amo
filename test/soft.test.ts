import { expect, test } from 'bun:test'

import type { Amo, Page } from '../src/index.ts'
import { clientOf, json } from './support.ts'

/* HOW AN ANSWER IS READ: a key that nobody stands on refuses nothing, one that the library or a caller stands on refuses
   its element. */

/* Of no kind a key of an answer may be: no number, text, flag, object or list of objects. */
const WRONG = [['nonsense']]

/** The element without what is `WRONG` in it: what is left to be read. */
const readable = (element: object): unknown =>
  JSON.parse(JSON.stringify(element), (_, value: unknown) =>
    JSON.stringify(value) === JSON.stringify(WRONG) ? undefined : value,
  )

const card = {
  id: 1,
  name: 'Name',
  responsible_user_id: 2,
  created_at: 100,
  updated_at: 100,
  group_id: WRONG,
  account_id: WRONG,
  is_deleted: WRONG,
  _links: WRONG,
  custom_fields_values: [
    {
      field_id: 3,
      values: [{ value: 'x', catalog_id: WRONG, catalog_element_id: WRONG }],
      is_masked: WRONG,
      is_computed: WRONG,
    },
  ],
}
const embedded = {
  tags: [{ id: 4, name: 'tag', color: WRONG }],
  catalog_elements: [{ id: 5, metadata: WRONG, account_id: WRONG }],
}

const KINDS: {
  what: string
  list: string
  pages: (amo: Amo) => AsyncIterable<Page<unknown>>
  element: object
  /** Nonsense in a key that is stood on. */
  broken: object
}[] = [
  {
    what: 'a deal',
    list: 'leads',
    pages: (amo) => amo.leads.pages(),
    element: {
      ...card,
      pipeline_id: 6,
      status_id: 7,
      price: 8,
      price_with_minor_units: WRONG,
      score: WRONG,
      labor_cost: WRONG,
      is_price_computed: WRONG,
      _embedded: { ...embedded, loss_reason: [{ id: 9, name: WRONG }] },
    },
    broken: { price: WRONG },
  },
  {
    what: 'a contact',
    list: 'contacts',
    pages: (amo) => amo.contacts.pages(),
    element: { ...card, first_name: 'Name', is_unsorted: WRONG, _embedded: embedded },
    broken: { first_name: WRONG },
  },
  {
    what: 'a task',
    list: 'tasks',
    pages: (amo) => amo.tasks.pages(),
    element: {
      id: 1,
      text: 'Call',
      responsible_user_id: 2,
      is_completed: false,
      complete_till: 200,
      created_at: 100,
      updated_at: 100,
      group_id: WRONG,
      account_id: WRONG,
      _links: WRONG,
    },
    broken: { complete_till: WRONG },
  },
  {
    what: 'a person',
    list: 'users',
    pages: (amo) => amo.users.pages(),
    element: {
      id: 1,
      name: 'Name',
      _links: WRONG,
      uuid: WRONG,
      amojo_id: WRONG,
      user_rank: WRONG,
      phone_number: WRONG,
      rights: {
        is_admin: true,
        is_active: true,
        leads: WRONG,
        contacts: WRONG,
        companies: WRONG,
        tasks: WRONG,
        mail_access: WRONG,
        catalog_access: WRONG,
        files_access: WRONG,
        status_rights: WRONG,
        catalog_rights: WRONG,
        oper_day_reports_view_access: WRONG,
        oper_day_user_tracking: WRONG,
      },
    },
    broken: { rights: { is_admin: WRONG, is_active: true } },
  },
  {
    what: 'an event',
    list: 'events',
    pages: (amo) => amo.events.pages(),
    element: {
      id: '01',
      type: 'sale_field_changed',
      entity_id: 2,
      entity_type: 'lead',
      created_by: 0,
      created_at: 100,
      account_id: WRONG,
      name: WRONG,
      entity_type_name: WRONG,
      oauth_client_uuid: WRONG,
      _links: WRONG,
      value_before: [{ sale_field_value: { sale: 1, sale_with_minor_units: WRONG } }],
      value_after: [{ custom_field_value: { field_id: 3, field_type: 1, text: 'x', is_masked: WRONG } }],
      _embedded: { entity: { id: 2, name: WRONG, is_deleted: WRONG, is_unsorted: WRONG, _links: WRONG } },
    },
    broken: { created_at: WRONG },
  },
]

test.each(KINDS)(
  '$what is read whatever stands in the keys nobody stands on, and rejected for one that is stood on',
  async ({ list, pages, element, broken }) => {
    const bad = { ...element, ...broken }
    const amo = clientOf({ fetch: async () => json({ _embedded: { [list]: [element, bad] } }) })
    const items: unknown[] = []
    const rejected: unknown[] = []
    for await (const page of pages(amo)) {
      items.push(...page.items)
      rejected.push(...page.rejected)
    }
    expect(items).toEqual([readable(element)])
    expect(rejected).toHaveLength(1)
  },
)
