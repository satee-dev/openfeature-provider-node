import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { type EventDetails, type Logger, OpenFeature, ProviderEvents, ProviderStatus } from "@openfeature/server-sdk";
import { SateeProvider } from "../src/index.ts";
import { testTiming } from "../src/provider.ts";
import {
  exampleFlags,
  FIXTURE_PATH_ID,
  FIXTURE_SDK_KEY,
  type FixtureServer,
  payloads,
  startFixtureServer,
} from "./fixture-server.ts";
import { recordingLogger, until } from "./helpers.ts";

const POLL_MS = 20;
const timing = { minPollMs: POLL_MS, startupMs: 200, startupRetryMs: 50, refusedPollMs: 100, staleMarginMs: 300 };
const STALE_BOUND_MS = POLL_MS + timing.refusedPollMs + timing.staleMarginMs;
const NOT_FOUND = "SDK key not found. Check SATEE_SDK_KEY.";
const NO_LONGER_VALID = "SDK key no longer valid";
const REFUSED = "Request refused (403). Check SATEE_SDK_KEY and the base URL.";
const NOT_LOADED = "Could not load flags yet";
const STALE = "Could not refresh flags; serving the last good values";
const watched = [ProviderEvents.Ready, ProviderEvents.Error, ProviderEvents.Stale] as const;

