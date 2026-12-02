import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  type Client,
  type EvaluationContext,
  type EvaluationDetails,
  type EventDetails,
  type FlagValue,
  type JsonValue,
  type Logger,
  OpenFeature,
  ProviderEvents,
} from "@openfeature/server-sdk";
import { SateeProvider } from "../../src/index.ts";
import { type Clock, testClock } from "../../src/provider.ts";

export const suiteFile = (path: string) => new URL(`../conformance-suite/${path}`, import.meta.url);
export const readSuiteJson = <T>(path: string): T => JSON.parse(readFileSync(suiteFile(path), "utf8")) as T;

export type Capability = "status" | "events" | "stale" | "logs" | "non-string-targeting-key";
export const CAPABILITIES: ReadonlySet<Capability> = new Set([
  "status",
  "events",
  "stale",
  "logs",
  "non-string-targeting-key",
]);

type Timer = { at: number; seq: number; fire: () => void };

/** A clock that moves only when the harness moves it. */
export class VirtualClock implements Clock {
  #now = Date.UTC(2026, 10, 30);
  #seq = 0;
  readonly #timers = new Set<Timer>();

  now = () => this.#now;
  setTimeout = (callback: () => void, ms: number) => this.#add(ms, callback);
  clearTimeout = (timer: unknown) => void this.#timers.delete(timer as Timer);
  sleep = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      const timer = this.#add(ms, resolve);
      const abort = () => {
        this.#timers.delete(timer);
        reject(signal.reason);
      };
      signal.addEventListener("abort", abort, { once: true });
    });
  timeoutSignal = (ms: number) => {
    const controller = new AbortController();
    this.#add(ms, () => controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")));
    return controller.signal;
  };

  #add(ms: number, fire: () => void): Timer {
    const timer = { at: this.#now + Math.max(0, ms), seq: this.#seq++, fire };
    this.#timers.add(timer);
    return timer;
  }

  /** Fires the earliest timer due at or before `until`, moving the clock to it. Returns false when none is due. */
  fireNext(until = this.#now): boolean {
    let next: Timer | undefined;
    for (const t of this.#timers) {
      if (t.at <= until && (!next || t.at < next.at || (t.at === next.at && t.seq < next.seq))) next = t;
    }
    if (!next) return false;
    this.#timers.delete(next);
    this.#now = Math.max(this.#now, next.at);
    next.fire();
    return true;
  }

  moveTo(time: number) {
    this.#now = time;
  }

  get pending() {
    return this.#timers.size;
  }
}

type RetryAfter = string | { dateInSeconds: number };
type Answer =
  | { file: { bytes: Uint8Array; etag: string } }
  | { status: number; retryAfter?: RetryAfter }
  | { hang: true };
export type Request = { method: string; url: URL; headers: Headers };

/** Stands in for the global fetch: records each request and answers as the last serve step said. */
export class FakeFlagServer {
  answer: Answer | undefined;
  readonly requests: Request[] = [];
  /** Requests whose answer the provider has not yet read to the end or cancelled. A hanging request is not counted. */
  unfinished = 0;
  /** The wall time a `Retry-After` date counts from. */
  now: () => number = Date.now;

