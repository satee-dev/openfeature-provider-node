import assert from "node:assert/strict";
import { it } from "node:test";
import { retryAfterMs } from "../src/retry-after.ts";

const now = Date.UTC(2026, 10, 30, 0, 0, 0);

for (const [header, wait] of [
  ["120", 120_000],
  ["0", 0],
  ["Mon, 30 Nov 2026 00:00:30 GMT", 30_000],
  ["Sun, 29 Nov 2026 23:59:00 GMT", -60_000],
] as const) {
  it(`reads ${JSON.stringify(header)} as a ${wait} ms wait`, () => {
    assert.equal(retryAfterMs(header, now), wait);
  });
}

it("reads a number of seconds too large for a timer as a wait longer than any cap", () => {
  assert.ok((retryAfterMs("99999999999999999999", now) ?? 0) > 2 ** 31);
  assert.equal(retryAfterMs("9".repeat(400), now), Number.POSITIVE_INFINITY);
});

for (const header of [
  null,
  "",
  "soon",
  "1.5",
  "20abc",
  "1e2",
  "+30",
  "30s",
  "-5",
  "2999-01-01T00:00:00Z",
  "Sun, 30 Nov 2026 00:00:30 GMT",
  "Mon, 31 Feb 2026 00:00:30 GMT",
  "Monday, 30-Nov-26 00:00:30 GMT",
  "Mon Nov 30 00:00:30 2026",
]) {
  it(`ignores ${JSON.stringify(header)}`, () => {
    assert.equal(retryAfterMs(header, now), undefined);
  });
}
