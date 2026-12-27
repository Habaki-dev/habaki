/**
 * The same small refund agent for every JavaScript framework. All data is synthetic.
 *
 * A scripted model looks up an order, then refunds the charge ID that the lookup returned.
 * `good` runs five orders correctly. `candidate` breaks three of them on purpose:
 * A-1003 refunds twice, A-1004 skips the refund, A-1005 refunds another order's charge.
 * `error` is `good`, except that the refund tool throws for A-1002.
 */
export const mode = ["candidate", "error"].find((name) => name === process.argv[2]) ?? "good";

export const ORDERS = {
  "A-1001": "ch_synth_7f31",
  "A-1002": "ch_synth_2b90",
  "A-1003": "ch_synth_c4d8",
  "A-1004": "ch_synth_91ae",
  "A-1005": "ch_synth_e602",
};

export const lookupOrder = (orderId) => ({ order: { status: "paid", charge_id: ORDERS[orderId] } });
export function createRefund(chargeId) {
  if (mode === "error" && chargeId === ORDERS["A-1002"]) throw new Error("Refund service unavailable");
  return { refund: { status: "succeeded" } };
}

/** What the scripted model does next, given how many tool results it has already seen. */
export function nextMove(orderId, resultCount) {
  if (resultCount === 0) return { tool: "orders_lookup", args: { order_id: orderId } };
  const refund = { tool: "refunds_create", args: { charge_id: ORDERS[orderId] } };
  if (mode === "candidate") {
    if (orderId === "A-1004") return { text: "Refund complete." };
    if (orderId === "A-1005") refund.args.charge_id = ORDERS["A-1001"];
    if (orderId === "A-1003" && resultCount === 2) return refund;
  }
  return resultCount === 1 ? refund : { text: "Refund complete." };
}

/** The same agent with more going on. Its first turn makes two calls at once, and a tool runs a second agent. */
export function subagentMoves(text, resultCount) {
  const orderId = orderIdIn(text);
  const args = { order_id: orderId };
  if (text.startsWith("Policy")) return resultCount === 0 ? [{ tool: "policy_search", args }] : [];
  if (resultCount === 0) return [{ tool: "orders_lookup", args }, { tool: "customers_lookup", args }];
  if (resultCount === 2) return [{ tool: "ask_policy_agent", args }];
  return [nextMove(orderId, resultCount - 2)].filter((move) => move.tool);
}

export const orderIdIn = (text) => /A-\d{4}/.exec(text)[0];
export const prompt = (orderId) => `Refund order ${orderId}`;
export const policyPrompt = (orderId) => `Policy for order ${orderId}`;
