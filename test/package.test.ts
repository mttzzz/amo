// What a project installs is the packed package: documents that point at each other have to be in it.

import { expect, test } from 'bun:test'
import { join, posix } from 'node:path'

const ROOT = join(import.meta.dir, '..')

test('every document a packed document points at is packed too', async () => {
  const listing = Bun.spawnSync(['bun', 'pm', 'pack', '--dry-run'], { cwd: ROOT }).stdout.toString()
  const packed = new Set([...listing.matchAll(/^packed \S+ (?<path>.+)$/gmu)].map((line) => line.groups!.path!.trim()))
  expect(packed).toContain('README.md')
  const dead: string[] = []
  for (const from of [...packed].filter((path) => path.endsWith('.md'))) {
    const text = await Bun.file(join(ROOT, from)).text()
    for (const link of text.matchAll(/\]\((?!https?:)(?<target>[^)#]+)/gu)) {
      const { target } = link.groups as { target: string }
      if (!packed.has(posix.join(posix.dirname(from), target))) dead.push(`${from}: ${target}`)
    }
  }
  expect(dead).toEqual([])
})
