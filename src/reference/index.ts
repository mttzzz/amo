import type { Reference } from './types.ts'

export { METHODS } from './methods.ts'
export { RUSSIAN_METHODS } from './russian.ts'
export type { Reference }

export type Operation = keyof Reference

export type Answer<O extends Operation> = Reference[O]['answer']
