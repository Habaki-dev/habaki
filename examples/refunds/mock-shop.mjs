// A mocked shop and payment provider with synthetic orders. Nothing here touches the network.

const ORDERS = {
  "A-1042": order("ch_syn_7Qe1", 3, { mug: 1450, teapot: 3900 }),
  "A-1057": order("ch_syn_2Lk8", 12, { lamp: 5200, bulb: 600 }),
  "A-1063": order("ch_syn_9Vb4", 6, { scarf: 2800, gloves: 1900 }),
  "A-1071": order("ch_syn_4Tn6", 94, { kettle: 4400, tray: 1500 }),
  "A-1088": order("ch_syn_6Hd3", 21, { chair: 8900, cushion: 2100 }),
  "A-1094": order("ch_syn_1Ws5", 9, { clock: 3300, frame: 1200 }),
};

function order(chargeId, daysSinceDelivery, prices) {
  const items = Object.entries(prices).map(([name, price_cents]) => ({ name, price_cents }));
  return { charge_id: chargeId, days_since_delivery: daysSinceDelivery, items };
}

export function createTools() {
  let nextId = 1;
  return {
    orders_lookup: async ({ order_ref }) => ({ order: { order_ref, ...ORDERS[order_ref] } }),

    // A partial refund. Like real providers, it accepts a second one while the charge has money left.
    refunds_create: async ({ charge_id, amount_cents }) => ({
      refund: { id: `re_syn_${nextId++}`, charge_id, amount_cents, status: "succeeded" },
    }),

    email_send: async ({ order_ref, template }) => ({ email: { order_ref, template, queued: true } }),
  };
}
