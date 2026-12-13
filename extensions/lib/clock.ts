import { uptime } from "node:os";

const units = { s: 1000, m: 60000, h: 3600000, d: 86400000 };

export function duration(value: string) {
  if (!/^(?:\d+[smhd])+$/.test(value)) throw Error("Use a duration such as 30s, 1h30m or 2d");
  let ms = 0;
  for (const [, n, unit] of value.matchAll(/(\d+)([smhd])/g))
    ms += Number(n) * units[unit as keyof typeof units];
  if (ms < 1000 || ms > 30 * units.d) throw Error("Duration must be 1s to 30d");
  return ms;
}

export function split(text: string): [string, string] {
  const [, first, rest] = /^(\S*)\s*([\s\S]*)$/.exec(text.trim())!;
  return [first, rest];
}

export const isoDeadline = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:?\d\d)$/;

function sameLocalTime(a: Date, b: Date) {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate() &&
    a.getHours() === b.getHours() &&
    a.getMinutes() === b.getMinutes()
  );
}

function repeatedLatest(date: Date) {
  const t = date.getTime();
  const delta = (new Date(t + 10800000).getTimezoneOffset() - new Date(t - 10800000).getTimezoneOffset()) * 60000;
  if (delta <= 0) return 0;
  if (sameLocalTime(date, new Date(t + delta))) return t + delta;
  if (sameLocalTime(date, new Date(t - delta))) return t;
  return 0;
}

// Human dates and named zones belong to the skill. CLI clock times are local only.
export function deadlineAt(time: string, now: number, local = false) {
  if (isoDeadline.test(time)) {
    const at = Date.parse(time);
    if (
      !Number.isFinite(at) ||
      time.slice(11, 13) === "24" ||
      new Date(time.slice(0, 10)).toISOString().slice(0, 10) !== time.slice(0, 10)
    )
      throw Error("Invalid ISO date");
    if (at <= now) throw Error("Expected a future ISO timestamp");
    return { deadline: at, zone: "UTC" };
  }
  if (!local || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time))
    throw Error("Use a future ISO timestamp with offset or local HH:mm in commands");
  const [h, m] = time.split(":").map(Number);
  const date = new Date(now);
  const today = new Date(now);
  today.setHours(h, m, 0, 0);
  if (repeatedLatest(today) > now) throw Error("Repeated local time; specify an ISO offset");
  if (h * 60 + m <= date.getHours() * 60 + date.getMinutes()) date.setDate(date.getDate() + 1);
  date.setHours(h, m, 0, 0);
  if (date.getHours() !== h || date.getMinutes() !== m)
    throw Error("Nonexistent local time; specify an ISO offset");
  if (repeatedLatest(date)) throw Error("Repeated local time; specify an ISO offset");
  return { deadline: date.getTime(), zone: Intl.DateTimeFormat().resolvedOptions().timeZone };
}

export function span(ms: number) {
  const seconds = Math.ceil(Math.max(0, ms) / 1000);
  return `${Math.floor(seconds / 3600)}h${Math.floor(seconds / 60) % 60}m${seconds % 60}s`;
}

// Anchor once per live controller. Time-zone changes never alter an instant;
// Linux uptime also counts suspend, unlike performance.now().
export function clock(start = Date.now(), mono = performance.now()) {
  let boot = process.platform === "linux" ? uptime() : undefined;
  let last = start;
  return () => {
    const current = performance.now();
    // uptime() has whole-second precision; allow for rounding at the initial sample.
    const sample = boot === undefined ? 0 : uptime();
    const elapsedFloor = boot === undefined ? 0 : Math.max(0, sample - boot - 1) * 1000;
    const projected = Math.max(last + (current - mono), start + elapsedFloor);
    const wall = Date.now();
    if (boot !== undefined && wall > projected) {
      start = wall;
      boot = sample;
    }
    last = Math.max(wall, projected);
    mono = current;
    return last;
  };
}
