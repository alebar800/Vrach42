function pad2(n) {
  return String(n).padStart(2, '0');
}

export function formatLocalDate(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function buildValidatedLocalDate(y, mo, d, hh, mm, ss) {
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) {
    return null;
  }
  const date = new Date(y, mo - 1, d, hh, mm, ss, 0);
  if (
    Number.isNaN(date.getTime()) ||
    date.getFullYear() !== y ||
    date.getMonth() !== mo - 1 ||
    date.getDate() !== d
  ) {
    return null;
  }
  return date;
}

export function parseVisitStart(visitStart) {
  if (typeof visitStart !== 'string') return null;
  const s = visitStart.trim();

  // ISO with explicit timezone (Z or +/-HH:MM)
  const tzMatch = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})$/.exec(s);
  if (tzMatch) {
    const [, y, mo, d, hh, mm, ss = '00'] = tzMatch;
    if (!buildValidatedLocalDate(Number(y), Number(mo), Number(d), Number(hh), Number(mm), Number(ss))) {
      return null;
    }
    const date = new Date(s);
    if (Number.isNaN(date.getTime())) return null;
    return {
      dateStr: formatLocalDate(date),
      timeStr: `${pad2(date.getHours())}:${pad2(date.getMinutes())}`,
      date,
    };
  }

  // Naive ISO or space-separated: YYYY-MM-DD[T ]HH:MM(:SS)?
  let match = /^(\d{4})-(\d{2})-(\d{2})[T\s](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  if (match) {
    const [, y, mo, d, hh, mm, ss = '00'] = match;
    const date = buildValidatedLocalDate(Number(y), Number(mo), Number(d), Number(hh), Number(mm), Number(ss));
    if (!date) return null;
    return {
      dateStr: `${y}-${mo}-${d}`,
      timeStr: `${hh}:${mm}`,
      date,
    };
  }

  // Russian format: DD.MM.YYYY HH:MM(:SS)?
  match = /^(\d{2})\.(\d{2})\.(\d{4})\s+(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  if (match) {
    const [, d, mo, y, hh, mm, ss = '00'] = match;
    const date = buildValidatedLocalDate(Number(y), Number(mo), Number(d), Number(hh), Number(mm), Number(ss));
    if (!date) return null;
    return {
      dateStr: `${y}-${mo}-${d}`,
      timeStr: `${hh}:${mm}`,
      date,
    };
  }

  return null;
}

export function getAllowedDateSet(now, maxDaysAhead = 1) {
  const allowed = new Set();
  const base = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  for (let offset = 0; offset <= maxDaysAhead; offset++) {
    const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + offset);
    allowed.add(formatLocalDate(d));
  }
  return allowed;
}

export function parseTimeWindows(timeWindowsStr) {
  if (typeof timeWindowsStr !== 'string' || !timeWindowsStr.trim()) return [];
  const windows = [];
  for (const rawPart of timeWindowsStr.split(/[,;]+/)) {
    const part = rawPart.trim();
    if (!part) continue;
    const m = /^([01]\d|2[0-3]):([0-5]\d)\s*[-–—]\s*([01]\d|2[0-3]):([0-5]\d)$/.exec(part);
    if (!m) continue;
    const from = `${m[1]}:${m[2]}`;
    const to = `${m[3]}:${m[4]}`;
    if (from <= to) {
      windows.push({ from, to });
    }
  }
  return windows;
}

export function selectBestSlot(slots, options = {}, now = new Date()) {
  if (!Array.isArray(slots) || slots.length === 0) return null;

  const maxDaysAhead = options.maxDaysAhead ?? 1;
  const windows = parseTimeWindows(options.timeWindows || '');
  const timeFrom = (options.timeFrom || '').trim();
  const timeTo = (options.timeTo || '').trim();
  const doctorQuery = (options.doctorQuery || '').trim().toLowerCase();

  const allowedDates = getAllowedDateSet(now, maxDaysAhead);
  const nowMs = now.getTime();

  const candidates = [];
  for (const slot of slots) {
    if (!slot || !slot.visitStart) continue;
    const parsed = parseVisitStart(slot.visitStart);
    if (!parsed) continue;

    if (!allowedDates.has(parsed.dateStr)) continue;
    if (parsed.date.getTime() <= nowMs) continue;

    if (windows.length > 0) {
      const matchesAny = windows.some((w) => parsed.timeStr >= w.from && parsed.timeStr <= w.to);
      if (!matchesAny) continue;
    } else {
      if (timeFrom && parsed.timeStr < timeFrom) continue;
      if (timeTo && parsed.timeStr > timeTo) continue;
    }

    if (doctorQuery) {
      const name = String(slot.doctorName || '').toLowerCase();
      const queryWords = doctorQuery.split(/\s+/).filter(Boolean);
      if (!queryWords.every((w) => name.includes(w))) continue;
    }

    candidates.push({
      ...slot,
      dateStr: parsed.dateStr,
      timeStr: parsed.timeStr,
      parsedDate: parsed.date,
    });
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a.parsedDate.getTime() - b.parsedDate.getTime());
  return candidates[0];
}

export function computeScheduleTimes(targetTime, now, timings = {}) {
  const [hh, mm, ss] = targetTime.split(':').map(Number);
  const prepareLeadMs = (timings.prepareLeadSeconds ?? 30) * 1000;
  const huntStartLeadMs = (timings.huntStartLeadSeconds ?? 3) * 1000;
  const huntDurationMs = (timings.huntDurationMinutes ?? 5) * 60 * 1000;

  let targetAt = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hh, mm, ss, 0);
  let huntEndAt = new Date(targetAt.getTime() + huntDurationMs);

  // If today's hunt window has already ended, schedule for tomorrow.
  if (now.getTime() >= huntEndAt.getTime()) {
    targetAt = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, hh, mm, ss, 0);
    huntEndAt = new Date(targetAt.getTime() + huntDurationMs);
  }

  const prepareAt = new Date(targetAt.getTime() - prepareLeadMs);
  const huntStartAt = new Date(targetAt.getTime() - huntStartLeadMs);

  return {
    prepareAt,
    huntStartAt,
    targetAt,
    huntEndAt,
  };
}
