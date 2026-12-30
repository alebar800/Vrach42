import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatLocalDate,
  parseVisitStart,
  selectBestSlot,
  computeScheduleTimes,
} from '../src/slotFilter.js';

test('parseVisitStart parses ISO, space-separated, and Russian date formats', () => {
  const iso = parseVisitStart('2026-12-30T09:15:00');
  assert.equal(iso.dateStr, '2026-12-30');
  assert.equal(iso.timeStr, '09:15');

  const space = parseVisitStart('2026-12-30 14:05');
  assert.equal(space.dateStr, '2026-12-30');
  assert.equal(space.timeStr, '14:05');

  const ru = parseVisitStart('30.12.2026 08:30');
  assert.equal(ru.dateStr, '2026-12-30');
  assert.equal(ru.timeStr, '08:30');

  assert.equal(parseVisitStart('invalid'), null);
  assert.equal(parseVisitStart('2026-02-31T09:00:00'), null);
  assert.equal(parseVisitStart('2026-12-30T25:00:00'), null);
  assert.equal(parseVisitStart('31.02.2026 09:00'), null);

  const tz = parseVisitStart('2026-12-30T09:15:00+07:00');
  assert.ok(tz);
  assert.equal(tz.date.getTime(), new Date('2026-12-30T09:15:00+07:00').getTime());
});

test('formatLocalDate formats YYYY-MM-DD in local time', () => {
  assert.equal(formatLocalDate(new Date(2026, 0, 5, 8, 0, 0)), '2026-01-05');
  assert.equal(formatLocalDate(new Date(2026, 11, 31, 23, 59, 0)), '2026-12-31');
});

test('selectBestSlot selects earliest slot for today or tomorrow and ignores past or too-far slots', () => {
  const now = new Date(2026, 11, 30, 8, 0, 5); // 2026-12-30 08:00:05
  const slots = [
    { ticketId: 'past-1', visitStart: '2026-12-30T07:55:00', doctorName: 'Иванов И.И.' },
    { ticketId: 'now-exact', visitStart: '2026-12-30T08:00:05', doctorName: 'Иванов И.И.' },
    { ticketId: 'too-far', visitStart: '2027-01-01T08:15:00', doctorName: 'Петрова А.А.' },
    { ticketId: 'tomorrow-late', visitStart: '2026-12-31T15:00:00', doctorName: 'Петрова А.А.' },
    { ticketId: 'today-valid', visitStart: '2026-12-30T10:30:00', doctorName: 'Сидорова О.О.' },
    { ticketId: 'today-earlier', visitStart: '2026-12-30T09:10:00', doctorName: 'Петрова А.А.' },
  ];

  const best = selectBestSlot(slots, { maxDaysAhead: 1 }, now);
  assert.equal(best.ticketId, 'today-earlier');
  assert.equal(best.dateStr, '2026-12-30');
  assert.equal(best.timeStr, '09:10');
});

test('selectBestSlot picks tomorrow across year rollover when today has no slots', () => {
  const now = new Date(2026, 11, 31, 8, 0, 1); // 2026-12-31 08:00:01
  const slots = [
    { ticketId: 'next-year-tomorrow', visitStart: '2027-01-01T09:00:00', doctorName: 'Смирнова Е.В.' },
    { ticketId: 'jan-2', visitStart: '2027-01-02T08:00:00', doctorName: 'Смирнова Е.В.' },
  ];

  const best = selectBestSlot(slots, { maxDaysAhead: 1 }, now);
  assert.equal(best.ticketId, 'next-year-tomorrow');
});

