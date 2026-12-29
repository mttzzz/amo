// What amo's page addresses have in common.

import { isObject, type Reply } from './reply.ts'

/** Unlike the API, these addresses answer `application/json`, a refusal too. */
export const answer = (json: unknown, status = 200): Reply => ({ status, type: 'application/json', json })

/** amo is PHP: a map with nothing in it is written `[]`. */
export const phpMap = (map: object) => (Object.keys(map).length > 0 ? map : [])

/** The value deep in a body, if there is one. */
export const at = (value: unknown, ...keys: string[]): unknown =>
  keys.reduce<unknown>((node, key) => (isObject(node) ? node[key] : undefined), value)

export const listOf = (value: unknown): unknown[] => (value === undefined ? [] : Array.isArray(value) ? value : [value])
