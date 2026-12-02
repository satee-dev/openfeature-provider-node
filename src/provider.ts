import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  DefaultLogger,
  ErrorCode,
  type EvaluationContext,
  type JsonValue,
  type Logger,
  OpenFeatureEventEmitter,
  type Provider,
  ProviderEvents,
  type ResolutionDetails,
  SafeLogger,
  StandardResolutionReasons,
} from "@openfeature/server-sdk";
import {
  changedKeys,
  FlagFileError,
  type FlagSet,
  flagFilePath,
  parseFlagFile,
  type Rollout,
  readBody,
  type Sha256Hex,
} from "./flag-file.ts";
import { retryAfterMs } from "./retry-after.ts";
import { isRolledOutTo } from "./rollout.ts";
import { VERSION } from "./version.ts";

export const KEY_PREFIX = "satee_server_";
const BROWSER_KEY_PREFIX = "satee_client_";
const SECRET_FORMAT = /^[1-9A-HJ-NP-Za-km-z]{24}$/;
const MAX_TIMER_MS = 2 ** 31 - 1;
const NOT_LOADED_MESSAGE = "Could not load flags yet";
const STALE_MESSAGE = "Could not refresh flags; serving the last good values";

export type SateeProviderOptions = {
  sdkKey?: string | undefined;
  pollIntervalMs?: number;
  baseUrl?: string;
  logger?: Logger;
};

/** Lets tests shorten the waits that the public options do not expose. */
export const testTiming: unique symbol = Symbol("satee.testTiming");
type Timing = {
  minPollMs: number;
  startupMs: number;
  startupRetryMs: number;
  refusedPollMs: number;
  requestMs: number;
  staleMarginMs: number;
};
const DEFAULT_TIMING: Timing = {
  minPollMs: 1000,
  startupMs: 5000,
  startupRetryMs: 1000,
  refusedPollMs: 60_000,
  requestMs: 5000,
  staleMarginMs: 15_000,
};

/** Lets tests run the provider on a virtual clock. */
export const testClock: unique symbol = Symbol("satee.testClock");
export type Clock = {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(timer: unknown): void;
  sleep(ms: number, signal: AbortSignal): Promise<unknown>;
  timeoutSignal(ms: number): AbortSignal;
};
const REAL_CLOCK: Clock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms).unref(),
  clearTimeout: (timer) => clearTimeout(timer as NodeJS.Timeout),
  sleep: (ms, signal) => sleep(ms, undefined, { signal }),
  timeoutSignal: (ms) => AbortSignal.timeout(ms),
};

const REFUSED_MESSAGE = "Request refused (403). Check SATEE_SDK_KEY and the base URL.";

type PollResult =
  | { kind: "loaded"; changed: string[] }
  | { kind: "unchanged" }
  | { kind: "refused"; status: 403 | 404 }
  | { kind: "failed"; reason: string; ignoredFile?: boolean; retryAfterMs?: number | undefined };

type Episode = { kind: "error" | "stale"; message: string };

export const sha256Hex: Sha256Hex = async (text) => createHash("sha256").update(text).digest("hex");

// Never the message of other errors: fetch puts the whole URL, path id included, in some of them.
export function describeFailure(error: unknown): string {
  if (error instanceof FlagFileError) return error.message;
  if (!(error instanceof Error)) return "unknown error";
  const code = (error.cause as { code?: unknown } | undefined)?.code;
  return typeof code === "string" ? `${error.name}: ${code}` : error.name;
}

// A caller without a usable key gets the flag's off value, not an error: on an error the SDK returns the caller's default,
// so a caller passing true would turn a 10% rollout on for every keyless request.
function resolveRollout(rollout: Rollout, targetingKey: unknown): ResolutionDetails<boolean> {
  if (typeof targetingKey !== "string" || targetingKey === "") {
    return { value: false, variant: "off", reason: StandardResolutionReasons.DEFAULT };
  }
  const on = isRolledOutTo(rollout.prefix, targetingKey, rollout.share);
  return { value: on, variant: on ? "on" : "off", reason: StandardResolutionReasons.TARGETING_MATCH };
}

export class SateeProvider implements Provider {
  readonly metadata = { name: "Satee" } as const;
  readonly runsOn = "server";
  readonly events = new OpenFeatureEventEmitter();

  readonly #url: Promise<string>;
  readonly #keyHint: string;
  readonly #logger: Logger;
  readonly #pollIntervalMs: number;
  readonly #timing: Timing;
  readonly #clock: Clock;
  #closed = new AbortController();
  #held: FlagSet | undefined;
  #etag: string | null = null;
  #rejected: { etag: string | null; reason: string } | undefined;
  #timer: unknown;
  #staleTimer: unknown;
  #lastSuccessAt: number | undefined;
  #lastFailure: string | undefined;
  #episode: Episode | undefined;

