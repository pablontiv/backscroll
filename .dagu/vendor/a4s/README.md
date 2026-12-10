# A4S delivery eligibility conformance

The three files under `packages/factory/` are pinned to A4S commit
[`5e2775f9b90c108354a74e7ba7498e7bd3b1b26f`](https://github.com/pablontiv/a4s/commit/5e2775f9b90c108354a74e7ba7498e7bd3b1b26f),
which supplies the v1 contract and fixtures. Keep the files together and preserve
their upstream paths and bytes.

From the Backscroll repository root, with Node 22 or later, Bash, and Git available, run
the following command.

```bash
env -u GH_TOKEN -u GITHUB_TOKEN node .dagu/vendor/a4s/packages/factory/src/queue-conformance.mjs \
  --lane pablontiv/backscroll "$PWD" .dagu/fixtures/queue-lifecycle.sh
```

The suite substitutes a local mock for `gh` and emits one JSON result per fixture.
