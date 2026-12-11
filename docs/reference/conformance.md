---
title: Conformance fixtures
---

<!--@include: ../../conformance/README.md-->

## Where this fits

The manifest format is the contract between `packages/write` and `packages/layers`.
[FORMAT](/FORMAT) specifies it; the fixtures are the same specification as bytes.

Run both suites:

```sh
.venv/bin/python -m pytest packages/write
cd packages/layers && npm install && npm run build && npm test
```

The fixtures and `generate.py` live in
[`conformance/`](https://github.com/ready/co-geoparquet/tree/master/conformance).