test('selectBestSlot applies optional timeFrom, timeTo, and doctorQuery filters', () => {
  const now = new Date(2026, 11, 30, 8, 0, 0);
  const slots = [
    { ticketId: 'morning', visitStart: '2026-12-30T09:00:00', doctorName: 'Иванов И.И.' },
    { ticketId: 'evening-other', visitStart: '2026-12-30T15:00:00', doctorName: 'Петрова А.А.' },
    { ticketId: 'evening-ivanov', visitStart: '2026-12-30T16:30:00', doctorName: 'Иванов И.И.' },
    { ticketId: 'too-late', visitStart: '2026-12-30T19:00:00', doctorName: 'Иванов И.И.' },
  ];

  const byTime = selectBestSlot(slots, { maxDaysAhead: 1, timeFrom: '14:00', timeTo: '18:00' }, now);
  assert.equal(byTime.ticketId, 'evening-other');

  const byDoctor = selectBestSlot(
    slots,
    { maxDaysAhead: 1, timeFrom: '14:00', timeTo: '18:00', doctorQuery: 'иванов' },
    now
  );
  assert.equal(byDoctor.ticketId, 'evening-ivanov');
});

test('selectBestSlot supports multiple timeWindows ranges', () => {
  const now = new Date(2026, 11, 30, 8, 0, 0);
  const slots = [
    { ticketId: 's-10', visitStart: '2026-12-30T10:00:00', doctorName: 'Иванов' },
    { ticketId: 's-15', visitStart: '2026-12-30T15:00:00', doctorName: 'Иванов' },
    { ticketId: 's-18', visitStart: '2026-12-30T18:30:00', doctorName: 'Петрова' },
    { ticketId: 's-13', visitStart: '2026-12-30T13:15:00', doctorName: 'Петрова' },
  ];

  // Matches either 12:00-14:00 or 18:00-20:00 -> earliest is 13:15
  const best1 = selectBestSlot(slots, { maxDaysAhead: 1, timeWindows: '12:00-14:00, 18:00-20:00' }, now);
  assert.equal(best1.ticketId, 's-13');

  // Matches only 17:00-19:00 -> picks 18:30
  const best2 = selectBestSlot(slots, { maxDaysAhead: 1, timeWindows: '17:00-19:00' }, now);
  assert.equal(best2.ticketId, 's-18');

  // None match 11:00-11:30
  const none = selectBestSlot(slots, { maxDaysAhead: 1, timeWindows: '11:00-11:30' }, now);
  assert.equal(none, null);
});

test('computeScheduleTimes handles evening rollover, pre-target morning, inside hunt window, and post-window rollover', () => {
  const timings = { prepareLeadSeconds: 30, huntStartLeadSeconds: 3, huntDurationMinutes: 5 };

  // 23:30 -> next day 08:00
  const evening = computeScheduleTimes('08:00:00', new Date(2026, 11, 30, 23, 30, 0), timings);
  assert.equal(formatLocalDate(evening.targetAt), '2026-12-31');
  assert.equal(evening.prepareAt.getHours(), 7);
  assert.equal(evening.prepareAt.getMinutes(), 59);
  assert.equal(evening.prepareAt.getSeconds(), 30);
  assert.equal(evening.huntStartAt.getSeconds(), 57);
  assert.equal(evening.huntEndAt.getHours(), 8);
  assert.equal(evening.huntEndAt.getMinutes(), 5);

  // 07:50 -> today 08:00
  const morning = computeScheduleTimes('08:00:00', new Date(2026, 11, 30, 7, 50, 0), timings);
  assert.equal(formatLocalDate(morning.targetAt), '2026-12-30');

  // 08:01:30 -> still today's hunt window (ends 08:05:00)
  const inside = computeScheduleTimes('08:00:00', new Date(2026, 11, 30, 8, 1, 30), timings);
  assert.equal(formatLocalDate(inside.targetAt), '2026-12-30');
  assert.equal(formatLocalDate(inside.huntEndAt), '2026-12-30');

  // 08:06:00 -> after hunt window, rolls to tomorrow
  const after = computeScheduleTimes('08:00:00', new Date(2026, 11, 30, 8, 6, 0), timings);
  assert.equal(formatLocalDate(after.targetAt), '2026-12-31');
});
