import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { afterEach, beforeEach, describe, it } from "node:test";
import { promisify } from "node:util";
import { type EventDetails, OpenFeature, ProviderEvents } from "@openfeature/server-sdk";
import { SateeProvider } from "../src/index.ts";
import { testTiming } from "../src/provider.ts";
import {
  exampleFlags,
  FIXTURE_PATH,
  FIXTURE_SDK_KEY,
  type FixtureServer,
  payloads,
  startFixtureServer,
} from "./fixture-server.ts";
import { silentLogger, until } from "./helpers.ts";

const POLL_MS = 20;
const ON = { state: "ENABLED", variants: { on: true, off: false }, defaultVariant: "on" };

describe("polling", () => {
  let server: FixtureServer;
  let changes: string[][];
  const client = () => OpenFeature.getClient("polling");
  const onChange = (details?: EventDetails) => changes.push((details?.flagsChanged as string[] | undefined) ?? []);
  const startProvider = async (options: Partial<ConstructorParameters<typeof SateeProvider>[0]> = {}) => {
    const provider = new SateeProvider({
      sdkKey: FIXTURE_SDK_KEY,
      baseUrl: server.baseUrl,
      pollIntervalMs: POLL_MS,
      logger: silentLogger,
      [testTiming]: { minPollMs: POLL_MS, startupMs: 1000, startupRetryMs: 20 },
      ...options,
    } as ConstructorParameters<typeof SateeProvider>[0]);
    await OpenFeature.setProviderAndWait("polling", provider);
    return provider;
  };
  const currentEtag = async () => (await fetch(`${server.baseUrl}${FIXTURE_PATH}`)).headers.get("etag") ?? "";
  const pollsAfter = async (count: number) => {
    const target = server.requests.length + count;
    await until(() => server.requests.length >= target, `${count} more polls`);
  };

  beforeEach(async () => {
    server = await startFixtureServer();
    changes = [];
    client().addHandler(ProviderEvents.ConfigurationChanged, onChange);
  });

  afterEach(async () => {
    client().removeHandler(ProviderEvents.ConfigurationChanged, onChange);
    await OpenFeature.close();
    await server.close();
  });

  describe("once flags are loaded", () => {
    beforeEach(() => startProvider());

    it("revalidates with the held ETag and keeps the flags on 304", async () => {
      const etag = await currentEtag();
      await pollsAfter(2);
      assert.equal(server.requests.at(-1)?.headers["if-none-match"], etag);
      assert.equal(await client().getBooleanValue("new-checkout", false), true);
      assert.deepEqual(changes, []);
    });

    it("swaps in a higher revision and names exactly the flags that changed", async () => {
      server.serve(
        payloads.revision(43, (file) => {
          file.flags["beta-banner"] = ON;
          file.flags.added = { state: "ENABLED", variants: { on: true, off: false }, defaultVariant: "on" };
        }),
      );
      await until(() => changes.length > 0, "ConfigurationChanged");
      await pollsAfter(2);
      assert.equal(changes.length, 1);
      assert.deepEqual([...(changes[0] ?? [])].sort(), ["added", "beta-banner"]);
      assert.equal(await client().getBooleanValue("beta-banner", false), true);
    });

    for (const [name, edit] of [
      ["is removed", (file) => delete file.flags["beta-banner"]],
      ["is disabled", (file) => (file.flags["beta-banner"] = { ...ON, state: "DISABLED", defaultVariant: "off" })],
    ] as const satisfies readonly [string, Parameters<typeof payloads.revision>[1]][]) {
      it(`names a flag as changed when it ${name}`, async () => {
        server.serve(payloads.revision(43, edit));
        await until(() => changes.length > 0, "ConfigurationChanged");
        await pollsAfter(2);
        assert.deepEqual(changes, [["beta-banner"]]);
      });
    }

    it("does not name a disabled flag's default or a flag's metadata as a change", async () => {
      const dark = { state: "DISABLED", variants: { on: true, off: false }, defaultVariant: "off" };
      server.serve(payloads.revision(43, (file) => (file.flags.dark = dark)));
      await until(() => changes.length > 0, "ConfigurationChanged");
      server.serve(
        payloads.revision(44, (file) => {
          file.flags.dark = { ...dark, defaultVariant: "on" };
          file.flags["new-checkout"] = { ...ON, metadata: { owner: "web" } } as typeof ON;
          file.flags["beta-banner"] = ON;
        }),
      );
      await until(() => changes.length > 1, "a second ConfigurationChanged");
      await pollsAfter(2);
      assert.deepEqual(changes, [["dark"], ["beta-banner"]]);
    });

    it("accepts a file with the same revision", async () => {
      server.serve(payloads.revision(42, (file) => (file.flags["beta-banner"] = ON)));
      await until(() => changes.length > 0, "ConfigurationChanged");
      assert.equal(await client().getBooleanValue("beta-banner", false), true);
    });

    it("emits nothing when a new revision leaves every flag as it was", async () => {
      server.serve(payloads.revision(43));
      const etag = await currentEtag();
      await pollsAfter(3);
      assert.equal(server.requests.at(-1)?.headers["if-none-match"], etag);
      assert.deepEqual(changes, []);
    });

    it("does not read a rejected file served again, and loads the next new file", async () => {
      server.serve("{ not json");
      await pollsAfter(2);
      // Reading this body would hold each poll until the request times out.
      server.stallBody();
      await pollsAfter(3);
      server.serve(payloads.revision(43, (file) => (file.flags["beta-banner"] = ON)));
      await until(() => changes.length > 0, "ConfigurationChanged");
      assert.equal(await client().getBooleanValue("beta-banner", false), true);
    });

    it("ignores a 200 that carries the ETag it already holds", async () => {
      const etag = await currentEtag();
      server.serve(
        payloads.revision(43, (file) => {
          file.flags["new-checkout"] = { state: "ENABLED", variants: { on: true, off: false }, defaultVariant: "off" };
        }),
        { etag, ignoreIfNoneMatch: true },
      );
      await pollsAfter(3);
      assert.equal(await client().getBooleanValue("new-checkout", false), true);
      assert.deepEqual(changes, []);
    });

    for (const [name, body] of [
      ["broken JSON", payloads.brokenJson],
      ["a defaultVariant missing from variants", payloads.flagWithoutVariant],
      [
        "a flag in an unknown state",
        payloads.revision(43, (file) => (file.flags["beta-banner"] = { ...ON, state: "BROKEN" })),
      ],
      [
        "a flag without a state",
        payloads.revision(43, (file) => {
          file.flags["beta-banner"] = { ...ON };
          delete (file.flags["beta-banner"] as { state?: string }).state;
        }),
      ],
      ["no revision", payloads.withoutRevision],
      ["a lower revision", payloads.lowerRevision],
      ["a fractional revision", payloads.revision(42.5, (file) => (file.flags["beta-banner"] = ON))],
      [
        "a revision given as a string",
        payloads.revision(43, (file) => {
          file.metadata.revision = "43";
          file.flags["beta-banner"] = ON;
        }),
      ],
    ] as const) {
      it(`keeps the held flags when the next file has ${name}`, async () => {
        server.serve(body);
        await pollsAfter(3);
        assert.equal(await client().getBooleanValue("beta-banner", true), false);
        assert.deepEqual(changes, []);
      });
    }

    it("keeps the held flags through a server error", async () => {
      server.respondWith(500);
      await pollsAfter(3);
      assert.equal(await client().getBooleanValue("new-checkout", false), true);
    });

    it("stops polling and abandons an in-flight request when closed", async () => {
      server.respondSlowly(10_000);
      await pollsAfter(1);
      await OpenFeature.close();
      await until(() => server.requests.at(-1)?.abandoned === true, "the request to be abandoned");
      const seen = server.requests.length;
      // Long enough for a timer that survived close to fire several times.
      await new Promise((resolve) => setTimeout(resolve, POLL_MS * 5));
      assert.equal(server.requests.length, seen);
    });
  });

  it("runs a single polling loop after a close and a restart", async () => {
    const provider = await startProvider();
    server.respondSlowly(10_000);
    await pollsAfter(1);
    server.serve(exampleFlags);
    provider.onClose();
    await provider.initialize();
    const seen = server.requests.length;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS * 10));
    const polls = server.requests.length - seen;
    assert.ok(polls >= 2 && polls <= 13, `${polls} polls in 10 intervals`);
  });

  it("runs a single polling loop when initialized again without a close", async () => {
    const provider = await startProvider();
    await provider.initialize();
    const seen = server.requests.length;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS * 10));
    const polls = server.requests.length - seen;
    assert.ok(polls >= 2 && polls <= 13, `${polls} polls in 10 intervals`);
  });

  it("loads the flags on a later poll when start-up got none, without naming them as changed", async () => {
    server.respondWith(500);
    await startProvider();
    assert.equal((await client().getBooleanDetails("new-checkout", false)).errorCode, "PROVIDER_NOT_READY");
    server.serve(exampleFlags);
    await until(async () => await client().getBooleanValue("new-checkout", false), "the flags loaded");
    await pollsAfter(2);
    assert.deepEqual(changes, []);
  });

  for (const [name, pollIntervalMs] of [
    ["an interval below the floor", 50],
    ["an interval that is not a number", Number.NaN],
    ["an interval beyond the timer limit", 2 ** 31],
  ] as const) {
    it(`polls no faster than once a second given ${name}`, async () => {
      await startProvider({ pollIntervalMs, [testTiming]: undefined } as never);
      const seen = server.requests.length;
      // An unclamped interval here fires within a few milliseconds; 300 ms leaves room for several polls.
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(server.requests.length, seen);
    });
  }
});

it("lets a process that only creates the provider exit by itself, well before the start-up wait", async () => {
  const server = await startFixtureServer();
  const script = `
    import { OpenFeature } from "@openfeature/server-sdk";
    import { SateeProvider } from ${JSON.stringify(new URL("../src/index.ts", import.meta.url).href)};
    await OpenFeature.setProviderAndWait(new SateeProvider({ sdkKey: process.env.KEY, baseUrl: process.env.URL }));
  `;
  const startedAt = Date.now();
  try {
    await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], {
      env: { ...process.env, KEY: FIXTURE_SDK_KEY, URL: server.baseUrl },
      timeout: 10_000,
    });
    assert.ok(Date.now() - startedAt < 3000, `took ${Date.now() - startedAt} ms`);
  } finally {
    await server.close();
  }
});
