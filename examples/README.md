# Examples

Three small agents, each with a bug that its own evals miss. Every tool is mocked, every record is synthetic, and the model is a script, so they run offline with no API key.

| Example | What goes wrong | Stack |
| --- | --- | --- |
| [refunds](./refunds/) | Three customers are refunded twice | Node, in-process recorder |
| [support-ticket-routing](./support-ticket-routing/) | Three messages are routed to another customer's ticket | Node, in-process recorder |
| [pr-triage](./pr-triage/) | Two review requests are never sent | Python, PydanticAI, pytest, OpenTelemetry |

From the root of a clone:

```bash
npm ci
npm run build
bash examples/refunds/demo.sh
```

Each folder has a `github-actions.yml` and a `run-evals` script you can copy, and a `.gitignore` that keeps recorded traces out of Git. In every example the bug is in the agent code, and the scripted model never knows which version is running.

To add Habaki to your own CI, start with [Run Habaki in CI](../docs/ci/README.md) and [github-actions.yml](./github-actions.yml), the workflow it uses. The other files here are longer workflows for particular needs (`github-actions-*.yml`), data for `habaki demo` (`demo-*.json`), and the evaluation and pilot scripts described in [docs](../docs/).