  constructor(options: SateeProviderOptions = {}) {
    const sdkKey = options.sdkKey === undefined ? process.env.SATEE_SDK_KEY : options.sdkKey;
    if (typeof sdkKey === "string" && sdkKey.startsWith(BROWSER_KEY_PREFIX)) {
      throw new Error("This is a browser key. Use the server key from the Setup page.");
    }
    if (sdkKey === undefined || sdkKey === "") {
      throw new Error("Satee SDK key is missing. Set SATEE_SDK_KEY to the key from the Setup page.");
    }
    if (
      typeof sdkKey !== "string" ||
      !sdkKey.startsWith(KEY_PREFIX) ||
      !SECRET_FORMAT.test(sdkKey.slice(KEY_PREFIX.length))
    ) {
      throw new Error(
        `Satee SDK key is not a server key ("${KEY_PREFIX}" followed by 24 characters). Set SATEE_SDK_KEY to the key from the Setup page.`,
      );
    }
    const baseUrl = (options.baseUrl ?? "https://flags.satee.dev").replace(/\/+$/, "");
    const secret = sdkKey.slice(KEY_PREFIX.length);
    this.#url = flagFilePath(secret, sha256Hex).then((path) => `${baseUrl}${path}`);
    // The first poll reports a rejection; until then it must not reach Node as unhandled, with the key in it.
    this.#url.catch(() => {});
    this.#keyHint = `key ending ${secret.slice(-4)}`;
    this.#logger = new SafeLogger(options.logger ?? new DefaultLogger());
    this.#clock = (options as { [testClock]?: Clock })[testClock] ?? REAL_CLOCK;
    this.#timing = { ...DEFAULT_TIMING, ...(options as { [testTiming]?: Partial<Timing> })[testTiming] };
    const requested = options.pollIntervalMs;
    const interval = requested !== undefined && Number.isFinite(requested) ? requested : 5000;
    this.#pollIntervalMs = Math.min(MAX_TIMER_MS, Math.max(this.#timing.minPollMs, interval));
  }

  async initialize(): Promise<void> {
    await this.onClose();
    this.#closed = new AbortController();
    const { signal } = this.#closed;
    this.#episode = undefined;
    const deadline = this.#clock.now() + this.#timing.startupMs;
    // Ended once startup is over, so the wait's timer does not hold the process open after a quick start.
    const startup = new AbortController();
    const waitRunsOut = this.#clock.sleep(this.#timing.startupMs, AbortSignal.any([signal, startup.signal])).then(
      () => "ran out" as const,
      () => "ran out" as const,
    );
    // The SDK marks the provider ready once initialize resolves, so each start-up outcome is reported after that.
    try {
      for (;;) {
        const request = this.#poll(signal).then((result) => ({ result, finishedAt: this.#clock.now() }));
        const first = await Promise.race([request, waitRunsOut]);
        if (signal.aborted) return;
        if (first === "ran out") {
          setImmediate(() => {
            this.#reportNoFlagsAtStartup(signal, "a request is still in flight");
            request.then(({ result, finishedAt }) => this.#settle(result, signal, false, finishedAt));
          });
          return;
        }
        const { result, finishedAt } = first;
        const retryAt = finishedAt + this.#delayAfter(result, this.#timing.startupRetryMs);
        if (result.kind === "failed" && retryAt < deadline) {
          this.#lastFailure = result.reason;
          this.#logFailedPoll(result);
          await this.#clock.sleep(Math.max(0, retryAt - this.#clock.now()), signal).catch(() => {});
          if (signal.aborted) return;
          continue;
        }
        if (result.kind === "failed") await waitRunsOut;
        if (signal.aborted) return;
        setImmediate(() => this.#settle(result, signal, true, finishedAt));
        return;
      }
    } finally {
      startup.abort();
      // Flags kept from before a restart go on ageing, but are not reported Stale before the SDK reports the start.
      setImmediate(() => {
        if (this.#lastSuccessAt !== undefined) this.#armStaleTimer(signal, this.#lastSuccessAt + this.#staleBoundMs());
      });
    }
  }

  async onClose(): Promise<void> {
    this.#closed.abort();
    this.#clock.clearTimeout(this.#timer);
    this.#clock.clearTimeout(this.#staleTimer);
  }

  // Each start owns its signal, so a poll that outlives a close cannot revive polling after a restart.
  #scheduleNextPoll(signal: AbortSignal, finishedAt: number, result: PollResult): void {
    if (signal.aborted) return;
    const delay = this.#delayAfter(result, this.#pollIntervalMs);
    this.#timer = this.#clock.setTimeout(
      async () => {
        const next = await this.#poll(signal);
        this.#settle(next, signal, false, this.#clock.now());
      },
      Math.max(0, finishedAt + delay - this.#clock.now()),
    );
  }

  #keyErrorBackOffMs(): number {
    return Math.max(this.#pollIntervalMs, this.#timing.refusedPollMs);
  }

  // While staleMarginMs is at least three request timeouts, longer than the gap one failed poll can leave between two
  // successes, so a single failure never reports Stale.
  #staleBoundMs(): number {
    return this.#pollIntervalMs + this.#keyErrorBackOffMs() + this.#timing.staleMarginMs;
  }

