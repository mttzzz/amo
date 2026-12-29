// What a project's tests do with the test server, compiled against `types/` alone with the types of Node
// (test/types.test.ts).

import { startAmo } from '@mttzzz/amo/test'

export async function originOfFresh(): Promise<string> {
  const amo = await startAmo()
  await amo.close()
  return amo.origin
}
