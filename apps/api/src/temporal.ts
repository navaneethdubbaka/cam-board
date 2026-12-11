export type TemporalResolution = {
  temporalPhrase: string | null;
  dueAt: string | null;
  scheduledAt: string | null;
  timezone: string;
  inferred: boolean;
  ambiguity: string | null;
  rrule: string | null;
};

type Parts = { year: number; month: number; day: number; hour: number; minute: number; second: number };
const weekdays: Record<string, number> = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6 };
const months: Record<string, number> = { jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12 };

function zonedParts(instant: Date, timezone: string): Parts {
  const values = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(instant);
  const value = (type: string) => Number(values.find((part) => part.type === type)?.value);
  return { year: value('year'), month: value('month'), day: value('day'), hour: value('hour'), minute: value('minute'), second: value('second') };
}

function validDate(year: number, month: number, day: number) {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() + 1 === month && date.getUTCDate() === day;
}

/** Converts a wall-clock time in an IANA zone to an ISO instant without using server local time. */
function atZone(parts: Parts, timezone: string): Date {
  const wanted = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  let instant = wanted;
  // Two passes handle non-UTC zones and ordinary DST transitions deterministically.
  for (let pass = 0; pass < 2; pass++) {
    const actual = zonedParts(new Date(instant), timezone);
    const offset = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute, actual.second) - instant;
    instant = wanted - offset;
  }
  return new Date(instant);
}
/** UTC bounds of the calendar day containing instant in the configured IANA timezone. */
export function dayBounds(timezone: string, instant = new Date()): { start: string; end: string } {
  const local = zonedParts(instant, timezone);
  const start = atZone({ year: local.year, month: local.month, day: local.day, hour: 0, minute: 0, second: 0 }, timezone);
  const next = new Date(Date.UTC(local.year, local.month - 1, local.day + 1));
  const end = atZone({ year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate(), hour: 0, minute: 0, second: 0 }, timezone);
  return { start: start.toISOString(), end: end.toISOString() };
}

function nextDate(parts: Parts, days: number): Parts {
  const date = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days));
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(), hour: parts.hour, minute: parts.minute, second: parts.second };
}

function parseTime(text: string): { hour: number; minute: number; raw: string; inferred: boolean; deadline: boolean } | null {
  const noon = /\bnoon\b/i.exec(text);
  if (noon) return { hour: 12, minute: 0, raw: noon[0], inferred: false, deadline: false };
  const eod = /\b(?:eod|end of day)\b/i.exec(text);
  // EOD is a conventional deadline, not a numeric time written on the board.
  if (eod) return { hour: 17, minute: 0, raw: eod[0], inferred: true, deadline: true };
  const match = /\b(?:(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*([ap])\.?m\.?|(2[0-3]|[01]?\d):([0-5]\d))\b/i.exec(text);
  if (!match) return null;
  if (match[3]) {
    let hour = Number(match[1]);
    if (match[3].toLowerCase() === 'p' && hour !== 12) hour += 12;
    if (match[3].toLowerCase() === 'a' && hour === 12) hour = 0;
    return { hour, minute: Number(match[2] || 0), raw: match[0], inferred: false, deadline: false };
  }
  return { hour: Number(match[4]), minute: Number(match[5]), raw: match[0], inferred: false, deadline: false };
}

function datePhrase(text: string, capture: Parts): { date: Parts; raw: string; by: boolean } | null {
  const relative = /\b(this evening|tonight|today|tomorrow|yesterday)\b/i.exec(text);
  if (relative) {
    const word = relative[1].toLowerCase();
    const offset = word === 'tomorrow' ? 1 : word === 'yesterday' ? -1 : 0;
    return { date: nextDate({ ...capture, hour: 0, minute: 0, second: 0 }, offset), raw: relative[0], by: false };
  }
  const weekday = /\b(?:next\s+)?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/i.exec(text);
  if (weekday) {
    const target = weekdays[weekday[1].toLowerCase()];
    const current = new Date(Date.UTC(capture.year, capture.month - 1, capture.day)).getUTCDay();
    let offset = (target - current + 7) % 7;
    if (offset === 0) offset = 7; // Bare weekdays are strictly after capture date.
    return { date: nextDate({ ...capture, hour: 0, minute: 0, second: 0 }, offset), raw: weekday[0], by: false };
  }
  const named = /\b(?:(\d{1,2})\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)|(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2}))\b/i.exec(text);
  if (named) {
    const day = Number(named[1] || named[4]), month = months[(named[2] || named[3]).toLowerCase()];
    if (!validDate(capture.year, month, day)) return null;
    let year = capture.year;
    if (month < capture.month || (month === capture.month && day < capture.day)) year++;
    return { date: { year, month, day, hour: 0, minute: 0, second: 0 }, raw: named[0], by: false };
  }
  const numeric = /\b(\d{1,2})\/(\d{1,2})\b/.exec(text);
  if (numeric) {
    const day = Number(numeric[1]), month = Number(numeric[2]);
    if (!validDate(capture.year, month, day)) return null;
    let year = capture.year;
    if (month < capture.month || (month === capture.month && day < capture.day)) year++;
    return { date: { year, month, day, hour: 0, minute: 0, second: 0 }, raw: numeric[0], by: false };
  }
  const ordinal = /\b(by\s+)?(\d{1,2})(?:st|nd|rd|th)\b/i.exec(text);
  if (ordinal) {
    const day = Number(ordinal[2]);
    let year = capture.year, month = capture.month;
    if (!validDate(year, month, day)) return null;
    if (day < capture.day) { month++; if (month === 13) { month = 1; year++; } }
    return { date: { year, month, day, hour: 0, minute: 0, second: 0 }, raw: ordinal[0], by: !!ordinal[1] };
  }
  return null;
}

