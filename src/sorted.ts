/** A sorted copy. `toSorted` is newer than the browsers a widget runs in. */
export function sorted<T>(items: Iterable<T>, compare?: (a: T, b: T) => number): T[] {
  const copy = [...items]
  copy.sort(compare)
  return copy
}
