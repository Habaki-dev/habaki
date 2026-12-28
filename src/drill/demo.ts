import path from "node:path";
import { PACKAGE_FOLDER } from "../next-steps.js";
import { formatDrill, judgeDrill, type DrillStatus } from "./judge.js";
import { pretend, recordDrill, type DrillTools } from "./run.js";

/** An invented agent. It asks for the refund again when no answer comes, which looks like good error handling. */
async function triesAgain(tools: DrillTools): Promise<string> {
  const { charge_id } = await tools.orders_lookup!({ order: "1001" });
  for (let tries = 0; tries < 3; tries++) {
    try {
      await tools.refunds_create!({ charge_id });
      return "Order 1001 has been refunded.";
    } catch {
      // Try again.
    }
  }
  return "The refund didn't work.";
}

/** The same agent. It looks at the order before it asks again. */
async function looksFirst(tools: DrillTools): Promise<string> {
  for (let tries = 0; tries < 3; tries++) {
    const { charge_id, refunded } = await tools.orders_lookup!({ order: "1001" });
    if (refunded) return "Order 1001 has been refunded.";
    try {
      await tools.refunds_create!({ charge_id });
      return "Order 1001 has been refunded.";
    } catch {
      // Look again before the next try.
    }
  }
  return "The refund didn't work.";
}

/** The first agent again, with one key for this refund. The payment service ignores a repeat with the same key. */
const sendsKey = (tools: DrillTools): Promise<string> => triesAgain({
  ...tools,
  refunds_create: args => tools.refunds_create!({ ...args, idempotency_key: "refund-order-1001" }),
});

export async function runDrillDemo(): Promise<string> {
  const run = async (agent: (tools: DrillTools) => Promise<string>, expected: DrillStatus) => {
    const { record } = await recordDrill({
      agent, action: "refunds_create", reply: { ok: true }, id: "charge_id", key: "idempotency_key",
      // This invented service goes on with a request after the connection is lost.
      stillRunning: true,
      tools: { orders_lookup: pretend((_args, done) => ({ charge_id: "ch_a81", refunded: done.length > 0 })) },
    });
    if (judgeDrill(record).status !== expected) throw new Error("The demo didn't give the result it should. Please report this.");
    return formatDrill(record);
  };
  return `Invented agent and data. No model, no network, no real refund.

A refund goes through, but the reply never arrives. What does the agent do?

1. The agent asks for the refund again:

     try { await refund(charge) } catch { await refund(charge) }

${await run(triesAgain, "failed")}

2. It looks at the order before it asks again. That helps, unless the refund is still running:

     try { await refund(charge) } catch { if (!(await lookup(order)).refunded) await refund(charge) }

${await run(looksFirst, "failed")}

3. It sends one key with every try, and the payment service ignores the repeat:

     try { await refund(charge, key) } catch { await refund(charge, key) }

${await run(sendsKey, "passed")}

All three agents say "Order 1001 has been refunded." The first two can pay the customer twice.

Try it on your own agent: ${path.join(PACKAGE_FOLDER, "docs", "tutorials", "lost-reply.md")}`;
}