describe("status and events", () => {
  let server: FixtureServer;
  let events: string[];
  let errorCodes: unknown[];
  let logger: Logger;
  let logs: string[];
  const client = () => OpenFeature.getClient("status");
  const handlers = watched.map(
    (type) =>
      [
        type,
        (d?: EventDetails) => {
          events.push(`${type}: ${d?.message ?? ""}`);
          if (type === ProviderEvents.Error) errorCodes.push(d?.errorCode);
        },
      ] as const,
  );
  const provider = (withLogger: Logger = logger, overrides = {}) =>
    new SateeProvider({
      sdkKey: FIXTURE_SDK_KEY,
      baseUrl: server.baseUrl,
      pollIntervalMs: POLL_MS,
      logger: withLogger,
      [testTiming]: { ...timing, ...overrides },
    } as never);
  const start = async (logger?: Logger) => {
    await OpenFeature.setProviderAndWait("status", provider(logger));
    await new Promise((resolve) => setImmediate(resolve));
  };
  const value = () => client().getBooleanDetails("new-checkout", false);
  const eventsOf = (type: ProviderEvents) => events.filter((e) => e.startsWith(`${type}:`));
  const reported = (type: ProviderEvents, ...messages: string[]) => messages.map((m) => `${type}: ${m}`);
  // The SDK emits Ready once initialize resolves; the provider's Error follows on the next tick.
  const failedAtStart = (message: string) => [
    ...reported(ProviderEvents.Ready, ""),
    ...reported(ProviderEvents.Error, message),
  ];
  const morePolls = (count: number) => {
    const target = server.requests.length + count;
    return until(() => server.requests.length >= target, `${count} more polls`);
  };
  const recovered = () => until(() => eventsOf(ProviderEvents.Ready).length === 2, "Ready");

  beforeEach(async () => {
    server = await startFixtureServer();
    events = [];
    errorCodes = [];
    ({ logger, lines: logs } = recordingLogger());
    for (const [type, handler] of handlers) client().addHandler(type, handler);
  });

  afterEach(async () => {
    for (const [type, handler] of handlers) client().removeHandler(type, handler);
    await OpenFeature.clearProviders();
    await server.close();
    const secret = FIXTURE_SDK_KEY.slice("satee_server_".length);
    for (const line of [...logs, ...events]) {
      const leaked = [secret, FIXTURE_PATH_ID, server.baseUrl].some((leak) => line.includes(leak));
      assert.ok(!leaked, `leaks the key, path id or URL: ${line}`);
    }
  });

  it("reports Error once when the start-up window ends without flags, then recovers to Ready", async () => {
    server.respondWith(500);
    await start();
    assert.equal(client().providerStatus, ProviderStatus.ERROR);
    assert.equal((await value()).errorCode, "PROVIDER_NOT_READY");
    await morePolls(5);
    assert.deepEqual(events, failedAtStart(NOT_LOADED));
    assert.deepEqual(errorCodes, ["PROVIDER_NOT_READY"]);
    server.serve(exampleFlags);
    await recovered();
    assert.equal(client().providerStatus, ProviderStatus.READY);
    assert.equal((await value()).value, true);
  });

  it("logs at debug the wait a failed poll's Retry-After asked for", async () => {
    server.respondWith(503, { "retry-after": "120" });
    await start();
    assert.ok(
      logs.some(
        (line) => line.startsWith("debug: Satee: poll failed") && line.endsWith("(HTTP 503, Retry-After 120 s)"),
      ),
    );
  });

  it("still reports Error and Ready when the logger throws, and logs to the console instead", async (t) => {
    const fail = () => {
      throw new Error("logger down");
    };
    const consoleError = t.mock.method(console, "error", () => {});
    server.respondWith(500);
    await start({ debug: fail, info: fail, warn: fail, error: fail });
    assert.deepEqual(events, failedAtStart(NOT_LOADED));
    assert.ok(consoleError.mock.calls.some((call) => String(call.arguments[0]).startsWith("Satee:")));
    await morePolls(3);
    server.serve(exampleFlags);
    await recovered();
  });

  for (const [status, message] of [
    [404, NOT_FOUND],
    [403, REFUSED],
  ] as const) {
    it(`reports a ${status} at start without retrying, polls slowly, and recovers`, async () => {
      server.respondWith(status);
      await start();
      assert.equal(server.requests.length, 1);
      assert.deepEqual(events, failedAtStart(message));
      assert.deepEqual(errorCodes, ["PROVIDER_NOT_READY"]);
      assert.equal((await value()).errorCode, "PROVIDER_NOT_READY");
      const startedAt = Date.now();
      await morePolls(2);
      assert.ok(Date.now() - startedAt >= timing.refusedPollMs * 1.5, "polls once per refusedPollMs");
      assert.deepEqual(events, failedAtStart(message));
      server.serve(exampleFlags);
      await recovered();
      assert.equal((await value()).value, true);
      const recoveredAt = Date.now();
      await morePolls(3);
      assert.ok(Date.now() - recoveredAt < timing.refusedPollMs * 2, "back to the normal interval");
    });
  }

  for (const [status, message] of [
    [404, NO_LONGER_VALID],
    [403, REFUSED],
  ] as const) {
    it(`keeps the last good flags through a ${status} once loaded`, async () => {
      await start();
      server.respondWith(status);
      await until(() => eventsOf(ProviderEvents.Error).length > 0, "Error");
      await morePolls(2);
      assert.deepEqual(eventsOf(ProviderEvents.Error), reported(ProviderEvents.Error, message));
      assert.deepEqual(errorCodes, ["GENERAL"]);
      assert.equal(client().providerStatus, ProviderStatus.ERROR);
      assert.equal((await value()).value, true);
      server.serve(exampleFlags);
      await recovered();
    });
  }

  it("reports Stale once the flags outlive the stale bound, not on a failed poll, then recovers to Ready", async () => {
    const startedAt = Date.now();
    await start();
    server.respondWith(500);
    await morePolls(2);
    assert.deepEqual(eventsOf(ProviderEvents.Stale), [], "failed polls alone report nothing");
    assert.equal(client().providerStatus, ProviderStatus.READY);
    await until(() => eventsOf(ProviderEvents.Stale).length > 0, "Stale");
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed >= STALE_BOUND_MS, `Stale after ${elapsed} ms, before the bound`);
    assert.ok(
      logs.includes(`warn: Satee: ${STALE} (key ending 4Pj6, HTTP 500)`),
      "the Stale line names the last failure",
    );
    await morePolls(3);
    assert.deepEqual(eventsOf(ProviderEvents.Stale), reported(ProviderEvents.Stale, STALE));
    assert.equal(client().providerStatus, ProviderStatus.STALE);
    assert.equal((await value()).value, true);
    server.serve(exampleFlags);
    await recovered();
    assert.equal(client().providerStatus, ProviderStatus.READY);
  });

  it("escalates Stale to Error, logs a new refusal without a second Error, and never falls back to Stale", async () => {
    await start();
    server.respondWith(500);
    await until(() => eventsOf(ProviderEvents.Stale).length > 0, "Stale");
    server.respondWith(403);
    await until(() => eventsOf(ProviderEvents.Error).length === 1, "Error for the 403");
    server.respondWith(404);
    const loggedNoLongerValid = () =>
      logs.filter((line) => line.startsWith("error: ") && line.includes(NO_LONGER_VALID)).length;
    await until(() => loggedNoLongerValid() === 1, "the 404 logged");
    server.respondWith(500);
    await morePolls(3);
    server.respondWith(404);
    await morePolls(2);
    assert.equal(loggedNoLongerValid(), 1);
    assert.deepEqual(events, [
      ...reported(ProviderEvents.Ready, ""),
      ...reported(ProviderEvents.Stale, STALE),
      ...reported(ProviderEvents.Error, REFUSED),
    ]);
  });

  describe("across a restart", () => {
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    it("counts the held flags' age from their last success, not from the restart", async () => {
      const restarted = provider(logger, { startupMs: 50 });
      await OpenFeature.setProviderAndWait("status", restarted);
      server.respondWith(500);
      await sleep(250);
      await restarted.onClose();
      const restartedAt = Date.now();
      await restarted.initialize();
      await until(() => eventsOf(ProviderEvents.Stale).length > 0, "Stale");
      const sinceRestart = Date.now() - restartedAt;
      assert.ok(
        sinceRestart < STALE_BOUND_MS,
        `Stale ${sinceRestart} ms after the restart, as if its age started there`,
      );
      assert.equal(client().providerStatus, ProviderStatus.STALE);
    });

    it("reports flags that outlived the bound Stale only after the restart is reported", async () => {
      const restarted = provider();
      await OpenFeature.setProviderAndWait("status", restarted);
      server.respondWith(500);
      await until(() => eventsOf(ProviderEvents.Stale).length === 1, "Stale");
      await restarted.onClose();
      await restarted.initialize();
      assert.equal(eventsOf(ProviderEvents.Stale).length, 1, "no Stale before the start is reported");
      await until(() => eventsOf(ProviderEvents.Stale).length === 2, "Stale after the restart");
    });
  });

  it("reports an ignored file once, however often it is served, and keeps the last good flags", async () => {
    await start();
    server.serve("{ not json");
    await morePolls(4);
    assert.equal(logs.filter((line) => line.includes("ignored a flag file")).length, 1);
    assert.equal((await value()).value, true);
  });

  it("warns once about a file with a flag in the wrong shape, and keeps the last good flags", async () => {
    await start();
    server.serve(
      payloads.revision(43, (file) => {
        file.flags["new-checkout"] = { state: "BROKEN", variants: { on: true, off: false }, defaultVariant: "off" };
      }),
    );
    await morePolls(4);
    assert.deepEqual(
      logs.filter((line) => !line.startsWith("debug: ")),
      ['warn: Satee: ignored a flag file for key ending 4Pj6 (flag "new-checkout" is not a Satee flag)'],
    );
    assert.equal((await value()).value, true);
  });
});
