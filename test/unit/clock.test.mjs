import test from "node:test";
import assert from "node:assert/strict";
import { clock, duration, deadlineAt } from "../../extensions/lib/clock.ts";
import { parseStart } from "../../extensions/lib/commands.ts";
import { createLoop, phase, evaluate } from "../../extensions/lib/loop.ts";

const now = Date.parse("2026-12-13T12:00:00Z");
const start = (text, t) => createLoop(parseStart(text, t), t);
const limit = (s, t) => evaluate(s, t)?.reason;

test("durations, mixed limits and multiline mission", () => {
  assert.equal(duration("1h20m10s"), 4810000);
  const s = start(
    "for 8h --fresh --tokens 30 --cost 0.5 --delay 5m --max 3 --active 4h --timeout 1h first\nsecond",
    now,
  );
  assert.equal(s.mission, "first\nsecond");
  assert.equal(s.max, 3);
  assert.equal(s.delay, 300000);
  assert.equal(s.fresh, true);
  assert.equal(limit({ ...s, elapsed: 14400000 }, now), "active time limit");
  assert.equal(limit({ ...s, spent: 0.5 }, now), "cost limit");
  assert.equal(limit({ ...s, usedTokens: 30 }, now), "token limit");
  for (const bad of [
    "for 0h task",
    "for 31d task",
    "for 1h",
    "--cost NaN task",
    "--bogus x",
    "0 test",
    "until 24:00 test",
    "until 2027-02-30T17:00Z test",
    "for 2m --reserve 2m work",
  ])
    assert.throws(() => start(bad, now));
});

test("local and explicit deadlines; ambiguous or named zones use the skill", (t) => {
  const original = process.env.TZ;
  t.after(() => {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  });
  process.env.TZ = "America/New_York";
  assert.equal(deadlineAt("08:00", now, true).deadline, Date.parse("2026-12-13T13:00Z"));
  assert.equal(deadlineAt("2026-12-14T08:00+09:00", now).deadline, Date.parse("2026-12-13T23:00Z"));
  assert.throws(() => deadlineAt("02:30", Date.parse("2026-03-08T05:00Z"), true));
  for (const expr of ["tomorrow 08:00", "08:00 Asia/Seoul", "08:00 SystemV/PST8PDT", "08:00 --zone America/New_York"])
    assert.throws(() => start("until " + expr + " work", now));
  assert.equal(start("until 08:00 src/cli.ts fix error", now).mission, "src/cli.ts fix error");
});

test("repeated DST fall-back hours are rejected; post-fold rolls to tomorrow", (t) => {
  const original = process.env.TZ;
  t.after(() => {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  });
  process.env.TZ = "America/New_York";
  // 2026-11-01 01:00-01:59 repeats (EDT -04:00 then EST -05:00)
  for (const instant of [
    "2026-11-01T02:00Z", // 22:00 EDT on Oct 31 -> rolls to repeated 01:30 on Nov 1
    "2026-11-01T04:30Z", // 00:30 EDT (before fold)
    "2026-11-01T05:45Z", // 01:45 EDT (inside fold, 45m before 01:30 EST)
    "2026-11-01T06:15Z", // 01:15 EST (second pass)
  ]) {
    assert.throws(() => deadlineAt("01:30", Date.parse(instant), true), /Repeated local time/);
  }
  assert.equal(
    deadlineAt("01:30", Date.parse("2026-11-01T07:30Z"), true).deadline,
    Date.parse("2026-11-02T06:30Z"),
  );
  // 30-minute DST fold
  process.env.TZ = "Australia/Lord_Howe";
  assert.throws(() => deadlineAt("01:45", Date.parse("2026-04-04T14:00Z"), true), /Repeated local time/);
});

test("wall rollback cannot extend a live budget, sleep advances it", (t) => {
  let mono = 0,
    wall = now;
  t.mock.method(performance, "now", () => mono);
  t.mock.method(Date, "now", () => wall);
  const read = clock();
  wall -= 10000;
  mono += 1000;
  assert.equal(read(), now + 1000);
  wall = now + 3600000;
  assert.equal(read(), wall);
  wall = now;
  mono += 1000;
  assert.equal(read(), now + 3601000);
});

test("eight hours reserves fifteen minutes including five for reporting", () => {
  const s = start("for 8h work", now);
  assert.equal(phase(s, s.deadline - 900001), "work");
  assert.equal(phase(s, s.deadline - 900000), "drain");
  assert.equal(phase(s, s.deadline - 300000), "report");
  assert.equal(limit(s, s.deadline), "deadline");
});
