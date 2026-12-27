# Framework trace fixtures

**Synthetic data.** Every file here was made by the real framework at a pinned version, driven by a scripted model over five made-up orders. No model provider, account or customer was involved.

Each `<setup>.json.gz` holds one JSON object:

| Key | Holds |
| --- | --- |
| `label` | The synthetic-data label |
| `packages` | The framework and instrumentation versions |
| `command` | The script in `generate/` and its arguments |
| `good` | Trace records from five correct runs |
| `candidate` | The same orders with three mistakes: A-1003 is refunded twice, A-1004 isn't refunded, A-1005 gets another order's charge ID |
| `error` | The correct runs again, but the refund tool raises an error for A-1002 |

The records are what `habaki capture` wrote, or LangSmith run records for `langgraph-langsmith-runs`. Only details of the recording machine were removed: resource attributes, stack traces and folder names.

To look inside one:

```bash
gunzip -c test/fixtures/frameworks/ai-sdk-6.json.gz | node -e "console.log(JSON.stringify(JSON.parse(require('fs').readFileSync(0)).good[0], null, 2))"
```

`test/framework-traces.test.ts` checks all of them. [docs/support-matrix.md](../../../docs/support-matrix.md) is the readable summary.

## Record them again

This needs npm, [uv](https://docs.astral.sh/uv/) and about 1.5 GB of disk for the environments. Recording itself is offline.

```bash
npm run build
node test/fixtures/frameworks/generate/record.mjs --install /tmp/habaki-envs
node test/fixtures/frameworks/generate/record.mjs --envs /tmp/habaki-envs            # all of them
node test/fixtures/frameworks/generate/record.mjs --envs /tmp/habaki-envs ai-sdk-6   # one
```

To add or update a framework, change its version or add a setup in `generate/setups.json`, record it, run the test, and update the support matrix. A setup that Habaki can't use gets a `limit`, and the test checks that Habaki says why.