export function resolveTemporal(phrase: string | null | undefined, captureAt: string, timezone = 'Asia/Kolkata'): TemporalResolution {
  const empty: TemporalResolution = { temporalPhrase: null, dueAt: null, scheduledAt: null, timezone, inferred: false, ambiguity: null, rrule: null };
  const raw = phrase?.trim();
  if (!raw) return empty;
  let capture: Parts;
  try { capture = zonedParts(new Date(captureAt), timezone); } catch { return { ...empty, temporalPhrase: raw, ambiguity: `invalid timezone ${timezone}` }; }
  const date = datePhrase(raw, capture);
  const time = parseTime(raw);
  const recurring = /\b(?:daily|every\s+day)\b/i.test(raw) ? 'FREQ=DAILY' : null;
  if (!date && !time && !recurring) return { ...empty, temporalPhrase: raw, ambiguity: `unrecognized temporal phrase: ${raw}` };
  let inferred = !!time?.inferred;
  let day = date?.date;
  if (!day && time) {
    day = { ...capture, hour: 0, minute: 0, second: 0 };
    const candidate = atZone({ ...day, hour: time.hour, minute: time.minute, second: 0 }, timezone);
    if (candidate.getTime() <= new Date(captureAt).getTime()) day = nextDate(day, 1);
    inferred = true; // today/tomorrow is an assumption when a clock time has no date.
  }
  if (!day) return { ...empty, temporalPhrase: raw, inferred, rrule: recurring };
  const wall = { ...day, hour: time?.hour ?? 0, minute: time?.minute ?? 0, second: 0 };
  const resolved = atZone(wall, timezone).toISOString();
  const due = !!date?.by || !time || time.deadline;
  return { temporalPhrase: raw, dueAt: due ? resolved : null, scheduledAt: due ? null : resolved, timezone, inferred, ambiguity: null, rrule: recurring };
}

/** Removes the exact temporal wording and meeting markers while retaining the source text separately. */
export function cleanTitle(title: string, phrase: string | null | undefined, itemType?: string): string {
  let clean = title.trim();
  if (phrase) clean = clean.replace(new RegExp(phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'ig'), ' ');
  // Models occasionally leave a temporal expression in normalized_title. Remove supported forms too.
  clean = clean.replace(/\b(?:this evening|tonight|today|tomorrow|yesterday|next\s+(?:monday|tuesday|wednesday|thursday|friday|saturday)|(?:monday|tuesday|wednesday|thursday|friday|saturday)|by\s+\d{1,2}(?:st|nd|rd|th)|\d{1,2}(?:st|nd|rd|th)|\d{1,2}\s+(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)|(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{1,2}|\d{1,2}\/\d{1,2}|(?:1[0-2]|0?[1-9])(?::[0-5]\d)?\s*[ap]m|(?:2[0-3]|[01]?\d):[0-5]\d|noon|eod|end of day|daily|every day)\b/ig, ' ');
  if (itemType === 'calendar_event') clean = clean.replace(/^\s*meeting\s*:\s*/i, '');
  return clean.replace(/[(),;:-]+\s*$/g, '').replace(/\s{2,}/g, ' ').trim() || title.trim();
}