  fetch = async (input: string | URL | globalThis.Request, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers);
    this.requests.push({ method: init?.method ?? "GET", url: new URL(String(input)), headers });
    this.unfinished++;
    const answer = this.answer;
    if (!answer || "hang" in answer) this.unfinished--;
    if (!answer) throw new Error("the scenario served nothing");
    if ("file" in answer) {
      const { bytes, etag } = answer.file;
      if (headers.get("if-none-match") === etag) {
        this.unfinished--;
        return new Response(null, { status: 304, headers: { etag } });
      }
      return this.#answer(bytes, { status: 200, headers: { etag, "content-type": "application/json" } });
    }
    if ("status" in answer) {
      const { status, retryAfter } = answer;
      const headers = new Headers();
      if (typeof retryAfter === "string") headers.set("retry-after", retryAfter);
      else if (retryAfter) {
        assert.equal(this.now() % 1000, 0, "a dateInSeconds Retry-After must be answered on a whole virtual second");
        headers.set("retry-after", new Date(this.now() + retryAfter.dateInSeconds * 1000).toUTCString());
      }
      return this.#answer(new Uint8Array(), { status, headers });
    }
    const signal = init?.signal;
    return new Promise((_, reject) => {
      if (signal?.aborted) reject(signal.reason);
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };

  #answer(bytes: Uint8Array, init: ResponseInit): Response {
    let open = true;
    const finish = () => {
      if (open) this.unfinished--;
      open = false;
    };
    const body = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          if (bytes.length > 0) controller.enqueue(bytes);
        },
        pull: (controller) => {
          controller.close();
          finish();
        },
        cancel: finish,
      },
      { highWaterMark: 0 },
    );
    return new Response(body, init);
  }
}

// Node's log lines carry no category, so the harness tells it by each line's fixed opening words.
const CATEGORIES: [RegExp, string][] = [
  [/^Satee: Could not load flags yet/, "not-ready"],
  [/^Satee: SDK key (not found|no longer valid)/, "key-not-found"],
  [/^Satee: Request refused/, "request-refused"],
  [/^Satee: Could not refresh flags/, "stale"],
  [/^Satee: ignored a flag file/, "file-rejected"],
  [/^Satee: flags for .* are loading again/, "recovered"],
];
export type LogLine = { level: "debug" | "info" | "warn" | "error"; message: string };
export const categoryOf = (message: string) =>
  CATEGORIES.find(([opening]) => opening.test(message))?.[1] ?? `uncategorized: ${message}`;

