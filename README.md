# @satee/openfeature-provider

An [OpenFeature](https://openfeature.dev) provider for reading [Satee](https://satee.dev) feature flags in Node. The
[Node guide](https://satee.dev/docs/node/) on satee.dev walks through adding it to a service.

## Install

```sh
npm install @openfeature/server-sdk @satee/openfeature-provider
```

`@openfeature/server-sdk` is a peer dependency, so install it alongside the provider.

## Use

Set `SATEE_SDK_KEY` to the key from the Setup page in Satee. The key is used as it is, so surrounding whitespace or a
trailing newline makes it invalid. Then, in an ES module:

```js
import { OpenFeature } from "@openfeature/server-sdk";
import { SateeProvider } from "@satee/openfeature-provider";

await OpenFeature.setProviderAndWait(new SateeProvider());

const flags = OpenFeature.getClient();
const on = await flags.getBooleanValue("new-checkout", false);
```

Every Satee flag is boolean. Reading a flag is a lookup in memory and never waits on the network.

[`examples/`](examples) has runnable versions of this snippet, of event handlers, and of shutting down on `SIGTERM`.

### Percentage rollouts

A flag can be rolled out to a share of your users, such as 10%. The provider picks those users by the targeting key of
the evaluation context, so pass one, such as the user's ID as a string:

```js
const on = await flags.getBooleanValue("new-checkout", false, { targetingKey: String(user.id) });
```

- **Sticky.** A targeting key gets the same answer every time, in every process, and in Satee's providers for other
  languages.
- **Independent per flag.** Two flags rolled out to 10% are on for different users, not for the same 10%.
- **Raising the share keeps users.** Everyone who was on stays on and more users join; lowering the share only turns
  users off.
- **Close to N%, not exactly N%.** Each targeting key lands in one of 100 buckets by a hash of the flag key and the
  targeting key, so the share of your users who get the flag is near the share you set.

An evaluation with a targeting key returns the reason `TARGETING_MATCH`. Without one, or with an empty one or one that
is not a string (a numeric ID counts as missing), a rolled-out flag returns `false`, the variant `off` and the reason
`DEFAULT`, with no error code, not the default you passed. An error code would make the SDK return your default, so a
call passing `true` would turn a 10% rollout on for every request without a key. At 0% and 100% Satee sends a plain flag
that is off or on for everyone, so calls without a key get `false` from 1% to 99% and `true` at 100%. A flag that is not
rolled out returns the reason `STATIC` with or without a key.

Bucketing hashes a few bytes in memory, so a rolled-out flag is read as fast as any other and never waits on the
network.

## Options

| Option           | Default                          | Meaning                                                                                            |
| ---------------- | -------------------------------- | -------------------------------------------------------------------------------------------------- |
| `sdkKey`         | `SATEE_SDK_KEY`                  | the server key from the Setup page, with its `satee_server_` prefix; a key passed here wins        |
| `pollIntervalMs` | `5000`                           | time between polls; values below `1000` are raised to `1000`, and `NaN` or `Infinity` means `5000` |
| `baseUrl`        | `https://flags.satee.dev`        | another host, such as a local server in tests                                                      |
| `logger`         | warnings and errors to `console` | an object with `debug`, `info`, `warn` and `error`                                                 |

The SDK key is for server code only. Never ship it in browser code: anyone who has it can read every flag.

A missing or empty key, one that is not `satee_server_` followed by the 24-character secret, and a browser key
(`satee_client_`) each throw from the constructor, with a message that says which it is. That is the only time the
provider throws: a wrong key is a deployment mistake, and it is best caught at start.

## How it behaves

The provider downloads your flag file at start and then checks it every `pollIntervalMs`. A check that finds no
change costs one small request. A change made in Satee reaches the file about a second later, so the poll interval
is what your app waits for.

- **At start**, `setProviderAndWait` resolves as soon as the first file loads, or after 5 seconds, trying again a
  second after each failed attempt (or later, see `Retry-After` below). A `404` or `403` ends the wait at once. It
  never rejects. A request still running at 5 seconds is not cut short: it counts as the first poll, and the next
  request waits until it ends.
- **When flags change**, the provider swaps in the new set at once and emits `ConfigurationChanged` with the keys of
  the flags that were added or removed, whose `state` changed, or that are `ENABLED` in both files and whose
  `defaultVariant` or rollout share changed, or that started or ended a rollout. An evaluation sees the old set or the
  new one, never a mix. The first file the provider loads, including one that arrives after a start without flags,
  emits only `Ready`.
- **A file that fails its checks** is ignored, and the flags already loaded stay in place. That includes broken JSON,
  a flag that is not exactly a Satee flag (`state` is `ENABLED` or `DISABLED`, `defaultVariant` is `on` or `off`, and
  `variants` is exactly `on: true` and `off: false`), a revision outside 0 to 2^53 − 1 or older than the one held,
  any `targeting` other than a percentage rollout in the one form Satee writes, and a member name repeated in one
  object. Each such file is logged once as a warning, and it counts as a failed poll.
- **A flag that is not in the file** returns the default you passed, with the error code `FLAG_NOT_FOUND`. Asking for
  an enabled flag as anything other than a boolean returns your default with `TYPE_MISMATCH`.
- **A disabled flag** (`state: "DISABLED"`) returns the default you passed, with the reason `DISABLED` and no error
  code, whichever getter you call.

### When Satee cannot be reached

The provider keeps serving the last good flags it has, keeps trying, and tells you through events. Each problem is
reported once, when it starts, not on every failed poll.

- **Nothing loaded within 5 seconds of start**: `setProviderAndWait` resolves anyway. The SDK emits `Ready` as it
  resolves, and the provider emits `Error` with "Could not load flags yet" straight after. Every flag returns the
  default you passed, with `PROVIDER_NOT_READY`. Polling carries on at the normal interval. Until that `Error`
  arrives, on the tick after the `await`, `providerStatus` still reads `READY`, so check for the `Error` event or
  evaluate a flag rather than reading the status. A handler added after the failure gets the SDK's replay of the
  `Error`, without the message or error code.
- **Polls fail** after flags were loaded, for any reason but a `403` or `404` (a timeout, a network error, a `429`
  or `5xx`, or a file it cannot use): the provider keeps serving the last good flags, and a single failed poll reports
  nothing. Once the last successful poll finished longer ago than `pollIntervalMs`, plus a minute or `pollIntervalMs`
  if that is longer, plus 15 seconds (80 seconds at the default interval), the provider emits `Stale` with "Could not
  refresh flags; serving the last good values" within a second, even while a request is still in flight. A successful
  poll is a new file that passes its checks, or a `304` for the file held. It does not emit `Stale` while an `Error`
  is already reported.
- **A `429` or `503` with `Retry-After`**, in seconds or as an HTTP date, delays the next request by that wait when
  it is longer than the usual one, at start too, but never by more than a minute, or `pollIntervalMs` if that is
  longer. Only that one request is delayed. A header in any other form, or on another status, is ignored.
- **The key is not found (`404`)**: the provider emits `Error` with "SDK key not found. Check SATEE_SDK_KEY." if no
  flags were loaded yet, or "SDK key no longer valid" if they were. Loaded flags keep being served; with none, every
  flag returns `PROVIDER_NOT_READY`. The next poll waits a minute, or `pollIntervalMs` if that is longer.
- **The request is refused (`403`)**: the same, with "Request refused (403). Check SATEE_SDK_KEY and the base URL." A
  firewall between your app and Satee can also cause this.
- **A `404` or `403` while an `Error` is already reported** emits no second `Error`. It is logged at `error` when it
  differs from what the current `Error` is for, the startup failure or the last `404` or `403`; other failures in
  between do not count.
- **Any successful poll** afterwards, including one that finds no change, emits `Ready`.

Each `Error` event carries an `errorCode`: `PROVIDER_NOT_READY` while no flags are loaded, the code every evaluation
returns then, and `GENERAL` while the last good flags are still served. The provider never enters the fatal state, so
a key that starts working again needs no restart.

It logs each `Error`, and each `404` or `403` that changes what an `Error` is for, at `error`, each `Stale` and each
ignored file at `warn`, a recovery at `info`, and every other failed poll at `debug`. The default logger prints only
warnings and errors. Log lines name a key by its last four characters and never include the key or the file URL.

[`examples/events.js`](examples/events.js) shows a handler for each of these events.

## Node support

Node 22.12 or later. The package is ESM only, and CommonJS can load it with `require()`.

## TypeScript

The package ships its own types for TypeScript 5.8 or later, and they pass with `"strict": true` and
`"skipLibCheck": false`. CI type-checks these settings with TypeScript 5.8 and the latest TypeScript, against the
lowest and the latest `@openfeature/server-sdk` the peer range allows:

- `"module": "nodenext"`, from an ES module, top-level `await` included.
- `"module": "nodenext"`, from CommonJS (a `.cts` file). TypeScript 5.7 and earlier refuse to import an ES module
  from CommonJS, and so does `"module": "node16"` on any version.
- `"moduleResolution": "bundler"`.

`"moduleResolution": "node10"` (the old `"node"`) cannot see the package's `exports` and is not supported.

## Reading the file directly

The provider reads one JSON file per key, in the [flagd](https://flagd.dev) flag format. Its only targeting is a
rollout, `{"fractional": [["on", N], ["off", 100 - N]]}`, which the provider buckets itself rather than running it as
JSON Logic. The URL holds a hash of the key, never the key itself: the first 32 hex characters of the SHA-256 of
`satee-flags-v1:` followed by the key without its `satee_server_` prefix. `/v2/` is the version of the file format;
the `v1` in the hashed text stays as it is. To see what your app gets, copy the flag file URL from the Setup page in
Satee and change `/v1/` in it to `/v2/` if it has it:

```sh
curl "<flag file URL from the Setup page>"
```

Or build the URL from the key:

```sh
KEY="${SATEE_SDK_KEY#satee_server_}"
curl "https://flags.satee.dev/v2/$(printf 'satee-flags-v1:%s' "$KEY" | shasum -a 256 | cut -c1-32)/flags.json"
```

Releases up to 0.4.0 read the `/v1/` file, which Satee still publishes. They keep working, but a `/v1/` file has no
targeting, so they see a rolled-out flag as off for every user. Upgrade to serve rollouts.

## Development

CI runs these commands in this order. Run them the same way before opening a pull request:

```sh
npm ci
npm run lint
npm run typecheck
npm test
npm run build
npm run examples
node -e 'require("./dist/index.js")'
npm pack --dry-run
npm run check:types
npm run check:consumers
```

`npm test` also runs the shared [provider conformance suite](https://github.com/satee-dev/satee-openfeature-provider-conformance),
pinned as a git submodule in `test/conformance-suite`. Run `git submodule update --init` once after cloning. Checks this
provider does not pass yet are listed in `test/conformance.test.ts` and report as todo.

`npm run format` fixes formatting and safe lint findings in place. Node versions before 22.18 need
`NODE_OPTIONS=--experimental-strip-types` to run the tests, the examples and `check:live`.

`npm run check:live` reads a real file from `https://flags.satee.dev` and checks that the
provider serves it. Set `SATEE_SDK_KEY` to a key for that host, and `SATEE_BASE_URL` to point at another one.

`src/flag-file.ts` and `src/rollout.ts` hold the file handling and bucketing a browser provider can share: they import
nothing from `node:`, and `src/flag-file.ts` takes the SHA-256 function from its caller. Its import of
`@openfeature/flagd-core` still reaches a Node built-in: flagd-core's CommonJS build requires `object-hash`, which
requires `crypto`. A browser provider needs one of two ways out: a bundler that picks `object-hash`'s browser build, or
an evaluator other than flagd-core.

## Releasing

Pushing a tag `v<version>` on main, matching `package.json`, runs `.github/workflows/publish.yml`. One job reruns the
checks and packs the package without any npm credentials. A second job, in the `npm` environment, stages that exact
tarball through npm trusted publishing, so no npm token is stored anywhere. The staged version is not installable until
a maintainer approves it with 2FA under Staged packages on npmjs.com. The `npm` environment accepts only `v*` tags. The
npm trusted publisher entry allows only staged publishing and names this repository, `publish.yml` and the `npm`
environment, so renaming any of them breaks publishing until the entry is updated.

```sh
npm version patch
git push origin main --follow-tags
```

## Versioning

The package follows [semver](https://semver.org). While it is at 0.x, the minor number is the breaking one: a minor
release (`0.x.0`) may break the API, and a patch release (`0.x.y`) never does. Pin it with a tilde range, such as
`~0.5.0`. On a 0.x version the caret range `npm install` writes, `^0.5.0`, also stops before the next minor, so the
default is safe too. Read the
[release notes](https://github.com/satee-dev/satee-openfeature-provider-node/releases) before a minor upgrade.

## License

[MIT](LICENSE)
