import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { it } from "node:test";
import { promisify } from "node:util";
import { changedKeys, FlagFileError, flagFilePath, parseFlagFile, readBody } from "../src/flag-file.ts";
import { sha256Hex } from "../src/provider.ts";
import { exampleFlags } from "./fixture-server.ts";
import { silentLogger } from "./helpers.ts";

it("derives the file path from the key as the published test vector says", async () => {
  assert.equal(
    await flagFilePath("7Rq2mXv9KpL4nTz8WbY3cHd6", sha256Hex),
    "/v2/b0c0c965477220edb232a9cabcfb54fc/flags.json",
  );
});

it("refuses a hash that is not SHA-256 hex rather than putting it in the path", async () => {
  await assert.rejects(
    flagFilePath("secret", async (text) => text),
    FlagFileError,
  );
});

function streamOf(chunks: Uint8Array[]) {
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks.shift();
      if (chunk) controller.enqueue(chunk);
      else controller.close();
    },
  });
  return new Response(body);
}

it("decodes a character split across chunks, and keeps a leading byte order mark", async () => {
  const response = streamOf([new Uint8Array([0xef, 0xbb, 0xbf, 0x22, 0xe2]), new Uint8Array([0x82, 0xac, 0x22])]);
  assert.equal(await readBody(response), '\ufeff"€"');
});

const flag = '{"state":"ENABLED","variants":{"on":true,"off":false},"defaultVariant":"on"}';
const fileWith = (flags: string, extra = "") => `{"metadata":{"revision":1${extra}},"flags":{${flags}}}`;

for (const [what, body] of [
  ["two flags with the same name", fileWith(`"a":${flag},"a":${flag}`)],
  ["a name repeated after whitespace", fileWith(`"a":${flag}, "b" :1, "b"\n:2`)],
  ["a name spelled once with an escape", fileWith(`"a":${flag}`, ',"x":1,"\\u0078":2')],
  ["a name holding an escaped quote", fileWith(`"a":${flag}`, ',"q\\"":1,"q\\"":2')],
  ["a name repeated after a value ending in a backslash", fileWith(`"a":${flag}`, ',"z":"\\\\","y":1,"y":2')],
  ["a name repeated after a tab and a carriage return", fileWith(`"a":${flag}`, ',"t"\t:1,"t"\r:2')],
  ["a name repeated after a nested object closes", fileWith(`"a":${flag}`, ',"o":{},"o":1')],
] as const) {
  it(`rejects a file with ${what}`, () => {
    assert.throws(() => parseFlagFile(body, undefined, silentLogger), /repeats a member name/);
  });
}

for (const [what, body] of [
  ["the same name in two different objects", fileWith(`"a":${flag},"b":${flag}`)],
  ["the same name in an object and the object inside it", fileWith(`"a":${flag}`, ',"o":{"o":1}')],
  ["a value ending in a backslash", fileWith(`"a":${flag}`, ',"z":"\\\\","y":1')],
  ["a value that looks like a name", fileWith(`"a":${flag}`, ',"x":"x","y":["x", "x"],"z":"\\":"')],
] as const) {
  it(`accepts a file with ${what}`, () => {
    assert.doesNotThrow(() => parseFlagFile(body, undefined, silentLogger));
  });
}

const rolledOut = (share: number, state = "ENABLED") =>
  `{"state":"${state}","variants":{"on":true,"off":false},"defaultVariant":"off",` +
  `"targeting":{"fractional":[["on",${share}],["off",${100 - share}]]}}`;

it("hands flagd-core a rolled-out flag without its targeting, so none of the file's JSON Logic runs", () => {
  const file = parseFlagFile(fileWith(`"r":${rolledOut(100)}`), undefined, silentLogger);
  const resolved = file.evaluator.resolveBooleanEvaluation("r", true, { targetingKey: "user-00040" }, silentLogger);
  assert.equal(resolved.reason, "STATIC");
  assert.equal(resolved.value, false);
  assert.equal(file.flags.r?.rollout?.share, 100);
});

it("names a flag enabled in both files as changed when its share changes or it goes between plain and rolled out", () => {
  const plain = '{"state":"ENABLED","variants":{"on":true,"off":false},"defaultVariant":"off"}';
  const flagsOf = (flags: string) => parseFlagFile(fileWith(flags), undefined, silentLogger).flags;
  const before = flagsOf(`"share":${rolledOut(10)},"same":${rolledOut(10)},"starts":${plain},"ends":${rolledOut(10)}`);
  const after = flagsOf(`"share":${rolledOut(50)},"same":${rolledOut(10)},"starts":${rolledOut(10)},"ends":${plain}`);
  assert.deepEqual(changedKeys(before, after).sort(), ["ends", "share", "starts"]);
});

it("refuses a body that is only a JSON string without hanging", () => {
  assert.throws(() => parseFlagFile('"flags"', undefined, silentLogger), /not a Satee flag file/);
});

for (const [level, fileMetadata, flagMetadata] of [
  ["file", `{"revision":1,"publishedAt":"now","__proto__":{"injected":"yes"}}`, `{"owner":"web"}`],
  ["flag", `{"revision":1,"publishedAt":"now"}`, `{"owner":"web","__proto__":{"injected":"yes"}}`],
]) {
  it(`keeps a ${level}-level __proto__ key out of the flag's metadata`, () => {
    const body = `{"metadata":${fileMetadata},"flags":{"on":{"state":"ENABLED","variants":{"on":true,"off":false},
      "defaultVariant":"on","metadata":${flagMetadata}}}}`;
    const resolved = parseFlagFile(body, undefined, silentLogger).evaluator.resolveBooleanEvaluation(
      "on",
      false,
      {},
      silentLogger,
    );
    assert.equal(Object.getPrototypeOf(resolved.flagMetadata), Object.prototype);
    assert.deepEqual({ ...resolved.flagMetadata }, { revision: 1, publishedAt: "now", owner: "web" });
  });
}

const blockBuiltins = `
  import { isBuiltin } from "node:module";
  export async function resolve(specifier, context, next) {
    if (isBuiltin(specifier)) throw new Error("imports the Node built-in " + specifier);
    return next(specifier, context);
  }`;
const registerHooks = `import { register } from "node:module"; register(${JSON.stringify(`data:text/javascript,${encodeURIComponent(blockBuiltins)}`)});`;

it("imports no Node built-ins of its own and runs on a Web Crypto hash without Buffer", async () => {
  const script = `
    const { changedKeys, flagFilePath, parseFlagFile, readBody } = await import(${JSON.stringify(new URL("../src/flag-file.ts", import.meta.url).href)});
    // Node's own Response needs Buffer to read a whole body, so the body is read before Buffer goes.
    const body = await readBody(new Response(process.env.FLAGS));
    delete globalThis.Buffer;
    const sha256Hex = async (text) =>
      Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))))
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
    const file = parseFlagFile(body, undefined, console);
    console.log(JSON.stringify({
      path: await flagFilePath("7Rq2mXv9KpL4nTz8WbY3cHd6", sha256Hex),
      revision: file.revision,
      changed: changedKeys(file.flags, {}),
    }));
  `;
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["--import", `data:text/javascript,${encodeURIComponent(registerHooks)}`, "--input-type=module", "-e", script],
    { env: { FLAGS: exampleFlags, NODE_OPTIONS: process.env.NODE_OPTIONS ?? "" }, timeout: 10_000 },
  );
  assert.deepEqual(JSON.parse(stdout), {
    path: "/v2/b0c0c965477220edb232a9cabcfb54fc/flags.json",
    revision: 42,
    changed: ["beta-banner", "new-checkout"],
  });
});