export function recordingLogger(lines: LogLine[]): Logger {
  const at =
    (level: LogLine["level"]) =>
    (...args: unknown[]) =>
      void lines.push({ level, message: args.join(" ") });
  return { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") };
}

/** Fails if any line names the key, its body, the path ID or the request path. */
export function assertNoLeaks(lines: LogLine[], sdkKey: string, path: string) {
  const secrets = [sdkKey, sdkKey.slice("satee_server_".length), path, path.split("/")[2] ?? path].filter(Boolean);
  for (const { level, message } of lines) {
    for (const secret of secrets) assert.ok(!message.includes(secret), `a ${level} line leaks a secret: ${message}`);
  }
}

type Evaluation = { value: unknown; reason: string; variant?: string; errorCode?: string };
/** `about` names what a generated step checks, so a failure among thousands of steps can be traced to its data. */
export type Step = { step: string; requires?: Capability[]; about?: string; [field: string]: unknown };
export type Scenario = {
  id: string;
  title: string;
  requires?: Capability[];
  sdkKey: string;
  options?: { pollIntervalMs?: number };
  steps: Step[];
};
type ExpectedEvent = { type: string; errorCode?: string; flagsChanged?: string[]; optional?: true };
type SeenEvent = { type: string; errorCode?: string; flagsChanged?: string[] };

const WATCHED = [ProviderEvents.Ready, ProviderEvents.Stale, ProviderEvents.Error, ProviderEvents.ConfigurationChanged];

export type Outcome = { skipped: string[]; failed: string[] };

/**
 * Runs one scenario, recording the provider's log lines into `lines`. A failure in a step named in `known` (as
 * "#7 expectStatus") is recorded and the run goes on; a failure in any other step ends the run.
 */
export async function runScenario(
  scenario: Scenario,
  server: FakeFlagServer,
  lines: LogLine[],
  known: ReadonlySet<string> = new Set(),
): Promise<Outcome> {
  const clock = new VirtualClock();
  server.now = clock.now;
  const events: SeenEvent[] = [];
  const seen = { requests: 0, events: 0, logs: 0 };
  const skipped: string[] = [];
  const failed: string[] = [];
  let client: Client | undefined;
  let startup: "running" | "completed" | undefined;
  const handlers = WATCHED.map(
    (type) =>
      [
        type,
        (details?: EventDetails) =>
          void events.push({
            type,
            errorCode: details?.errorCode as string | undefined,
            flagsChanged: (details as { flagsChanged?: string[] } | undefined)?.flagsChanged,
          }),
      ] as const,
  );

  const progress = () =>
    [
      server.requests.length,
      server.unfinished,
      events.length,
      lines.length,
      clock.pending,
      startup,
      clock.now(),
    ].join();
  // Settled once every answer has been read or cancelled and the work that follows has stopped changing anything.
  const settle = async () => {
    for (let quiet = 0, turns = 0; quiet < 3; turns++) {
      if (turns > 10_000) throw new Error("the provider never settled");
      const before = progress();
      await new Promise((resolve) => setImmediate(resolve));
      const idle = !clock.fireNext() && server.unfinished === 0 && progress() === before;
      quiet = idle ? quiet + 1 : 0;
    }
  };
  const since = (kind: keyof typeof seen, all: { length: number }) => {
    const from = seen[kind];
    seen[kind] = all.length;
    return from;
  };

  try {
    for (const [index, step] of scenario.steps.entries()) {
      const label = `#${index + 1} ${step.step}${step.about ? ` (${step.about})` : ""}`;
      const name = `${scenario.id} ${label}`;
      const missing = step.requires?.filter((c) => !CAPABILITIES.has(c)) ?? [];
      if (missing.length > 0) {
        if (step.step === "expectEvents") since("events", events);
        if (step.step === "expectLogs") since("logs", lines);
        skipped.push(`${label} (needs ${missing.join(", ")})`);
        continue;
      }
      try {
        switch (step.step) {
          case "serve": {
            if (step.file) {
              const { fixture, etag } = step.file as { fixture: string; etag: string };
              const bytes = readFileSync(suiteFile(`fixtures/flag-files/${fixture}`));
              server.answer = { file: { bytes, etag } };
            } else if (step.status) {
              server.answer = { status: step.status as number, retryAfter: step.retryAfter as RetryAfter | undefined };
            } else server.answer = { hang: true };
            break;
          }
          case "start": {
            const provider = new SateeProvider({
              sdkKey: scenario.sdkKey,
              pollIntervalMs: scenario.options?.pollIntervalMs,
              logger: recordingLogger(lines),
              [testClock]: clock,
            } as never);
            startup = "running";
            const ready = OpenFeature.setProviderAndWait(scenario.id, provider);
            client = OpenFeature.getClient(scenario.id);
            for (const [type, handler] of handlers) client.addHandler(type, handler);
            ready.finally(() => (startup = "completed")).catch(() => {});
            break;
          }
          case "advance": {
            const target = clock.now() + (step.ms as number);
            while (clock.fireNext(target)) await settle();
            clock.moveTo(target);
            break;
          }
          case "expectStartup":
            assert.equal(startup === "completed", step.completed, `${name}: startup completed`);
            break;
          case "expectRequests":
            checkRequests(name, step, server.requests.slice(since("requests", server.requests)));
            break;
          case "evaluate":
            await checkEvaluation(name, step, required(client, name));
            break;
          case "expectStatus":
            assert.equal(required(client, name).providerStatus, step.status, `${name}: status`);
            break;
          case "expectEvents":
            checkEvents(name, step.events as ExpectedEvent[], events.slice(since("events", events)));
            break;
          case "expectLogs": {
            const actual = lines
              .slice(since("logs", lines))
              .filter((l) => l.level !== "debug")
              .map((l) => `${l.level} ${categoryOf(l.message)}`);
            const expected = (step.lines as { level: string; category: string }[]).map(
              (l) => `${l.level} ${l.category}`,
            );
            assert.deepEqual(actual.sort(), expected.sort(), `${name}: log lines by level and category`);
            break;
          }
          default:
            throw new Error(`${name}: unknown step`);
        }
      } catch (error) {
        if (!known.has(label)) throw error;
        failed.push(label);
      }
      await settle();
    }
  } finally {
    if (client) for (const [type, handler] of handlers) client.removeHandler(type, handler);
    await OpenFeature.clearProviders();
  }
  return { skipped, failed };
}

function required(client: Client | undefined, name: string): Client {
  if (!client) throw new Error(`${name}: the scenario has not started`);
  return client;
}

function checkRequests(name: string, step: Step, requests: Request[]) {
  if (step.count !== undefined) assert.equal(requests.length, step.count, `${name}: request count`);
  else {
    const [min, max] = [step.min as number, step.max as number];
    assert.ok(requests.length >= min && requests.length <= max, `${name}: ${requests.length} requests`);
  }
  const each = step.each as
    | { path?: string; headers?: Record<string, string | { pattern: string }>; absentHeaders?: string[] }
    | undefined;
  for (const request of requests) {
    if (each?.path !== undefined) {
      assert.equal(request.method, "GET", `${name}: method`);
      assert.equal(request.url.pathname, each.path, `${name}: path`);
      assert.equal(request.url.search, "", `${name}: query string`);
    }
    for (const [header, want] of Object.entries(each?.headers ?? {})) {
      const value = request.headers.get(header);
      if (typeof want === "string") assert.equal(value, want, `${name}: ${header}`);
      else assert.match(value ?? "", new RegExp(want.pattern), `${name}: ${header}`);
    }
    for (const header of each?.absentHeaders ?? []) {
      assert.equal(request.headers.get(header), null, `${name}: ${header} is absent`);
    }
  }
}

async function checkEvaluation(name: string, step: Step, client: Client) {
  const flag = step.flag as string;
  const fallback = step.default;
  // Typed as a string, but the SDK hands a context from JavaScript to the provider as it is.
  const context = "targetingKey" in step ? ({ targetingKey: step.targetingKey } as EvaluationContext) : {};
  const evaluations: Record<string, () => Promise<EvaluationDetails<FlagValue>>> = {
    boolean: () => client.getBooleanDetails(flag, fallback as boolean, context),
    string: () => client.getStringDetails(flag, fallback as string, context),
    number: () => client.getNumberDetails(flag, fallback as number, context),
    object: () => client.getObjectDetails(flag, fallback as JsonValue, context),
  };
  const evaluate = evaluations[step.type as string];
  if (!evaluate) throw new Error(`${name}: unknown type`);
  let timer: NodeJS.Timeout | undefined;
  const tooSlow = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${name}: evaluation did not return`)), 1000);
  });
  const details = await Promise.race([evaluate(), tooSlow]).finally(() => clearTimeout(timer));
  const expect = step.expect as Evaluation;
  assert.deepEqual(details.value, expect.value, `${name}: value`);
  assert.equal(details.reason, expect.reason, `${name}: reason`);
  assert.equal(details.variant || undefined, expect.variant, `${name}: variant`);
  assert.equal(details.errorCode || undefined, expect.errorCode, `${name}: errorCode`);
}

function checkEvents(name: string, expected: ExpectedEvent[], seen: SeenEvent[]) {
  const left = [...seen];
  const matches = (want: ExpectedEvent) => (got: SeenEvent) =>
    got.type === want.type &&
    (want.errorCode === undefined || got.errorCode === want.errorCode) &&
    (want.flagsChanged === undefined ||
      JSON.stringify([...(got.flagsChanged ?? [])].sort()) === JSON.stringify([...want.flagsChanged].sort()));
  // A more specific entry picks first, so a looser one of the same type cannot take the event it needs.
  const specificity = (e: ExpectedEvent) => Number(e.errorCode !== undefined) + Number(e.flagsChanged !== undefined);
  const ordered = [...expected].sort(
    (a, b) => Number(!!a.optional) - Number(!!b.optional) || specificity(b) - specificity(a),
  );
  for (const want of ordered) {
    const at = left.findIndex(matches(want));
    if (at >= 0) left.splice(at, 1);
    else assert.ok(want.optional, `${name}: no ${JSON.stringify(want)} among ${JSON.stringify(seen)}`);
  }
  assert.deepEqual(left, [], `${name}: unexpected events`);
}
