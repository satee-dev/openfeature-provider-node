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
const ISSUE = "https://github.com/satee-dev/satee-openfeature-provider-node/issues/32";
type Known = { reason: string; steps?: string[] };
const KNOWN_FAILURES: Record<string, Known> = {};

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
  if (message.startsWith("Satee SDK key is missing")) return "missing";
  if (message.startsWith("Satee SDK key is not a server key")) return "invalid";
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

type Expected = { value?: unknown; variant?: string; reason: string; rollout?: number };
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

type Variant = "on" | "off";
type RolloutVectors = {
  flags: { flag: string; vectors: { id: string; targetingKey: string; expect: Record<string, Variant> }[] }[];
  keyless: { id: string; targetingKey?: unknown; requires?: Capability[] }[];
};
type ManyKeys = {
  flag: string;
  shares: number[];
  vectors: { targetingKey: string; expect: Record<string, Variant> }[];
};
const rolloutVectors = readSuiteJson<RolloutVectors>("vectors/rollout.json");
const manyKeys = readSuiteJson<ManyKeys>("vectors/rollout-10000.json");

/** Evaluates a flag rolled out to `share` with every targeting key and keyless context the vectors list for it. */
function rolloutSteps(flag: string, share: number): Step[] {
  const vectors = rolloutVectors.flags.find((f) => f.flag === flag)?.vectors;
  if (!vectors) throw new Error(`vectors/rollout.json has no flag ${flag}`);
  const many = manyKeys.flag === flag && manyKeys.shares.includes(share) ? manyKeys.vectors : [];
  const keyed = [...vectors, ...many.map((v) => ({ ...v, id: v.targetingKey }))];
  const bucketed = keyed.map(({ id, targetingKey, expect }): Step => {
    const variant = expect[share];
    if (!variant) throw new Error(`the rollout vectors have no share ${share} for ${flag} ${id}`);
    const value = variant === "on";
    return {
      step: "evaluate",
      about: `${flag} ${id}`,
      flag,
      type: "boolean",
      targetingKey,
      default: !value,
      expect: { value, variant, reason: "TARGETING_MATCH" },
    };
  });
  const keyless = rolloutVectors.keyless.map(
    (context): Step => ({
      step: "evaluate",
      about: `${flag} ${context.id}`,
      flag,
      type: "boolean",
      ...("targetingKey" in context ? { targetingKey: context.targetingKey } : {}),
      ...(context.requires ? { requires: context.requires } : {}),
      default: true,
      expect: { value: false, variant: "off", reason: "DEFAULT" },
    }),
  );
  return [...bucketed, ...keyless];
}

/** Evaluates each listed flag with a default that differs from the flag's value, so the result shows which was used. */
function evaluationSteps(fixture: string, flags: Record<string, Expected>, absent: string[]): Step[] {
  const definitions = flagsOf(fixture);
  const present = Object.entries(flags).flatMap(([flag, want]): Step[] => {
    if (want.rollout !== undefined) return rolloutSteps(flag, want.rollout);
    if (want.reason === "DISABLED") {
      const definition = definitions[flag] as FlagDefinition;
      const fallback = !definition.variants[definition.defaultVariant];
      return [
        {
          step: "evaluate",
          flag,
          type: "boolean",
          default: fallback,
          expect: { value: fallback, reason: "DISABLED" },
        },
      ];
    }
    return [{ step: "evaluate", flag, type: "boolean", default: !want.value, expect: want }];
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
              { step: "expectStatus", status: "READY", requires: ["status"] } as Step,
              { step: "expectLogs", lines: [{ level: "warn", category: "file-rejected" }], requires: ["logs"] } as Step,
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
