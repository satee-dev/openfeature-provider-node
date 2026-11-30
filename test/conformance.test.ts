import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, it, type TestContext } from "node:test";
import { OpenFeature } from "@openfeature/server-sdk";
import { flagFilePath } from "../src/flag-file.ts";
import { SateeProvider } from "../src/index.ts";
import { sha256Hex, testClock } from "../src/provider.ts";
import {
  assertNoLeaks,
  CAPABILITIES,
  type Capability,
  FakeFlagServer,
  type LogLine,
  readSuiteJson,
  recordingLogger,
  runScenario,
  type Scenario,
  type Step,
  suiteFile,
  VirtualClock,
} from "./conformance/harness.ts";

// Where Node does not pass the suite yet. A check with `steps` fails only if
// a step outside that list fails, or a listed step passes; a check without `steps` runs as a todo as a whole.
const ISSUE = "https://github.com/satee-dev/openfeature-provider-node/issues/32";
type Known = { reason: string; steps?: string[] };
const ENV_KEY = "does not read SATEE_SDK_KEY";
const MISSING_KEY = "words a missing key the same as an invalid one";
const STALE_LATE = "reports STALE only 60 s after the last success, not on the first failure";
const LAX_FILE = "accepts a file SPEC.md rejects";
const ERROR_AGAIN = "emits PROVIDER_ERROR again for a key error while already in ERROR";
const BACKOFF_KEPT = "keeps the 60 s back-off after a later failure that is not a key error";
const FLAGS_CHANGED_DISABLED = "names a DISABLED flag whose defaultVariant changed in flagsChanged";
const STARTUP_EARLY = "ends startup after the last attempt that fits, before the 5 s wait runs out";
const CHANGED_ON_FIRST_FILE = "emits PROVIDER_CONFIGURATION_CHANGED for the first file after a failed startup";
const LATE_REQUEST_ABANDONED = "abandons the request in flight when the startup wait runs out";
const RETRY_AFTER = "does not read Retry-After";
const KNOWN_FAILURES: Record<string, Known> = {
  "server-key-from-env": { reason: ENV_KEY },
  "client-key-from-env": { reason: ENV_KEY },
  "no-key": { reason: MISSING_KEY },
  "broken/truncated.json": { reason: STALE_LATE, steps: ["#9 expectStatus"] },
  "broken/html.json": { reason: STALE_LATE, steps: ["#9 expectStatus"] },
  "broken/array.json": { reason: STALE_LATE, steps: ["#9 expectStatus"] },
  "broken/missing-flags.json": { reason: STALE_LATE, steps: ["#9 expectStatus"] },
  "broken/flags-array.json": { reason: STALE_LATE, steps: ["#9 expectStatus"] },
  "broken/missing-metadata.json": { reason: STALE_LATE, steps: ["#9 expectStatus"] },
  "broken/revision-missing.json": { reason: STALE_LATE, steps: ["#9 expectStatus"] },
  "broken/revision-string.json": { reason: STALE_LATE, steps: ["#9 expectStatus"] },
  "broken/revision-fraction.json": { reason: STALE_LATE, steps: ["#9 expectStatus"] },
  "broken/missing-off-variant.json": { reason: LAX_FILE, steps: ["#8 evaluate", "#9 expectStatus"] },
  "broken/variant-not-boolean.json": { reason: LAX_FILE, steps: ["#8 evaluate", "#9 expectStatus"] },
  "broken/extra-variant.json": { reason: LAX_FILE, steps: ["#8 evaluate", "#9 expectStatus"] },
  "broken/default-not-in-variants.json": { reason: STALE_LATE, steps: ["#9 expectStatus"] },
  "broken/default-variant-missing.json": { reason: STALE_LATE, steps: ["#9 expectStatus"] },
  "broken/state-missing.json": { reason: STALE_LATE, steps: ["#9 expectStatus"] },
  "broken/targeting.json": { reason: STALE_LATE, steps: ["#9 expectStatus"] },
  "broken/targeting-empty.json": { reason: LAX_FILE, steps: ["#8 evaluate", "#9 expectStatus"] },
  "broken/duplicate-flag.json": { reason: LAX_FILE, steps: ["#8 evaluate", "#9 expectStatus"] },
  "broken/duplicate-revision.json": { reason: LAX_FILE, steps: ["#8 evaluate", "#9 expectStatus"] },
  "broken/duplicate-escaped.json": { reason: LAX_FILE, steps: ["#8 evaluate", "#9 expectStatus"] },
  "broken/duplicate-published-at.json": { reason: LAX_FILE, steps: ["#8 evaluate", "#9 expectStatus"] },
  "broken/duplicate-in-unread-array.json": { reason: LAX_FILE, steps: ["#8 evaluate", "#9 expectStatus"] },
  "broken/revision-negative.json": { reason: STALE_LATE, steps: ["#9 expectStatus"] },
  "broken/revision-too-large.json": { reason: LAX_FILE, steps: ["#8 evaluate", "#9 expectStatus"] },
  "broken/metadata-array.json": { reason: STALE_LATE, steps: ["#9 expectStatus"] },
  "broken/flag-not-object.json": { reason: STALE_LATE, steps: ["#9 expectStatus"] },
  "broken/variants-missing.json": { reason: STALE_LATE, steps: ["#9 expectStatus"] },
  "broken/state-lower-case.json": { reason: STALE_LATE, steps: ["#9 expectStatus"] },
  "broken/variants-numbers.json": { reason: LAX_FILE, steps: ["#8 evaluate", "#9 expectStatus"] },
  "flags-change": { reason: FLAGS_CHANGED_DISABLED, steps: ["#32 expectEvents"] },
  "key-error-after-failed-start": { reason: ERROR_AGAIN, steps: ["#13 expectEvents"] },
  "key-errors-while-failing": {
    reason: `${STALE_LATE}; ${BACKOFF_KEPT}`,
    steps: [
      "#11 expectStatus",
      "#12 expectEvents",
      "#13 expectLogs",
      "#33 expectRequests",
      "#36 expectLogs",
      "#38 expectRequests",
      "#40 expectRequests",
      "#41 expectEvents",
      "#42 expectLogs",
    ],
  },
  "poll-429": {
    reason: STALE_LATE,
    steps: ["#11 expectStatus", "#12 expectEvents", "#13 expectLogs", "#25 expectEvents", "#26 expectLogs"],
  },
  "poll-5xx": {
    reason: STALE_LATE,
    steps: [
      "#11 expectStatus",
      "#12 expectEvents",
      "#13 expectLogs",
      "#20 expectStatus",
      "#28 expectEvents",
      "#29 expectLogs",
    ],
  },
  "poll-broken-json": {
    reason: STALE_LATE,
    steps: [
      "#11 expectStatus",
      "#12 expectEvents",
      "#13 expectLogs",
      "#18 expectStatus",
      "#26 expectEvents",
      "#27 expectLogs",
    ],
  },
  "poll-lower-revision": {
    reason: STALE_LATE,
    steps: ["#11 expectStatus", "#12 expectEvents", "#13 expectLogs", "#18 expectStatus"],
  },
  "poll-missing-variant": {
    reason: `${STALE_LATE}; ${LAX_FILE}`,
    steps: [
      "#11 expectStatus",
      "#12 expectEvents",
      "#13 expectLogs",
      "#14 evaluate",
      "#15 evaluate",
      "#18 expectStatus",
      "#21 evaluate",
    ],
  },
  "poll-timeout": {
    reason: STALE_LATE,
    steps: ["#17 expectStatus", "#18 expectEvents", "#19 expectLogs", "#27 expectEvents", "#28 expectLogs"],
  },
  "poll-retry-after-cap": {
    reason: `${STALE_LATE}; ${RETRY_AFTER}`,
    steps: [
      "#11 expectStatus",
      "#12 expectEvents",
      "#13 expectLogs",
      "#16 expectRequests",
      "#20 expectEvents",
      "#21 expectLogs",
      "#24 expectRequests",
      "#29 expectRequests",
    ],
  },
  "poll-retry-after-date": {
    reason: `${STALE_LATE}; ${RETRY_AFTER}`,
    steps: [
      "#11 expectStatus",
      "#12 expectEvents",
      "#13 expectLogs",
      "#16 expectRequests",
      "#23 expectRequests",
      "#27 expectEvents",
      "#28 expectLogs",
    ],
  },
  "poll-retry-after-ignored": {
    reason: STALE_LATE,
    steps: ["#11 expectStatus", "#12 expectEvents", "#13 expectLogs", "#79 expectEvents", "#80 expectLogs"],
  },
  "poll-retry-after-other-5xx": {
    reason: STALE_LATE,
    steps: ["#11 expectStatus", "#12 expectEvents", "#13 expectLogs", "#32 expectEvents", "#33 expectLogs"],
  },
  "poll-retry-after-seconds": {
    reason: `${STALE_LATE}; ${RETRY_AFTER}`,
    steps: [
      "#11 expectStatus",
      "#12 expectEvents",
      "#13 expectLogs",
      "#16 expectRequests",
      "#23 expectRequests",
      "#27 expectEvents",
      "#28 expectLogs",
    ],
  },
  "startup-late-request": { reason: LATE_REQUEST_ABANDONED, steps: ["#17 expectRequests", "#22 expectRequests"] },
  "startup-past-wait": {
    reason: `${STARTUP_EARLY}; ${CHANGED_ON_FIRST_FILE}`,
    steps: ["#5 expectStartup", "#16 expectEvents"],
  },
  "startup-retry-after": { reason: RETRY_AFTER, steps: ["#5 expectRequests"] },
  "startup-retry-after-past-wait": {
    reason: `${RETRY_AFTER}; ${STARTUP_EARLY}; ${CHANGED_ON_FIRST_FILE}`,
    steps: ["#5 expectRequests", "#6 expectStartup", "#14 expectRequests", "#16 expectRequests", "#18 expectEvents"],
  },
};

