// Recognising the provider's usage limit: its text ("You've hit your session limit · resets 4:20pm (Europe/Sofia)"), and
// the reset time it gives as text or as an epoch. Only this adapter knows the provider's wording; a time it cannot read
// is no reset time, and the watcher falls back to its back-off. A limit also has a scope: the model's ("You're out of
// usage credits. Switch to another model, or manage usage credits at https://claude.ai/settings/usage…") or the
// account's, read from the rejected event's rate limit type and the text.

/** Whether `text` says the user hit a usage limit. */
export function limitText(text: string): boolean {
  return /hit your [^·]*limit|out of usage credits|requires usage credits/i.test(text);
}

const MODEL_TYPES = ['seven_day_opus', 'seven_day_sonnet', 'seven_day_overage_included'];
const ACCOUNT_TYPES = ['five_hour', 'seven_day', 'overage'];

/**
 * Whether a limit names one model or the whole account. The text wins when it names a model; otherwise the rejected
 * event's rate limit type decides, and an unknown one with plain text is left out, which holds the harness.
 */
export function limitScope(text: string, rateLimitType?: string): 'model' | 'account' | undefined {
  const named =
    /switch to another model|requires usage credits|hit your [^·]*\b(opus|sonnet|haiku|fable)\b[^·]*limit/i.test(text);
  if (named || (rateLimitType !== undefined && MODEL_TYPES.includes(rateLimitType))) return 'model';
  if (rateLimitType !== undefined && ACCOUNT_TYPES.includes(rateLimitType)) return 'account';
  return undefined;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

const RESETS = /resets\s+(?:([a-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([^)]+)\)/i;

/** The wall clock `zone` shows at `ms`, as the UTC instant that has the same digits. Throws on an unknown zone. */
function wallClock(ms: number, zone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
  }).formatToParts(new Date(ms));
  const at = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return Date.UTC(at('year'), at('month') - 1, at('day'), at('hour'), at('minute'));
}

/** The instant at which `zone` shows this wall clock. */
function instantAt(year: number, month: number, day: number, hour: number, minute: number, zone: string): number {
  const wanted = Date.UTC(year, month, day, hour, minute);
  const first = wanted - (wallClock(wanted, zone) - wanted);
  return wanted - (wallClock(first, zone) - first);
}

/**
 * How long past a reset time it still names that reset rather than the next: the text gives it to the minute, and a
 * limit read in that minute, or on a clock a little ahead, has not moved to the next day or year.
 */
const GRACE_MS = 5 * 60_000;

/**
 * The first instant after `now`, less the grace, at which the zone in `text` shows the time it names, as ISO 8601:
 * `resets 4:20pm (Europe/Sofia)` is today's or tomorrow's, `resets Oct 30, 4pm (Europe/Sofia)` that day's, or next
 * year's.
 */
export function resetsFromText(text: string, now: Date): string | undefined {
  const found = RESETS.exec(text);
  if (found === null) return undefined;
  const [, monthName, dayText, hourText, minuteText, meridiem, zone] = found as unknown as [
    string,
    string | undefined,
    string | undefined,
    string,
    string | undefined,
    string,
    string,
  ];
  const hour12 = Number(hourText);
  const minute = minuteText === undefined ? 0 : Number(minuteText);
  if (hour12 < 1 || hour12 > 12 || minute > 59) return undefined;
  const hour = (hour12 % 12) + (meridiem.toLowerCase() === 'pm' ? 12 : 0);
  try {
    const local = new Date(wallClock(now.getTime(), zone.trim()));
    const year = local.getUTCFullYear();
    let month = local.getUTCMonth();
    let day = local.getUTCDate();
    const dated = monthName !== undefined && dayText !== undefined;
    if (dated) {
      month = MONTHS.indexOf(monthName.toLowerCase());
      day = Number(dayText);
      if (month < 0) return undefined;
      const check = new Date(Date.UTC(year, month, day));
      if (check.getUTCMonth() !== month || check.getUTCDate() !== day) return undefined;
    }
    let at = instantAt(year, month, day, hour, minute, zone.trim());
    if (at <= now.getTime() - GRACE_MS) {
      at = dated
        ? instantAt(year + 1, month, day, hour, minute, zone.trim())
        : instantAt(year, month, day + 1, hour, minute, zone.trim());
    }
    return new Date(at).toISOString();
  } catch {
    return undefined;
  }
}

/** An epoch from the SDK as ISO 8601: below 1e12 it is seconds, otherwise milliseconds. */
export function resetsFromEpoch(value: number): string {
  return new Date(value < 1e12 ? value * 1000 : value).toISOString();
}
