/* A MOMENT AS THE PAGE WRITES IT: `31.12.2026 17:30`, in the date format and the time zone of the account. */

/* The letters of PHP that amo's formats are made of. */
const LETTERS: Readonly<Record<string, string>> = {
  d: String.raw`(?<day>\d{1,2})`,
  j: String.raw`(?<day>\d{1,2})`,
  m: String.raw`(?<month>\d{1,2})`,
  n: String.raw`(?<month>\d{1,2})`,
  Y: String.raw`(?<year>\d{4})`,
  H: String.raw`(?<hour>\d{1,2})`,
  G: String.raw`(?<hour>\d{1,2})`,
  h: String.raw`(?<hour>\d{1,2})`,
  g: String.raw`(?<hour>\d{1,2})`,
  i: String.raw`(?<minute>\d{2})`,
  s: String.raw`(?<second>\d{2})`,
  a: '(?<half>[AaPp][Mm])',
  A: '(?<half>[AaPp][Mm])',
}

/** Reads a moment of this format in this zone into seconds; `null`: it is not written so. */
export function momentReader(pattern: string, zone: string): (text: string) => number | null {
  const source = pattern.replaceAll(
    /./gu,
    (letter) => LETTERS[letter] ?? letter.replace(/[.*+?^${}()|[\]\\]/u, String.raw`\$&`),
  )
  const form = new RegExp(`^${source}$`, 'u')
  const clock = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  })

  /* How far the zone's clock is ahead of UTC at this moment, milliseconds. */
  function ahead(moment: number): number {
    const parts = Object.fromEntries(clock.formatToParts(moment).map(({ type, value }) => [type, Number(value)]))
    const { year = 0, month = 1, day = 1, hour = 0, minute = 0, second = 0 } = parts
    return Date.UTC(year, month - 1, day, hour, minute, second) - moment
  }

  return (text) => {
    const groups = form.exec(text)?.groups
    if (!groups) return null
    const { year, month, day, hour = '0', minute = '0', second = '0', half } = groups
    if (year === undefined || month === undefined || day === undefined) return null
    const hours = half === undefined ? Number(hour) : (Number(hour) % 12) + (half.toLowerCase() === 'pm' ? 12 : 0)
    const wall = Date.UTC(Number(year), Number(month) - 1, Number(day), hours, Number(minute), Number(second))
    /* Twice: the offset of the moment sought may differ from that of the same hour in UTC. */
    return (wall - ahead(wall - ahead(wall))) / 1000
  }
}