  // Re-armed until due, since a timer longer than MAX_TIMER_MS would fire at once.
  #armStaleTimer(signal: AbortSignal, dueAt: number): void {
    this.#clock.clearTimeout(this.#staleTimer);
    if (signal.aborted) return;
    const wait = Math.min(MAX_TIMER_MS, Math.max(0, dueAt - this.#clock.now()));
    this.#staleTimer = this.#clock.setTimeout(() => {
      if (signal.aborted) return;
      if (this.#clock.now() < dueAt) return this.#armStaleTimer(signal, dueAt);
      if (this.#episode) return;
      try {
        this.#begin("stale", STALE_MESSAGE, this.#lastFailure);
      } catch {
        // A throwing logger or event handler must not escape a timer.
      }
    }, wait);
  }

  #delayAfter(result: PollResult, usual: number): number {
    const backOff = this.#keyErrorBackOffMs();
    if (result.kind === "refused") return backOff;
    if (result.kind === "failed" && result.retryAfterMs !== undefined) {
      return Math.max(usual, Math.min(result.retryAfterMs, backOff));
    }
    return usual;
  }

  #settle(result: PollResult, signal: AbortSignal, atStartup: boolean, finishedAt: number): void {
    if (signal.aborted) return;
    if (result.kind === "loaded" || result.kind === "unchanged") {
      this.#lastSuccessAt = finishedAt;
      this.#lastFailure = undefined;
      this.#armStaleTimer(signal, finishedAt + this.#staleBoundMs());
    }
    try {
      this.#report(result, atStartup);
    } catch {
      // A throwing logger or event handler must not stop polling.
    } finally {
      this.#scheduleNextPoll(signal, finishedAt, result);
    }
  }

  #reportNoFlagsAtStartup(signal: AbortSignal, reason: string): void {
    if (signal.aborted || this.#held) return;
    try {
      this.#begin("error", NOT_LOADED_MESSAGE, reason);
    } catch {
      // A throwing logger or event handler must not break the late request's poll.
    }
  }

  #report(result: PollResult, atStartup: boolean): void {
    if (result.kind === "loaded" || result.kind === "unchanged") {
      if (this.#episode) {
        this.#episode = undefined;
        this.#logger.info(`Satee: flags for ${this.#keyHint} are loading again`);
        this.events.emit(ProviderEvents.Ready);
      }
      if (result.kind === "loaded" && !atStartup && result.changed.length > 0) {
        this.events.emit(ProviderEvents.ConfigurationChanged, { flagsChanged: result.changed });
      }
      return;
    }
    if (result.kind === "refused") {
      if (result.status === 403) this.#begin("error", REFUSED_MESSAGE);
      else this.#begin("error", this.#held ? "SDK key no longer valid" : "SDK key not found. Check SATEE_SDK_KEY.");
      return;
    }
    this.#lastFailure = result.reason;
    this.#logFailedPoll(result);
    if (!this.#held && atStartup) this.#begin("error", NOT_LOADED_MESSAGE, result.reason);
  }

  #logFailedPoll(result: { reason: string; ignoredFile?: boolean; retryAfterMs?: number | undefined }): void {
    if (result.ignoredFile) this.#logger.warn(`Satee: ignored a flag file for ${this.#keyHint} (${result.reason})`);
    else {
      const asked =
        result.retryAfterMs === undefined
          ? ""
          : `, Retry-After ${Math.max(0, Math.floor(result.retryAfterMs / 1000))} s`;
      this.#logger.debug(`Satee: poll failed for ${this.#keyHint} (${result.reason}${asked})`);
    }
  }

  // An episode runs from the report of a problem to the next successful poll. A problem is not reported again while it
  // persists, Stale never replaces an Error, and a new cause of an Error is logged without a second event.
  #begin(kind: Episode["kind"], message: string, reason?: string): void {
    const current = this.#episode;
    if (current && (kind === "stale" || current.message === message)) return;
    this.#episode = { kind, message };
    const line = `Satee: ${message} (${this.#keyHint}${reason ? `, ${reason}` : ""})`;
    if (kind === "error") {
      this.#logger.error(line);
      if (current?.kind === "error") return;
      const errorCode = this.#held ? ErrorCode.GENERAL : ErrorCode.PROVIDER_NOT_READY;
      this.events.emit(ProviderEvents.Error, { message, errorCode });
    } else {
      this.#logger.warn(line);
      this.events.emit(ProviderEvents.Stale, { message });
    }
  }

  async #poll(signal: AbortSignal): Promise<PollResult> {
    const headers: Record<string, string> = { "User-Agent": `satee-openfeature-node/${VERSION}` };
    if (this.#etag !== null) headers["If-None-Match"] = this.#etag;
    let etag: string | null = null;
    try {
      const response = await fetch(await this.#url, {
        headers,
        signal: AbortSignal.any([this.#clock.timeoutSignal(this.#timing.requestMs), signal]),
      });
      etag = response.headers.get("etag");
      if (response.status === 304 || (response.status === 200 && etag !== null && etag === this.#etag)) {
        await response.body?.cancel();
        return { kind: "unchanged" };
      }
      const rejected = this.#rejected;
      if (response.status === 200 && etag !== null && etag === rejected?.etag) {
        await response.body?.cancel();
        return { kind: "failed", reason: rejected.reason };
      }
      if (response.status !== 200) {
        await response.body?.cancel();
        if (response.status === 403 || response.status === 404) return { kind: "refused", status: response.status };
        const readsRetryAfter = response.status === 429 || response.status === 503;
        return {
          kind: "failed",
          reason: `HTTP ${response.status}`,
          retryAfterMs: readsRetryAfter
            ? retryAfterMs(response.headers.get("retry-after"), this.#clock.now())
            : undefined,
        };
      }
      const next = parseFlagFile(await readBody(response), this.#held?.revision, this.#logger);
      if (signal.aborted) return { kind: "failed", reason: "closed" };
      const changed = this.#held ? changedKeys(this.#held.flags, next.flags) : [];
      this.#held = next;
      this.#etag = etag;
      this.#rejected = undefined;
      return { kind: "loaded", changed };
    } catch (error) {
      const reason = describeFailure(error);
      const repeat = etag === null && this.#rejected?.etag === null && this.#rejected.reason === reason;
      const ignoredFile = error instanceof FlagFileError && !repeat;
      if (ignoredFile) this.#rejected = { etag, reason };
      return { kind: "failed", reason, ignoredFile };
    }
  }

  resolveBooleanEvaluation(key: string, defaultValue: boolean, context: EvaluationContext, logger: Logger) {
    return this.#resolve((held) => {
      const resolved = held.evaluator.resolveBooleanEvaluation(key, defaultValue, context, logger);
      const flag = Object.hasOwn(held.flags, key) ? held.flags[key] : undefined;
      if (flag?.state !== "ENABLED" || flag.rollout === undefined) return resolved;
      return { ...resolved, ...resolveRollout(flag.rollout, context.targetingKey) };
    }, defaultValue);
  }

  resolveStringEvaluation(key: string, defaultValue: string, context: EvaluationContext, logger: Logger) {
    return this.#resolve(
      (held) => held.evaluator.resolveStringEvaluation(key, defaultValue, context, logger),
      defaultValue,
    );
  }

  resolveNumberEvaluation(key: string, defaultValue: number, context: EvaluationContext, logger: Logger) {
    return this.#resolve(
      (held) => held.evaluator.resolveNumberEvaluation(key, defaultValue, context, logger),
      defaultValue,
    );
  }

  resolveObjectEvaluation<T extends JsonValue>(
    key: string,
    defaultValue: T,
    context: EvaluationContext,
    logger: Logger,
  ) {
    return this.#resolve(
      (held) => held.evaluator.resolveObjectEvaluation(key, defaultValue, context, logger),
      defaultValue,
    );
  }

  async #resolve<T>(evaluate: (held: FlagSet) => ResolutionDetails<T>, defaultValue: T) {
    const held = this.#held;
    if (!held) {
      return {
        value: defaultValue,
        reason: StandardResolutionReasons.ERROR,
        errorCode: ErrorCode.PROVIDER_NOT_READY,
        errorMessage: "Satee flags are not loaded yet",
      };
    }
    return evaluate(held);
  }
}
