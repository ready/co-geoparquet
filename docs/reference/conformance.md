---
title: Conformance fixtures
---

<!--
Included, not copied: `conformance/README.md` sits next to the fixtures it describes and is
what a contributor adding one reads. A second copy here would be a second thing to keep
true.
-->
<!--@include: ../../conformance/README.md-->

## Where this fits

The manifest format is the contract between the two implementations —
`packages/write` (Python) and `packages/layers` (TypeScript) — and these fixtures are what
keeps that contract from drifting. [FORMAT](/FORMAT) specifies it normatively; the
fixtures are the same specification as bytes.

Run both suites:

```sh
.venv/bin/python -m pytest packages/write            # 525 passed, 2 skipped
cd packages/layers && npm install && npm run build && npm test   # 343 tests
```

The fixtures live in [`conformance/`](https://github.com/ready/co-geoparquet/tree/master/conformance)
in the repo, alongside `generate.py`, which produces them.
