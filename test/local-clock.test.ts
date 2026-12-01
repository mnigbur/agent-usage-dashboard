import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { localClock } from "../src/server/queries.ts";

// bun test runs JS in UTC; pick zones with DST and non-hour offsets so the inlined offsets have work to do.
const originalTz = process.env.TZ;
afterAll(() => { process.env.TZ = originalTz; });

for (const zone of ["Europe/Berlin", "America/St_Johns", "Australia/Lord_Howe", "Asia/Kolkata"]) {
  test(`localClock matches JS local time across a year of DST changes (${zone})`, () => {
    process.env.TZ = zone;
    const from = new Date(2026, 0, 1).getTime();
    const to = new Date(2027, 0, 1).getTime();
    const clock = localClock(from, to);
    const db = new Database(":memory:");
    const read = db.query(`SELECT ${clock.day("$ts")} day, ${clock.dow("$ts")} dow, ${clock.hour("$ts")} hour`);
    const pad = (n: number) => String(n).padStart(2, "0");
    for (let ts = from; ts < to; ts += 17 * 60_000 + 13_000) {
      const d = new Date(ts);
      const expected = { day: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`, dow: d.getDay(), hour: d.getHours() };
      const actual = read.get({ $ts: ts });
      if (JSON.stringify(actual) !== JSON.stringify(expected)) expect({ ts, ...(actual as object) }).toEqual({ ts, ...expected });
    }
  });
}
