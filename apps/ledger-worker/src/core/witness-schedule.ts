export interface WitnessSchedule {
  readonly hour: number;
  // IANA zone the hour is read in
  readonly timeZone: string;
}

const MS_PER_SECOND = 1000;

// the first schedule.hour:00 in schedule.timeZone strictly after now
export function nextWitnessAt(now: number, schedule: WitnessSchedule): number {
  const format = zonedFormat(schedule.timeZone);
  const wall = new Date(now + offsetAt(format, now));
  const year = wall.getUTCFullYear();
  const month = wall.getUTCMonth();
  const day = wall.getUTCDate();
  const today = zonedInstant(format, Date.UTC(year, month, day, schedule.hour));
  if (today > now) return today;
  return zonedInstant(format, Date.UTC(year, month, day + 1, schedule.hour));
}

// throws RangeError for an unknown zone
export function zonedFormat(timeZone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  });
}

// zone wall clock read as UTC, minus the instant
function offsetAt(format: Intl.DateTimeFormat, at: number): number {
  const parts = new Map(
    format.formatToParts(at).map(({ type, value }) => [type, Number(value)]),
  );
  const part = (type: Intl.DateTimeFormatPartTypes): number =>
    parts.get(type) ?? 0;
  const wall = Date.UTC(
    part("year"),
    part("month") - 1,
    part("day"),
    part("hour"),
    part("minute"),
    part("second"),
  );
  return wall - Math.floor(at / MS_PER_SECOND) * MS_PER_SECOND;
}

// second pass takes the offset in force at the result, so a DST change before it is honored
function zonedInstant(format: Intl.DateTimeFormat, wall: number): number {
  return wall - offsetAt(format, wall - offsetAt(format, wall));
}
