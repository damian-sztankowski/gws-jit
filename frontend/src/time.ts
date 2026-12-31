// Timezone-safe scheduling & human duration helpers using Temporal when available,
// falling back gracefully to native Intl.DateTimeFormat / Intl.DurationFormat.

interface TemporalZonedDateTimeLike {
  epochMilliseconds: number;
  toString(): string;
}

interface TemporalApiLike {
  ZonedDateTime: {
    from(
      value: string,
      options?: { disambiguation?: 'compatible' | 'earlier' | 'later' | 'reject' }
    ): TemporalZonedDateTimeLike;
  };
}

function getNativeTemporal(): TemporalApiLike | null {
  const candidate = (globalThis as { Temporal?: TemporalApiLike }).Temporal;
  if (candidate && candidate.ZonedDateTime && typeof candidate.ZonedDateTime.from === 'function') {
    return candidate;
  }
  return null;
}

export const COMMON_IANA_TIMEZONES = [
  'UTC',
  'Europe/Warsaw',
  'Europe/London',
  'Europe/Berlin',
  'America/New_York',
  'America/Chicago',
  'America/Los_Angeles',
  'Asia/Tokyo',
  'Asia/Singapore',
  'Australia/Sydney'
];

export function getBrowserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function getTimeZoneOptions(): string[] {
  const local = getBrowserTimeZone();
  if (COMMON_IANA_TIMEZONES.includes(local)) {
    return COMMON_IANA_TIMEZONES;
  }
  return [local, ...COMMON_IANA_TIMEZONES];
}

function getTimeZoneOffsetMs(date: Date, timeZone: string): number {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
  const parts = dtf.formatToParts(date);
  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  const asUtc = Date.UTC(
    Number(map.year),
    Number(map.month) - 1,
    Number(map.day),
    Number(map.hour),
    Number(map.minute),
    Number(map.second)
  );
  return asUtc - date.getTime();
}

export interface ZonedResolutionResult {
  utcIso: string;
  hasDstConflict: boolean;
  localDisplay: string;
  utcDisplay: string;
}

/**
 * Resolves a wall-clock YYYY-MM-DD + HH:MM in an explicit IANA timezone into a UTC ISO-8601 timestamp,
 * flagging DST transition gaps or overlaps using Temporal.ZonedDateTime when natively available.
 */
export function resolveZonedWallClockToUtc(
  dateStr: string,
  timeStr: string,
  timeZone: string
): ZonedResolutionResult | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr) || !/^\d{2}:\d{2}$/.test(timeStr)) {
    return null;
  }

  let utcMs: number;
  let hasDstConflict = false;

  const TemporalApi = getNativeTemporal();
  if (TemporalApi) {
    const zdtSpec = `${dateStr}T${timeStr}[${timeZone}]`;
    try {
      TemporalApi.ZonedDateTime.from(zdtSpec, { disambiguation: 'reject' });
    } catch {
      hasDstConflict = true;
    }
    try {
      const resolved = TemporalApi.ZonedDateTime.from(zdtSpec, { disambiguation: 'compatible' });
      utcMs = resolved.epochMilliseconds;
    } catch {
      return null;
    }
  } else {
    const [year, month, day] = dateStr.split('-').map(Number);
    const [hour, minute] = timeStr.split(':').map(Number);
    const approxUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
    const offset1 = getTimeZoneOffsetMs(new Date(approxUtc), timeZone);
    const candidateMs = approxUtc - offset1;
    const offset2 = getTimeZoneOffsetMs(new Date(candidateMs), timeZone);
    utcMs = approxUtc - offset2;
    if (offset1 !== offset2) {
      hasDstConflict = true;
    }
  }

  const instant = new Date(utcMs);
  if (!Number.isFinite(instant.getTime())) return null;

  return {
    utcIso: instant.toISOString(),
    hasDstConflict,
    localDisplay: formatTimestampInZone(instant.toISOString(), timeZone),
    utcDisplay: formatTimestampInZone(instant.toISOString(), 'UTC')
  };
}

export function formatTimestampInZone(iso: string, timeZone?: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: timeZone || getBrowserTimeZone(),
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      timeZoneName: 'short'
    }).format(date);
  } catch {
    return date.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  }
}

export function formatRelativeDuration(diffMs: number): string {
  const absMs = Math.max(0, Math.abs(diffMs));
  const totalMinutes = Math.floor(absMs / 60000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;

  const durationParts: Record<string, number> = {};
  if (days > 0) durationParts.days = days;
  if (hours > 0) durationParts.hours = hours;
  if (minutes > 0 || (days === 0 && hours === 0)) durationParts.minutes = Math.max(minutes, 1);

  const DurationFormatCtor = (
    Intl as unknown as {
      DurationFormat?: new (
        locale?: string,
        opts?: { style?: 'long' | 'short' | 'narrow' | 'digital' }
      ) => { format: (d: Record<string, number>) => string };
    }
  ).DurationFormat;

  if (DurationFormatCtor) {
    try {
      return new DurationFormatCtor('en', { style: 'short' }).format(durationParts);
    } catch {
      // Fall through to compact formatter
    }
  }

  const pieces: string[] = [];
  if (days > 0) pieces.push(`${days}d`);
  if (hours > 0) pieces.push(`${hours}h`);
  if (minutes > 0 || pieces.length === 0) pieces.push(`${Math.max(minutes, 1)}m`);
  return pieces.join(' ');
}

export function getDefaultFutureDateTimeInputs(hoursAhead = 1): { date: string; time: string } {
  const target = new Date(Date.now() + hoursAhead * 3600 * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return {
    date: `${target.getFullYear()}-${pad(target.getMonth() + 1)}-${pad(target.getDate())}`,
    time: `${pad(target.getHours())}:${pad(Math.ceil(target.getMinutes() / 5) * 5 % 60)}`
  };
}