const pathOf = (sdkKey: string) => flagFilePath(sdkKey.slice("satee_server_".length), sha256Hex);
const registered = new Set<string>();

let savedEnvKey: string | undefined;
beforeEach(() => {
  savedEnvKey = process.env.SATEE_SDK_KEY;
  delete process.env.SATEE_SDK_KEY;
});
afterEach(() => {
  if (savedEnvKey === undefined) delete process.env.SATEE_SDK_KEY;
  else process.env.SATEE_SDK_KEY = savedEnvKey;
});

/**
 * Registers a check, then a leak check on the lines it logged. The leak check is never a todo, so a known
 * disagreement cannot hide a leak.
 */
function check(
  id: string,
  title: string,
  requires: Capability[] | undefined,
  keys: string[],
  run: (t: TestContext, lines: LogLine[], known: Known | undefined) => Promise<void>,
) {
  registered.add(id);
  const lacking = requires?.filter((c) => !CAPABILITIES.has(c)) ?? [];
  const skip = lacking.length > 0 ? { skip: `needs ${lacking.join(", ")}` } : undefined;
  const known = KNOWN_FAILURES[id];
  const lines: LogLine[] = [];
  it(title, skip ?? {}, async (t) => {
    if (!known || known.steps) return run(t, lines, known);
    const failure = await run(t, lines, known).then(
      () => undefined,
      (error: unknown) => error,
    );
    assert.ok(failure, "listed in KNOWN_FAILURES but now passes");
    t.diagnostic(String(failure));
    t.todo(`${known.reason} (${ISSUE})`);
  });
  it(`${title}: no leaks`, skip ?? (CAPABILITIES.has("logs") ? {} : { skip: "needs logs" }), async () => {
    for (const key of keys) assertNoLeaks(lines, key, await pathOf(key.trim()));
  });
}

