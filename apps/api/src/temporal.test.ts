import { describe, expect, it } from 'vitest';
import { cleanTitle, resolveTemporal } from './temporal.js';

const capture = '2026-12-11T09:00:00+05:30';
const zone = 'Asia/Kolkata';
const day = (iso: string | null) => iso && new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
const clock = (iso: string | null) => iso && new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso));

describe('deterministic whiteboard temporal resolution', () => {
  it.each([
    ['today', '2026-12-11'], ['tomorrow', '2026-12-12'], ['Friday', '2026-12-18'], ['next Monday', '2026-12-14'],
    ['15 Dec', '2026-12-15'], ['15/12', '2026-12-15'], ['by 20th', '2026-12-20'],
  ])('resolves %s from the capture timestamp', (phrase, expected) => {
    const result = resolveTemporal(phrase, capture, zone);
    expect(day(result.dueAt)).toBe(expected);
    expect(result.scheduledAt).toBeNull();
    expect(result.timezone).toBe(zone);
  });

  it.each([
    ['4pm', '16:00'], ['16:00', '16:00'], ['9:30am', '09:30'], ['noon', '12:00'],
  ])('resolves bare time %s today when it remains future', (phrase, expected) => {
    const result = resolveTemporal(phrase, capture, zone);
    expect(day(result.scheduledAt)).toBe('2026-12-11');
    expect(clock(result.scheduledAt)).toBe(expected);
    expect(result.inferred).toBe(true);
  });

  it('rolls a past bare time to tomorrow and records the date assumption', () => {
    const result = resolveTemporal('8am', capture, zone);
    expect(day(result.scheduledAt)).toBe('2026-12-12');
    expect(result.inferred).toBe(true);
  });

  it('treats EOD as an inferred deadline rather than a scheduled start', () => {
    const result = resolveTemporal('EOD', capture, zone);
    expect(clock(result.dueAt)).toBe('17:00');
    expect(result.scheduledAt).toBeNull();
    expect(result.inferred).toBe(true);
  });

  it('sets a recurrence without inventing a start when only daily is written', () => {
    const result = resolveTemporal('daily', capture, zone);
    expect(result.rrule).toBe('FREQ=DAILY');
    expect(result.scheduledAt).toBeNull();
    expect(result.dueAt).toBeNull();
  });

  it('keeps no temporal phrase null and flags an ambiguous phrase rather than guessing', () => {
    expect(resolveTemporal(null, capture, zone)).toMatchObject({ dueAt: null, scheduledAt: null, ambiguity: null });
    expect(resolveTemporal('sometime nextish', capture, zone)).toMatchObject({ dueAt: null, scheduledAt: null, ambiguity: 'unrecognized temporal phrase: sometime nextish' });
  });

  it.each([
    ['Call client Friday 4pm', 'Friday 4pm', 'task', 'Call client'],
    ['Submit GST docs 15 Dec', '15 Dec', 'task', 'Submit GST docs'],
    ['Review PR #4821 with Priya tomorrow', 'tomorrow', 'task', 'Review PR #4821 with Priya'],
    ['Pay AWS bill by 20th', 'by 20th', 'task', 'Pay AWS bill'],
    ['MEETING: standup daily 9:30am', 'daily 9:30am', 'calendar_event', 'standup'],
  ])('cleans temporal wording from titles', (title, phrase, type, expected) => {
    expect(cleanTitle(title, phrase, type)).toBe(expected);
  });
});
