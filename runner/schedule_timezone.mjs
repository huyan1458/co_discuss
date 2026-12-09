import { pathToFileURL } from 'node:url';

export function valid_timezone(zone) {
  if (typeof zone !== 'string' || !zone || /^[+-]/.test(zone)) return false;
  try { new Intl.DateTimeFormat('en', { timeZone: zone }); return true; } catch { return false; }
}

let formatter, formatter_zone;

/** Wall-clock fields of an instant in a zone; no zone means this computer's zone. */
export function zoned_fields(date, zone) {
  if (!formatter || formatter_zone !== zone) {
    formatter = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23',
      year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
    formatter_zone = zone;
  }
  const parts = formatter.formatToParts(date);
  const field = type => Number(parts.find(part => part.type === type).value);
  return { year: field('year'), month: field('month'), day: field('day'), hour: field('hour'), minute: field('minute') };
}

export function effective_timezone(zone) {
  return valid_timezone(zone) ? zone : new Intl.DateTimeFormat().resolvedOptions().timeZone;
}

// Python MCP uses the scheduler's ICU database, including on Windows without Python tzdata.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const timezone = effective_timezone(process.argv[2]);
  const now = new Date();
  const current_time = new Intl.DateTimeFormat('sv-SE', { timeZone: timezone, dateStyle: 'short',
    timeStyle: 'medium', hourCycle: 'h23' }).format(now).replace(' ', 'T');
  process.stdout.write(JSON.stringify({ timezone, current_time }));
}
