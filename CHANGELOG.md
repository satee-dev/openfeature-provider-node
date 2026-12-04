# Changelog

Release notes for every version are on [GitHub Releases](https://github.com/satee-dev/satee-openfeature-provider-node/releases).

## 0.5.1 - 2026-12-04

- The npm package page links the [Node guide](https://satee.dev/docs/node/) as its homepage. No change to the provider.

## 0.5.0 - 2026-12-02

- Percentage rollouts. A flag rolled out to N% is on for close to N% of targeting keys, picked by a hash of the flag key
  and the targeting key: the same keys every time and in every Satee provider, independently per flag, and raising the
  share keeps every key that was on. Pass the user's ID as a string in `targetingKey`, such as
  `{ targetingKey: String(user.id) }`; a numeric ID counts as missing. Without a targeting key, or with an empty or
  non-string one, a rolled-out flag returns `false` with reason `DEFAULT` and no error code, so the SDK does not swap
  in the caller's default. A keyed evaluation returns reason `TARGETING_MATCH`.
- The provider reads the `/v2/` flag file, the format that carries rollouts, instead of `/v1/`. Releases up to 0.4.0
  keep reading `/v1/` and keep working, but see a rolled-out flag as off for every user.
- A file is still rejected for any `targeting` other than a rollout in the form Satee writes.
- `ConfigurationChanged` also names a flag `ENABLED` in both files whose rollout share changed, or that started or
  ended a rollout.
- Passes conformance suite v0.6.0.
