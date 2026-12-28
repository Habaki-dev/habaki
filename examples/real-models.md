# What real models did in these examples

We ran the four agents below with one small open model on our own machine, and counted how often an action was skipped, repeated or refused. The numbers are about this model, these prompts and these requests. They don't say how often your agent does it.

## What we measured

Each agent got 40 different requests. In 30 to 32 of them it had to act once. In the others it must not act. A refused action is one where the model sent an ID that doesn't exist. Every request ran once.

**Qwen3 4B** (`Qwen3-4B-Instruct-2507`, 4-bit):

| Example | Version | Done once | Skipped | Refused by the tool | Evals that passed |
| --- | --- | --- | --- | --- | --- |
| [bookings](./bookings/) | released | 32 of 32 | 0 | 0 | 40 of 40 |
| [bookings](./bookings/) | changed | 21 of 32 | 11 | 0 | 36 of 40 |
| [bookings](./bookings/) | fixed | 32 of 32 | 0 | 0 | 40 of 40 |
| [customer-records](./customer-records/) | released | 28 of 30 | 0 | 2 | 39 of 40 |
| [customer-records](./customer-records/) | changed | 13 of 30 | 15 | 2 | 40 of 40 |
| [customer-records](./customer-records/) | first fix | 22 of 30 | 7 | 1 | 40 of 40 |
| [customer-records](./customer-records/) | fixed | 30 of 30 | 0 | 0 | 38 of 40 |
| [invoices](./invoices/) | released | 30 of 30 | 0 | 0 | 40 of 40 |
| [invoices](./invoices/) | changed | 29 of 30 | 0 | 1 | 40 of 40 |

- **Repeated actions:** none, in any of these runs.
- **Actions that must not happen:** none.
- **Habaki:** it stopped every run that had to act and didn't, and no other. A separate count of the tool calls, made without Habaki, gives the same runs.
- **What Habaki didn't notice:** three questions that the customer agent didn't answer, one in the released version and two in the fixed one. The evals failed them.

**Refunds** is measured another way: 5 different requests that need a refund, 5 times each. The released, the changed and the fixed version each refunded 25 of 25 once. The repeated refund that this example is about comes from its scripted model. [Qwen3 4B didn't do it](./refunds/README.md#with-a-real-model). These runs don't test a lost reply: every tool replied.

## How we did it

- We wrote the prompts while trying 8 requests for each agent. Then we wrote 32 more, saved them all, and ran every version without changing a prompt or a request. The first 8 are among the 40.
- One version came later: the `fixed` customer agent. We wrote it after we had seen the others fail, and ran it on the same 40 requests. Before that we tried a tool that asked the model to copy the ID again. The model didn't.
- The models chose freely: temperature 0.7, top-p 0.8, top-k 20 and a random seed. Another run gives other numbers.
- Habaki learned each rule from good runs: the released version of bookings and invoices, and the fixed version of customer records. So it had to pass those, and only the other rows test it. The 28 good runs of the released customer agent give the same rule.
- We also tried two smaller models. In the refund example, one of them sent a made-up ID or a negative amount for all 6 requests, and our server settings broke the answers of the other. We don't count either.
- A run is one conversation: one message from the customer, then the agent's calls and its answer.
- The answers behind the table and the refund runs are in each example's `recorded/` folder. Its `demo.sh` plays them back.

## What this doesn't show

- **Larger models.** They probably do better. We haven't measured any.
- **How often this happens.** One try of each request finds that a prompt loses actions. It can't tell 1 in 100 from never.
- **That only Habaki finds this.** Our evals read the agent's answer, and some of them are easy to pass. A test that looks into the mocked database after each run would find every one of these, and it is a good test to write. It has to be written for each action.
- **Real traffic.** We wrote the requests ourselves. They are short and polite, in English, and ask for one thing.

## Try your own model

Each example works with any server that has an OpenAI-style API, at a provider or on your own machine:

```bash
export MODEL_BASE_URL=https://your-provider.example/v1 MODEL_NAME=your-model MODEL_API_KEY=your-key
bash examples/bookings/demo.sh
```

One run of an example with one prompt makes about 95 to 140 model calls. The demo asks for two or three versions, and stops when a version does something else than ours did. To measure one version, and to save the answers:

```bash
cd examples/bookings
habaki capture --out .habaki/mine.jsonl --force --require-traces -- node evals.mjs --prompt candidate --allow-failures
habaki check --contract review/contract.json --file .habaki/mine.jsonl --offline --no-config
```

Your bill depends on the model. We used [llama.cpp](https://github.com/ggml-org/llama.cpp) on a machine with 4 cores and no graphics card. It costs nothing, and 40 requests took between 5 and 30 minutes.
