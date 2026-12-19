// The formats the views share: durations, dollars, token counts, clock times and ages. Pure, and built by hand rather
// than through Intl, so every Bun gives the same strings. A time of day is shown at a fixed offset from UTC, which the
// shell takes from the browser, so a snapshot renders the same on every machine.

const DASH = '—';

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** `850ms`, `1.2s`, `3m 4s` or `2h 5m`, and `—` for no duration. */
export function duration(ms: number | undefined): string {
  if (!isNumber(ms) || ms < 0) return DASH;
  if (ms < 1000) return `${Math.floor(ms)}ms`;
  if (ms < 60_000) return `${(Math.floor(ms / 100) / 10).toFixed(1)}s`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ${Math.floor((ms % 60_000) / 1000)}s`;
  return `${Math.floor(ms / 3_600_000)}h ${Math.floor((ms % 3_600_000) / 60_000)}m`;
}

/** `$0.31`, or `$0.004` below a cent, and `—` for no cost. */
export function cost(usd: number | undefined): string {
  if (!isNumber(usd)) return DASH;
  return usd > 0 && usd < 0.01 ? `$${usd.toFixed(3)}` : `$${usd.toFixed(2)}`;
}

/** A dollar limit: `$6` for a whole number, else as `cost()` writes it. */
export function limit(usd: number | undefined): string {
  return isNumber(usd) && Number.isInteger(usd) ? `$${usd}` : cost(usd);
}

/** `134 KB` for a size in bytes, rounded to whole thousands, and `999 bytes` below 1000. */
export function kb(bytes: number): string {
  if (bytes >= 1000) return `${Math.round(bytes / 1000)} KB`;
  return bytes === 1 ? '1 byte' : `${bytes} bytes`;
}

/** `999`, `12.6k`, `189k`, `1.2m` or `13m`: one decimal below 100k and below 10m, as the count rounds. */
export function tokens(n: number | undefined): string {
  if (!isNumber(n)) return '?';
  if (n < 1000) return String(Math.round(n));
  const scaled = (unit: number, suffix: string, decimalBelow: number) => {
    const tenths = Math.round(n / (unit / 10)) / 10;
    return tenths < decimalBelow ? `${tenths.toFixed(1)}${suffix}` : `${Math.round(n / unit)}${suffix}`;
  };
  // A k count that rounds to 1000k is shown in millions.
  return Math.round(n / 1000) < 1000 ? scaled(1000, 'k', 100) : scaled(1_000_000, 'm', 10);
}

const two = (n: number) => String(n).padStart(2, '0');

/** `HH:MM:SS` of `iso` at `offsetMinutes` east of UTC, and `—` for a missing or invalid time. */
export function clock(iso: string | undefined, offsetMinutes: number): string {
  const at = typeof iso === 'string' ? Date.parse(iso) : Number.NaN;
  if (Number.isNaN(at)) return DASH;
  const local = new Date(at + offsetMinutes * 60_000);
  return `${two(local.getUTCHours())}:${two(local.getUTCMinutes())}:${two(local.getUTCSeconds())}`;
}

/** `HH:MM` of `iso` at `offsetMinutes` east of UTC: `clock` without its seconds. */
export const minute = (iso: string | undefined, offsetMinutes: number): string => clock(iso, offsetMinutes).slice(0, 5);

/**
 * `text` with each absolute path into a clone cut to the part from its `.sail/` or `.sail-runs/` on: the path relative to
 * the clone, which is what tells a person which file it is.
 */
export const fromClone = (text: string): string =>
  text.replace(/(?:\/[^\s/"']+)+\/(?=\.sail(?:-runs)?(?:\/|\s|$))/g, '');

/** How long before `now` (ms since the epoch) `iso` was: `12s ago`, `4m ago`, `3h ago`, `2d ago`, or `in 5m`. */
export function ago(iso: string | undefined, now: number): string {
  const at = typeof iso === 'string' ? Date.parse(iso) : Number.NaN;
  if (Number.isNaN(at)) return DASH;
  const ms = now - at;
  const span = Math.abs(ms);
  const amount =
    span < 60_000
      ? `${Math.floor(span / 1000)}s`
      : span < 3_600_000
        ? `${Math.floor(span / 60_000)}m`
        : span < 86_400_000
          ? `${Math.floor(span / 3_600_000)}h`
          : `${Math.floor(span / 86_400_000)}d`;
  return ms < 0 ? `in ${amount}` : `${amount} ago`;
}

/** `used` of `limit` as a percentage to one decimal, `5.4%`, and `—` without a limit. */
export function percent(used: number | undefined, limit: number | undefined): string {
  if (!isNumber(used) || !isNumber(limit) || limit <= 0) return DASH;
  return `${Number(((used / limit) * 100).toFixed(1))}%`;
}

/** `YYYY-MM-DD` of `ms` (since the epoch) at `offsetMinutes` east of UTC. */
export function dayOfMs(ms: number, offsetMinutes: number): string {
  return new Date(ms + offsetMinutes * 60_000).toISOString().slice(0, 10);
}

/** `YYYY-MM-DD` of `iso` at `offsetMinutes` east of UTC, and undefined for a missing or invalid time. */
export function dayOf(iso: string | undefined, offsetMinutes: number): string | undefined {
  const at = typeof iso === 'string' ? Date.parse(iso) : Number.NaN;
  return Number.isNaN(at) ? undefined : dayOfMs(at, offsetMinutes);
}

/** `text` with its first letter upper-cased: the Case rule's one render-time capital, for a heading built from an action's words. */
export const sentence = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);
