import { afterEach, expect, test } from 'bun:test'

import {
  type AmoError,
  createAmo,
  createBudget,
  dayOf,
  emailsOf,
  fieldValue,
  fieldValues,
  phonesOf,
  startOfDay,
} from '../src/index.ts'
import { type AmoServer, startAmo } from '../src/test/index.ts'

/* VALUES OF FIELDS: whatever amo would bend, drop or refuse is told before the request. */

const servers: AmoServer[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

const options = [
  { id: 11, value: 'Red' },
  { id: 12, value: 'Green' },
]
async function start(timezone = 'Europe/Moscow') {
  const server = await startAmo({
    leads: [{ id: 1001, name: 'First' }],
    contacts: [{ id: 5, name: 'Known' }],
    account: { datetime_settings: { timezone } },
    fields: {
      leads: [
        { id: 501, type: 'text', name: 'Text', code: 'TEXT' },
        { id: 502, type: 'numeric', name: 'Number' },
        { id: 503, type: 'checkbox', name: 'Tick' },
        { id: 504, type: 'date', name: 'Day' },
        { id: 505, type: 'date_time', name: 'Moment' },
        { id: 506, type: 'select', name: 'One', enums: options },
        {
          id: 507,
          type: 'multiselect',
          name: 'Many',
          enums: [
            { id: 21, value: 'Red' },
            { id: 22, value: 'Green' },
          ],
        },
        { id: 508, type: 'url', name: 'Link' },
        { id: 509, type: 'textarea', name: 'Long' },
        { id: 510, type: 'legal_entity', name: 'Firm' },
      ],
    },
  })
  servers.push(server)
  const amo = createAmo({
    origin: 'https://example.amocrm.ru',
    tokens: { get: () => 'key' },
    budget: createBudget({ perSecond: 1000 }),
    fetch: server.fetch,
    writes: 'on',
  })
  return { server, amo }
}

test('every kind of value arrives as it was meant, and null clears it', async () => {
  const { amo } = await start()
  const at = new Date('2026-12-31T10:30:00Z')
  await amo.leads.update(1001, {
    fields: {
      TEXT: 'hello',
      502: '12.50',
      503: true,
      504: '2026-12-31',
      505: at,
      506: 'Green',
      507: ['Red', { enum_id: 22 }],
      508: 'https://example.com/?a=1&b=2',
      510: [{ value: { name: 'Example Ltd' } }],
    },
  })
  const lead = await amo.leads.get(1001)
  if (!lead) throw new Error('the deal is gone')
  expect(fieldValue(lead, 'TEXT')).toBe('hello')
  expect(fieldValue(lead, '501')).toBe('hello')
  expect(Number(fieldValue(lead, 502))).toBe(12.5)
  expect(fieldValue(lead, 503)).toBe(true)
  expect(dayOf(Number(fieldValue(lead, 504)))).toBe('2026-12-31')
  expect(fieldValue(lead, 505)).toBe(at.getTime() / 1000)
  expect(fieldValue(lead, 506)).toBe('Green')
  expect(fieldValues(lead, 507)).toEqual(['Red', 'Green'])
  expect(fieldValue(lead, 508)).toBe('https://example.com/?a=1&b=2')
  expect(fieldValue(lead, 510)).toMatchObject({ name: 'Example Ltd' })

  await amo.leads.update(1001, { fields: { 501: null, 502: null, 504: null, 507: null } })
  const cleared = await amo.leads.get(1001)
  if (!cleared) throw new Error('the deal is gone')
  for (const id of [501, 502, 504, 507]) expect(fieldValues(cleared, id)).toEqual([])
  expect(fieldValue(cleared, 506)).toBe('Green')
})

test.each(['Pacific/Honolulu', 'America/New_York', 'Europe/Minsk', 'Asia/Kamchatka', 'Pacific/Auckland'])(
  'a day stays the same day in an account of %s',
  async (timezone) => {
    const { amo } = await start(timezone)
    for (const day of ['2026-12-31', '2026-06-30']) {
      await amo.leads.update(1001, { fields: { 504: day } })
      const lead = await amo.leads.get(1001)
      expect(dayOf(Number(lead && fieldValue(lead, 504)))).toBe(day)
    }
  },
)

test('every fault is named at once and nothing is sent', async () => {
  const { amo, server } = await start()
  const wrong = amo.leads.update(1001, {
    fields: {
      999: 'x',
      501: '',
      TEXT: 'twice',
      502: '12,5',
      503: 'yes',
      504: '31.12.2026',
      505: '2026-12-31',
      506: 'red',
      507: ['Red', 'Blue'],
      508: 'a'.repeat(2001),
      509: [],
      510: 'Example Ltd',
    },
  })
  const error: AmoError = await wrong.then(
    () => Promise.reject(new Error('it was taken')),
    (reason: AmoError) => reason,
  )
  expect(error.kind).toBe('invalid')
  expect(Object.fromEntries(error.faults.map(({ path, code }) => [path.replace('fields.', ''), code]))).toEqual({
    501: 'empty',
    502: 'wrong_kind',
    503: 'wrong_kind',
    504: 'wrong_kind',
    505: 'wrong_kind',
    506: 'no_such_option',
    507: 'no_such_option',
    508: 'too_long',
    509: 'wrong_kind',
    510: 'wrong_kind',
    999: 'unknown_field',
  })
  expect(server.requests.filter(({ method }) => method === 'PATCH')).toEqual([])
})

test('nothing is bent on its way: no day that is not, no rounded number, nothing left over of an emoji', async () => {
  const { amo, server } = await start()
  const { problems } = await amo.directory.check('leads', {
    501: Number.NaN,
    502: Number.NaN,
    505: '2026-02-30T10:00:00+03:00',
    507: [],
  })
  expect(problems.map(({ code }) => code)).toEqual(['wrong_kind', 'wrong_kind', 'wrong_kind', 'empty'])
  /* JavaScript reads it as sixteen, amo does not. */
  expect((await amo.directory.check('leads', { 502: '0x10' })).problems).toMatchObject([{ code: 'wrong_kind' }])
  await amo.leads.update(1001, { fields: { 501: '🛠️ two 👨‍👩‍👧', 502: '12345678901234567890' } })
  expect(server.requests.at(-1)?.body).toEqual({
    custom_fields_values: [
      { field_id: 501, values: [{ value: ' two ' }] },
      { field_id: 502, values: [{ value: '12345678901234567890' }] },
    ],
  })
  const { accepted } = await amo.directory.check('leads', { 501: 'я'.repeat(300) }, { cut: true })
  expect(accepted).toEqual({ 501: 'я'.repeat(256) })
})

test.each([
  ['2026-12-01', 'Europe/Moscow', '2026-11-30T21:00:00Z'],
  /* Summer time begins on 29 March at 02:00 and ends on 25 October at 03:00. */
  ['2026-03-29', 'Europe/Berlin', '2026-03-28T23:00:00Z'],
  ['2026-03-30', 'Europe/Berlin', '2026-03-29T22:00:00Z'],
  ['2026-10-25', 'Europe/Berlin', '2026-10-24T22:00:00Z'],
  ['2026-10-26', 'Europe/Berlin', '2026-10-25T23:00:00Z'],
  /* Clocks moved at midnight: the day begins at 01:00, or midnight comes twice and the first one counts. */
  ['2026-03-08', 'America/Havana', '2026-03-08T05:00:00Z'],
  ['2026-11-01', 'America/Havana', '2026-11-01T04:00:00Z'],
  ['2026-09-06', 'America/Santiago', '2026-09-06T04:00:00Z'],
  ['2026-04-05', 'America/Santiago', '2026-04-05T04:00:00Z'],
])('%s begins in %s at %s', (day, zone, at) => {
  expect(startOfDay(day, zone)).toBe(Date.parse(at) / 1000)
})

test('a day that there is not has no beginning', () => {
  for (const day of ['2026-02-30', '2026-13-01', '1.12.2026']) expect(() => startOfDay(day, 'UTC')).toThrow(RangeError)
})

test('a day that does not exist is no day', async () => {
  const { amo } = await start()
  const { problems } = await amo.directory.check('leads', { 504: '2026-02-30' })
  expect(problems).toMatchObject([{ field: '504', code: 'wrong_kind' }])
})

test('one field named by its id and by its code is a fault', async () => {
  const { amo } = await start()
  const { problems } = await amo.directory.check('leads', { 501: 'a', TEXT: 'b' })
  expect(problems).toMatchObject([{ field: 'TEXT', code: 'twice' }])
})

test('a text is cut only when the caller says so', async () => {
  const { amo } = await start()
  const long = 'я'.repeat(300)
  const { problems } = await amo.directory.check('leads', { 501: long })
  expect(problems).toMatchObject([{ field: '501', code: 'too_long', max: 256 }])
  await amo.leads.update(1001, { name: long, fields: { 501: long } }, { cut: true })
  const lead = await amo.leads.get(1001)
  expect(lead?.name).toBe('я'.repeat(255))
  expect(lead && fieldValue(lead, 501)).toBe('я'.repeat(256))
  await expect(amo.leads.update(1001, { name: long })).rejects.toMatchObject({
    kind: 'invalid',
    faults: [{ path: 'name', code: 'too_long', max: 255 }],
  })
})

test('check lets the good values through and names the bad ones', async () => {
  const { amo } = await start()
  const { accepted, problems } = await amo.directory.check('leads', { 501: 'good', 506: 'Blue', 999: 'x' })
  /* With the name of the field for a person, where there is such a field. */
  expect(problems.map(({ field, code, name }) => [field, code, name])).toEqual([
    ['506', 'no_such_option', 'One'],
    ['999', 'unknown_field', undefined],
  ])
  /* A write names it in the same way, by the name too where the path has a code. */
  await expect(amo.leads.update(1001, { fields: { TEXT: '', 506: 'Blue' } })).rejects.toMatchObject({
    faults: [
      { path: 'fields.506', code: 'no_such_option', name: 'One' },
      { path: 'fields.TEXT', code: 'empty', name: 'Text' },
    ],
  })
  await amo.leads.update(1001, { fields: accepted })
  const lead = await amo.leads.get(1001)
  expect(lead && fieldValue(lead, 501)).toBe('good')
})

test('phones and mails: one, several with their kinds, and all of them replaced', async () => {
  const { amo } = await start()
  const read = async () => {
    const contact = await amo.contacts.get(5)
    if (!contact) throw new Error('the contact is gone')
    return contact
  }
  await amo.contacts.update(5, { fields: { PHONE: '+375 29 000-00-01', EMAIL: 'a@example.com' } })
  expect(phonesOf(await read())).toEqual(['+375 29 000-00-01'])
  await amo.contacts.update(5, { fields: { PHONE: [{ value: '375290000002', enum_code: 'MOB' }, '375290000003'] } })
  expect(phonesOf(await read()).toSorted()).toEqual(['375290000002', '375290000003'])
  expect(emailsOf(await read())).toEqual(['a@example.com'])
  const { problems } = await amo.directory.check('contacts', { PHONE: { value: '1', enum_code: 'NOPE' } })
  expect(problems).toMatchObject([{ code: 'no_such_option' }])
  /* Nothing but blanks or emoji is no phone. */
  for (const PHONE of ['  ', '😀']) {
    expect((await amo.directory.check('contacts', { PHONE })).problems).toMatchObject([{ code: 'empty' }])
  }
})