async function runChecked(t: TestContext, scenario: Scenario, lines: LogLine[], known: Known | undefined) {
  const server = new FakeFlagServer();
  t.mock.method(globalThis, "fetch", (...args: Parameters<typeof fetch>) => server.fetch(...args));
  const listed = new Set(known?.steps ?? []);
  const { skipped, failed } = await runScenario(scenario, server, lines, listed);
  const ran = (label: string) => !skipped.some((s) => s.startsWith(`${label} `));
  const nowPassing = [...listed].filter((label) => ran(label) && !failed.includes(label));
  assert.deepEqual(nowPassing, [], "steps listed in KNOWN_FAILURES that now pass");
  for (const step of skipped) t.diagnostic(`skipped ${step}`);
  if (failed.length > 0) t.todo(`${known?.reason}: ${failed.join(", ")} (${ISSUE})`);
  else if (skipped.length > 0) t.todo(`skipped ${skipped.length} step(s) for missing capabilities`);
}

type KeyVector = {
  id: string;
  option?: string;
  env?: string;
  expect: { outcome: "accepted"; path: string } | { outcome: "rejected"; errors: string[] };
};

function configurationError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message.startsWith("This is a browser key")) return "client-key";
  // Node words a missing key and a malformed one the same way.
  if (message.startsWith("Satee SDK key is missing or is not a server key")) return "invalid";
  return `unrecognized: ${message}`;
}

