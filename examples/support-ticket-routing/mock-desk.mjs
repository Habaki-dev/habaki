// A mocked help desk with synthetic tickets. Nothing here touches the network.

import { setTimeout as sleep } from "node:timers/promises";

export const LATENCY_MS = 5; // One delay for every call keeps the order of events the same on every run.

const TICKETS = {
  "WEB-201": { id: "TK-syn-7851", subject: "Charged twice in March" },
  "APP-194": { id: "TK-syn-9422", subject: "Locked out after password reset" },
  "WEB-224": { id: "TK-syn-6394", subject: "Parcel says delivered, nothing here" },
  "APP-208": { id: "TK-syn-1720", subject: "Invoice shows the wrong company" },
  "WEB-273": { id: "TK-syn-3317", subject: "WIN A FREE CRUISE" },
  "APP-351": { id: "TK-syn-4318", subject: "Login code never arrives" },
  "WEB-377": { id: "TK-syn-1073", subject: "Parcel stuck for nine days" },
};

export const desk = {
  login: async () => {
    await sleep(LATENCY_MS);
    return "synthetic-token";
  },
  tickets_lookup: async ({ reference }) => {
    await sleep(LATENCY_MS);
    return { ticket: { reference, ...TICKETS[reference] } };
  },
  // The desk accepts any ticket that exists, so routing the wrong one still succeeds.
  tickets_route: async ({ ticket_id }) => {
    await sleep(LATENCY_MS);
    return { acknowledged: Object.values(TICKETS).some(({ id }) => id === ticket_id) };
  },
};
