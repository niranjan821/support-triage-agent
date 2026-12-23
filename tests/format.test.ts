// Pure helpers from src/cli/format.ts: no database, so they live apart from the CLI tests' Postgres setup.
import { describe, expect, it } from "vitest";
import { formatDuration, parseDuration } from "../src/cli/format.js";

describe("durations", () => {
  it("reads 90s, 2m, 1h, 7d and plain seconds, and nothing else", () => {
    expect(["90s", "2m", "1h", "7d", "120", " 5M "].map(parseDuration)).toEqual([90, 120, 3600, 604800, 120, 300]);
    expect(["", "2 minutes", "-1m", "1.5h", "m"].map(parseDuration)).toEqual([null, null, null, null, null]);
  });
  it("prints at most two units", () => {
    expect([0, 45, 120, 5400, 86399, 604800].map(formatDuration)).toEqual(["0s", "45s", "2m", "1h 30m", "23h 59m", "7d"]);
  });
});
