import { afterEach, expect, test } from 'bun:test'

import type { AmoOptions } from '../src/index.ts'
import { type AmoServer, startAmo, type StartOptions } from '../src/test/index.ts'
import { clientOf, refusalOf } from './support.ts'

/* HOW AN ACCOUNT IS SET UP: fields and groups, pipelines, stages, reasons of loss, people, widgets and the account
   itself, against the server that misleads as amo does. */

const servers: AmoServer[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

async function start(seed: StartOptions = {}, options: Partial<AmoOptions> = {}) {
  const server = await startAmo(seed)
  servers.push(server)
  return { server, amo: clientOf({ fetch: server.fetch, ...options }) }
}

const TWO_PIPELINES: StartOptions = {
  pipelines: [
    {
      id: 1,
      name: 'Sales',
      is_main: true,
      _embedded: {
        statuses: [
          { id: 11, name: 'New', color: '#fffeb2' },
          { id: 12, name: 'Talk', color: '#98cbff' },
        ],
      },
    },
    { id: 2, name: 'Spare', _embedded: { statuses: [{ id: 21, name: 'Only' }] } },
  ],
  leads: [{ id: 10, pipeline_id: 1, status_id: 12 }],
}

test('a field made a moment ago is known to the next write', async () => {
  const { server, amo } = await start({
    leads: [{ id: 10 }],
    fields: { leads: [{ id: 501, type: 'text', name: 'Note' }] },
  })
  await amo.leads.update(10, { fields: { 501: 'warm' } })
  const made = await amo.fields('leads').create({ name: 'Origin', type: 'text' })
  await amo.leads.update(10, { fields: { [made.id]: 'x' } })
  const kept = server.world.leads.get(10)?.custom_fields_values?.map((value) => value.field_id)
  expect(kept?.toSorted((a, b) => a - b)).toEqual([501, made.id])
})

test('options named by their text keep their ids, and so does what was chosen', async () => {
  const { server, amo } = await start({
    fields: {
      leads: [
        {
          id: 501,
          type: 'select',
          name: 'Source',
          enums: [
            { id: 1, value: 'Site' },
            { id: 2, value: 'Call' },
          ],
        },
      ],
    },
    leads: [{ id: 10, custom_fields_values: [{ field_id: 501, values: [{ enum_id: 2 }] }] }],
  })
  const changed = await amo.fields('leads').update(501, { enums: [{ value: 'Call' }, { value: 'Mail' }] })
  expect(changed?.enums?.map((option) => [option.id, option.value])).toEqual([
    [2, 'Call'],
    [expect.any(Number), 'Mail'],
  ])
  expect(server.world.leads.get(10)?.custom_fields_values?.[0]?.values).toMatchObject([{ enum_id: 2 }])
})

test('a change of several fields writes those that are there and names the one that is not', async () => {
  const { server, amo } = await start({ fields: { leads: [{ id: 501, type: 'text', name: 'A' }] } })
  const told = await amo.fields('leads').updateMany([
    { id: 999, name: 'Gone' },
    { id: 501, name: 'B' },
  ])
  expect(told.map((one) => one.outcome)).toEqual(['missing', 'written'])
  expect(server.world.fields.leads.find((field) => field.id === 501)?.name).toBe('B')
})

test('more new options than amo writes in time are refused before anything is sent', async () => {
  const { server, amo } = await start()
  const enums = Array.from({ length: 1001 }, (_, index) => ({ value: `v${index}` }))
  const refusal = await refusalOf(amo.fields('leads').create({ name: 'Many', type: 'select', enums }))
  expect(refusal.faults).toEqual([{ path: 'enums', code: 'too_many', max: 1000 }])
  expect(server.requests).toHaveLength(0)
})

test('the fields of a group stand in the order named, and go back to the usual one with it', async () => {
  const { amo } = await start({
    fields: {
      leads: [
        { id: 501, type: 'text', name: 'A' },
        { id: 502, type: 'text', name: 'B' },
      ],
    },
  })
  const fields = amo.fields('leads')
  const group = await fields.groups.create({ name: 'Extra' })
  await fields.groups.update(group.id, { fields: [502, 501] })
  expect((await fields.groups.get(group.id))?.fields).toEqual([502, 501])
  expect((await fields.get(501))?.group_id).toBe(group.id)
  expect((await refusalOf(fields.groups.update(group.id, { fields: [999] }))).faults[0]?.code).toBe('unknown_field')
  expect(await fields.groups.remove(group.id)).toBeTrue()
  expect((await fields.get(501))?.group_id).not.toBe(group.id)
  expect(await fields.groups.remove(group.id)).toBeFalse()
})

test('a stage changed by its name keeps its colour and place', async () => {
  const { amo } = await start(TWO_PIPELINES)
  const before = await amo.pipelines.stages(1).get(12)
  const after = await amo.pipelines.stages(1).update(12, { name: 'Talked' })
  expect(after).toMatchObject({ name: 'Talked', color: before!.color, sort: before!.sort })
  expect((await amo.directory.stage(1, 12))?.name).toBe('Talked')
})

test('a pipeline with deals is not removed, and the deals of a removed stage move without a word', async () => {
  const { server, amo } = await start(TWO_PIPELINES)
  expect((await refusalOf(amo.pipelines.remove(1))).kind).toBe('invalid')
  expect(await amo.pipelines.stages(1).remove(12)).toBeTrue()
  expect(server.world.leads.get(10)?.status_id).not.toBe(12)
  expect(await amo.pipelines.stages(1).remove(12)).toBeFalse()
  expect(await amo.pipelines.remove(2)).toBeTrue()
  expect((await amo.directory.pipelines()).map((pipeline) => pipeline.id)).toEqual([1])
})

test('a change of a reason of loss that names only its place keeps the name', async () => {
  const { amo } = await start()
  const made = await amo.lossReasons.create({ name: 'Dear' })
  expect(await amo.lossReasons.update(made.id, { sort: 5 })).toMatchObject({ name: 'Dear', sort: 5 })
  expect(await amo.lossReasons.remove(made.id)).toBeTrue()
  expect(await amo.lossReasons.get(made.id)).toBeNull()
})

test('people asked with their roles come fifty to a page, all of them', async () => {
  const { amo } = await start({ users: Array.from({ length: 60 }, (_, index) => ({ id: index + 1 })) })
  const sizes: number[] = []
  for await (const page of amo.users.pages({ with: ['role', 'group'] })) sizes.push(page.items.length)
  expect(sizes).toEqual([50, 10])
})

test('a change of a role replaces the rights of what is named and keeps the rest', async () => {
  const { amo, server } = await start()
  const own = { view: 'A', edit: 'A', add: 'A', delete: 'D', export: 'D' } as const
  const role = await amo.roles.create({
    name: 'Seller',
    rights: {
      leads: own,
      contacts: own,
      companies: own,
      tasks: { edit: 'A', delete: 'A' },
      mail_access: false,
      catalog_access: false,
    },
  })
  await amo.roles.update(role.id, { rights: { leads: { ...own, delete: 'M' } } })
  expect((await amo.roles.get(role.id))?.rights).toMatchObject({ leads: { delete: 'M' }, contacts: own })
  const has = async () => (await amo.roles.all({ with: ['users'] })).map(({ _embedded }) => _embedded?.users)
  expect(await has()).toEqual([[]])
  /* amo gives whoever has the role with his name and mail; his id is what stands for him. */
  server.world.users.values().next().value!.rights.role_id = role.id
  expect(await has()).toEqual([[[...server.world.users.keys()][0]!]])
  expect(await amo.roles.remove(role.id)).toBeTrue()
  expect(await amo.roles.remove(role.id)).toBeFalse()
})

test('a widget takes only the settings it names; the uninstall of one not installed is no fault', async () => {
  const { amo } = await start({
    widgets: [{ code: 'mail', settings_template: [{ key: 'apikey', name: 'Key', type: 'text', is_required: true }] }],
  })
  expect((await refusalOf(amo.widgets.install('mail', { apikey: 'k', other: 1 }))).kind).toBe('invalid')
  expect((await refusalOf(amo.widgets.install('mail'))).kind).toBe('invalid')
  expect((await amo.widgets.install('mail', { apikey: 'k' })).is_active_in_account).toBeTrue()
  expect(await amo.widgets.uninstall('mail')).toBeTrue()
  expect(await amo.widgets.uninstall('mail')).toBeTrue()
  expect(await amo.widgets.uninstall('nobody')).toBeFalse()
  expect(await amo.widgets.get('nobody')).toBeNull()
})

test('the account comes with what is asked of it, and a part amo does not know is never sent', async () => {
  const { server, amo } = await start()
  const account = await amo.account.get({ with: ['task_types', 'users_groups', 'is_api_filter_enabled'] })
  expect(account._embedded?.task_types?.length).toBeGreaterThan(0)
  expect(account._embedded?.users_groups).toMatchObject([{ id: 0 }])
  expect(account.is_api_filter_enabled).toBeFalse()
  const sent = server.requests.length
  // @ts-expect-error: amo refuses the whole question for one value it does not know
  expect((await refusalOf(amo.account.get({ with: ['helpbot'] }))).kind).toBe('invalid')
  expect(server.requests.length).toBe(sent)
})
