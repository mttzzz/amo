import { afterEach, expect, test } from 'bun:test'

import { createPrivate } from '../src/private/index.ts'
import { type AmoServer, startAmo, type StartOptions } from '../src/test/index.ts'
import { clientOf, refusalOf } from './support.ts'

/* THE PAGE'S WAYS TO SET AN ACCOUNT UP: departments, kinds of tasks, the archive of pipelines, the look of the card. */

const servers: AmoServer[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

async function start(seed: StartOptions = {}) {
  const server = await startAmo(seed)
  servers.push(server)
  const amo = clientOf({ fetch: server.fetch })
  return { server, amo, own: createPrivate(amo) }
}

const TWO_PIPELINES: StartOptions = {
  pipelines: [
    { id: 1, name: 'Sales', is_main: true, _embedded: { statuses: [{ id: 11, name: 'New' }] } },
    { id: 2, name: 'Spare', _embedded: { statuses: [{ id: 21, name: 'Only' }] } },
  ],
}

test('a department is added, renamed and removed; a refusal behind a 200 is not taken for done', async () => {
  const { amo, own } = await start()
  const made = await own.departments.add('Sellers')
  await own.departments.rename(made.id, 'Buyers')
  const account = await amo.account.get({ with: ['users_groups'] })
  expect(account._embedded?.users_groups?.at(-1)).toMatchObject({ id: made.id, name: 'Buyers' })
  expect((await refusalOf(own.departments.rename(made.id + 100, 'Nobody'))).kind).toBe('not_found')
  /* amo would cut it at 32 characters and say nothing. */
  expect((await refusalOf(own.departments.add('n'.repeat(33)))).kind).toBe('invalid')
  expect(await own.departments.remove(made.id)).toBeTrue()
  expect(await own.departments.remove(made.id)).toBeFalse()
})

test('a kind of task of one’s own is added and removed', async () => {
  const { amo, own } = await start()
  const kind = await own.taskTypes.add({ name: 'Visit', color: '#ff8f92' })
  const names = async () =>
    (await amo.account.get({ with: ['task_types'] }))._embedded?.task_types?.map((type) => type.name)
  expect(await names()).toContain('Visit')
  expect((await refusalOf(own.taskTypes.add({ name: 'Visit', icon_id: 999 }))).kind).toBe('invalid')
  expect((await refusalOf(own.taskTypes.add({ name: 'n'.repeat(17) }))).kind).toBe('invalid')
  await own.taskTypes.remove([kind])
  expect(await names()).not.toContain('Visit')
  await own.taskTypes.remove([kind])
})

test('a pipeline goes into the archive and back, and the dictionary knows it at once', async () => {
  const { amo, own } = await start(TWO_PIPELINES)
  const archived = async () => (await amo.directory.pipelines()).find((pipeline) => pipeline.id === 2)?.is_archive
  expect(await archived()).toBeFalse()
  await own.pipelines.archive(2)
  expect(await archived()).toBeTrue()
  await own.pipelines.restore(2)
  expect(await archived()).toBeFalse()
  expect((await refusalOf(own.pipelines.archive(1))).kind).toBe('unknown_outcome')
  expect((await refusalOf(own.pipelines.archive(3))).kind).toBe('not_found')
})

test('the card’s look is read and written; a pipeline that is not there has none', async () => {
  const { own } = await start(TWO_PIPELINES)
  expect(await own.cardLook.get(3)).toBeNull()
  expect((await own.cardLook.get(2))?.positions).toHaveLength(7)
  const look = {
    show_avatar: true,
    show_last_message: false,
    positions: [{ entity_type: 2 as const, field_name: 501 }, null, { entity_type: 1 as const, field_name: 'name' }],
  }
  await own.cardLook.set(2, look)
  const kept = await own.cardLook.get(2)
  expect(kept?.positions.slice(0, 4)).toEqual([
    { entity_type: 2, field_name: '501' },
    null,
    { entity_type: 1, field_name: 'name' },
    null,
  ])
  expect((await own.cardLook.get(1))?.show_avatar).toBeFalse()
  await own.cardLook.set(2, look, { applyForAll: true })
  expect((await own.cardLook.get(1))?.show_avatar).toBeTrue()
  expect((await refusalOf(own.cardLook.set(3, look))).kind).toBe('not_found')
})