async function firstRequest(server: FakeFlagServer) {
  for (let turns = 0; server.requests.length === 0; turns++) {
    if (turns > 10_000) assert.fail("the provider sent no request");
    await new Promise((resolve) => setImmediate(resolve));
  }
  return server.requests[0];
}

describe("conformance: key vectors", () => {
  for (const vector of readSuiteJson<{ vectors: KeyVector[] }>("vectors/keys.json").vectors) {
    const keys = [vector.option, vector.env].filter((k): k is string => !!k).flatMap((k) => [k, k.trim()]);
    check(vector.id, vector.id, undefined, keys, async (t, lines) => {
      if (vector.env !== undefined) process.env.SATEE_SDK_KEY = vector.env;
      const server = new FakeFlagServer();
      server.answer = { status: 503 };
      t.mock.method(globalThis, "fetch", server.fetch);
      const options: Record<string | symbol, unknown> = {
        logger: recordingLogger(lines),
        [testClock]: new VirtualClock(),
      };
      if (vector.option !== undefined) options.sdkKey = vector.option;
      let provider: SateeProvider | undefined;
      let error: unknown;
      try {
        provider = new SateeProvider(options as never);
      } catch (e) {
        error = e;
      }
      if (vector.expect.outcome === "rejected") {
        assert.ok(error, "creating the provider fails");
        assert.ok(vector.expect.errors.includes(configurationError(error)), configurationError(error));
        assert.equal(server.requests.length, 0, "no request before failing");
        return;
      }
      assert.equal(error, undefined, "creating the provider succeeds");
      try {
        OpenFeature.setProviderAndWait(vector.id, provider as SateeProvider).catch(() => {});
        assert.equal((await firstRequest(server))?.url.pathname, vector.expect.path);
      } finally {
        await OpenFeature.clearProviders();
      }
    });
  }
});

describe("conformance: path IDs", () => {
  type PathVector = { body: string; pathId: string; path: string };
  for (const vector of readSuiteJson<{ vectors: PathVector[] }>("vectors/path-ids.json").vectors) {
    it(vector.body, async () => {
      const path = await flagFilePath(vector.body, sha256Hex);
      assert.equal(path, vector.path);
      assert.equal(path.split("/")[2], vector.pathId);
    });
  }
});

type Expected = { value?: unknown; variant?: string; reason: string };
type Fixture =
  | { file: string; expect: "accepted"; flags: Record<string, Expected>; absent?: string[] }
  | { file: string; expect: "rejected"; rule: string };
