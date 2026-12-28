# Examples

Six small agents, each with a bug that its own evals miss. Every tool is mocked and every record is synthetic. They run offline with no API key.

**A real model made these mistakes.** Someone changes the prompt, and the agent says that it did something it never did. The answers of the model are saved, and played back when you run the example:

| Example | What goes wrong | Stack |
| --- | --- | --- |
| [bookings](./bookings/) | A friendlier prompt: 11 of 32 classes aren't cancelled | Vercel AI SDK |
| [customer-records](./customer-records/) | A more careful prompt: 17 of 30 changes aren't saved, and every eval passes | Python, LangChain and LangGraph |
| [invoices](./invoices/) | A shorter prompt: 1 of 30 invoices is made up and never sent, and every eval passes | Python, OpenAI Agents SDK |

It was a small open model, Qwen3 4B. [What real models did](./real-models.md) has all the numbers, how we measured them, and what they don't show.

**These bugs are in the agent's code,** and the model is a script:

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

The refund and ticket examples need nothing else. The others need the packages of their framework, and each README has the command.

Each folder has a `github-actions.yml` and a `run-evals` script you can copy, and a `.gitignore` that keeps recorded traces out of Git. In the examples with a script, the model never knows which version is running.

## Real models

[replay-model.mjs](./replay-model.mjs) plays saved answers back. It finds an answer by the exact conversation so far. If you change a prompt, a request or a tool's reply, there is no saved answer, and the example stops with "No recorded reply for this conversation". You then need a model. Set the address of any server with an OpenAI-style API:

```bash
export MODEL_BASE_URL=https://your-provider.example/v1 MODEL_NAME=your-model MODEL_API_KEY=your-key
bash examples/bookings/demo.sh
```

To save the answers of your own model, put this in front of the command that runs the evals: `node replay-model.mjs --record "$MODEL_BASE_URL" --file my-answers.json --`. The file holds what the model wrote, so don't commit it if the requests were real.

To add Habaki to your own CI, start with [Run Habaki in CI](../docs/ci/README.md) and [github-actions.yml](./github-actions.yml), the workflow it uses. The other files here are longer workflows for particular needs (`github-actions-*.yml`), data for `habaki demo` (`demo-*.json`), and the evaluation and pilot scripts described in [docs](../docs/).
