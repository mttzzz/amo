#!/usr/bin/env bun
// `amo fields <file.ts> [--check]`, see docs/fields-file.md. Exit codes: 0 done or nothing broken, 1 `--check` has found
// what breaks code that uses the file, 2 nothing could be said.

import { realpath, rename, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

import { createAmo } from '../client.ts'
import { compare } from './compare.ts'
import { render, type Written } from './file.ts'
import { readSetup } from './setup.ts'

const USAGE = 'usage: amo fields <file.ts> [--check], with AMO_ORIGIN and AMO_KEY in the environment'

const say = (...lines: string[]): boolean => process.stdout.write(`${lines.join('\n')}\n`)

/* Never as arguments: those show in `ps`. */
function clientOfEnvironment() {
  const { AMO_ORIGIN: origin, AMO_KEY: key } = process.env
  if (!origin || !key) throw new Error(USAGE)
  /* The value is not repeated: somebody may have put the key in the place of the address. */
  if (!URL.canParse(origin) || new URL(origin).origin !== origin)
    throw new Error('AMO_ORIGIN must be the bare address of the account, like https://example.amocrm.ru')
  /* Writes stay off. */
  return createAmo({ origin, tokens: { get: () => key } })
}

async function load(path: string): Promise<Written> {
  /* The project's own file, named when run: no static import can name it. */
  const { FIELDS, CATALOGS, PIPELINES }: Partial<Written> = await import(pathToFileURL(resolve(path)).href)
  if (!FIELDS || !CATALOGS || !PIPELINES) throw new Error(`${path} was not written by amo fields`)
  return { FIELDS, CATALOGS, PIPELINES }
}

/** Beside the file first, then in its place: a write that fails half way, on a full disk say, leaves the file as it was.
 *  A link stays a link, and what it names gets the text. */
async function replace(path: string, text: string): Promise<void> {
  const target = await realpath(path).catch(() => path)
  const beside = `${target}.${process.pid}.tmp`
  try {
    await writeFile(beside, text)
    await rename(beside, target)
  } finally {
    await rm(beside, { force: true })
  }
}

async function check(path: string): Promise<number> {
  const amo = clientOfEnvironment()
  const written = await load(path)
  const { broken, told } = compare(written, await readSetup(amo))
  if (broken.length === 0 && told.length === 0) {
    say(`${path}: nothing differs`)
    return 0
  }
  for (const [title, lines] of [
    ['Breaks code that uses the file:', broken],
    ['Changed, the written ids still work:', told],
  ] as const) {
    if (lines.length > 0) say(title, ...lines.map((line) => `  ${line}`))
  }
  say(`To write it anew: amo fields ${path}`)
  return broken.length ? 1 : 0
}

async function run(): Promise<number> {
  const { values, positionals } = parseArgs({ options: { check: { type: 'boolean' } }, allowPositionals: true })
  const [command, path, ...more] = positionals
  if (command !== 'fields' || path === undefined || more.length > 0) throw new Error(USAGE)
  if (values.check) return check(path)
  /* Written only once all of it has been read: a failure leaves the file as it was. */
  await replace(path, render(await readSetup(clientOfEnvironment())))
  say(`${path} is written`)
  return 0
}

try {
  process.exitCode = await run()
} catch (error) {
  /* An error of amo names the method and the code, never the key. */
  process.stderr.write(`amo fields: ${error instanceof Error ? error.message : String(error)}\n`)
  /* The other questions may still be waiting for a silent amo. */
  process.exit(2)
}