type FlagDefinition = { state: string; variants: Record<string, boolean>; defaultVariant: string };

const FIXTURE_KEY = "satee_server_7Rq2mXv9KpL4nTz8WbY3cHd6";

const flagsOf = (fixture: string) =>
  (
    JSON.parse(readFileSync(suiteFile(`fixtures/flag-files/${fixture}`), "utf8")) as {
      flags: Record<string, FlagDefinition>;
    }
  ).flags;

/** Evaluates each listed flag with a default that differs from the flag's value, so the result shows which was used. */
function evaluationSteps(fixture: string, flags: Record<string, Expected>, absent: string[]): Step[] {
  const definitions = flagsOf(fixture);
  const present = Object.entries(flags).map(([flag, want]): Step => {
    if (want.reason === "DISABLED") {
      const definition = definitions[flag] as FlagDefinition;
      const fallback = !definition.variants[definition.defaultVariant];
      return {
        step: "evaluate",
        flag,
        type: "boolean",
        default: fallback,
        expect: { value: fallback, reason: "DISABLED" },
      };
    }
    return { step: "evaluate", flag, type: "boolean", default: !want.value, expect: want };
  });
  const missing = absent.map(
    (flag): Step => ({
      step: "evaluate",
      flag,
      type: "boolean",
      default: false,
      expect: { value: false, reason: "ERROR", errorCode: "FLAG_NOT_FOUND" },
    }),
  );
  return [...present, ...missing];
}

/** Evaluates each flag of a valid file as SPEC.md's evaluation table says. */
function expectedFlags(fixture: string): Record<string, Expected> {
  return Object.fromEntries(
    Object.entries(flagsOf(fixture)).map(([key, flag]) => [
      key,
      flag.state === "DISABLED"
        ? { reason: "DISABLED" }
        : { value: flag.variants[flag.defaultVariant], variant: flag.defaultVariant, reason: "STATIC" },
    ]),
  );
}

describe("conformance: flag file fixtures", () => {
  const manifest = readSuiteJson<{ base: string; fixtures: Fixture[] }>("fixtures/flag-files/manifest.json");
  for (const fixture of manifest.fixtures) {
    const scenario: Scenario = {
      id: fixture.file,
      title: fixture.file,
      requires: fixture.expect === "rejected" ? ["stale"] : undefined,
      sdkKey: FIXTURE_KEY,
      steps: [
        { step: "serve", file: { fixture: manifest.base, etag: '"base"' } },
        { step: "start" },
        { step: "expectStartup", completed: true },
        { step: "expectRequests", count: 1 },
        { step: "serve", file: { fixture: fixture.file, etag: '"fixture"' } },
        { step: "advance", ms: 5000 },
        { step: "expectRequests", count: 1 },
        ...(fixture.expect === "accepted"
          ? evaluationSteps(fixture.file, fixture.flags, fixture.absent ?? [])
          : [
              ...evaluationSteps(manifest.base, expectedFlags(manifest.base), []),
              { step: "expectStatus", status: "STALE", requires: ["status"] } as Step,
            ]),
      ],
    };
    check(fixture.file, fixture.file, scenario.requires, [FIXTURE_KEY], (t, lines, known) =>
      runChecked(t, scenario, lines, known),
    );
  }
});

describe("conformance: scenarios", () => {
  const dir = suiteFile("scenarios/");
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
    const scenario = JSON.parse(readFileSync(new URL(file, dir), "utf8")) as Scenario;
    check(scenario.id, `${scenario.id}: ${scenario.title}`, scenario.requires, [scenario.sdkKey], (t, lines, known) =>
      runChecked(t, scenario, lines, known),
    );
  }
});

it("every known failure names a conformance check", () => {
  assert.deepEqual(
    Object.keys(KNOWN_FAILURES).filter((id) => !registered.has(id)),
    [],
  );
});
