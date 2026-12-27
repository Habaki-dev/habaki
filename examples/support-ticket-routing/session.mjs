// Three versions of one function, so a single checkout can show the history of a bug.
// Your own repo would only have the current one.

let sharedSession;
let sharedToken;

export const versions = {
  // In production today. Every ticket logs in again, which is slow.
  released: async (desk) => ({ token: await desk.login(), ticketId: null }),

  // The change under test: "Log in once and reuse the session."
  // It also shares ticketId, and tickets are handled two at a time.
  candidate: (desk) => {
    sharedSession ??= desk.login().then((token) => ({ token, ticketId: null }));
    return sharedSession;
  },

  // The fix: share the login, and give each ticket its own state.
  fixed: async (desk) => {
    sharedToken ??= desk.login();
    return { token: await sharedToken, ticketId: null };
  },
};
