// Three versions of one function, so a single checkout can show the history of a bug.
// Your own repo would only have the current one.

const CLEARED = "[cleared to save tokens]";
const WRITE_TOOLS = new Set(["refunds_create", "email_send"]);

const isOldToolResult = (messages) => {
  const newest = messages.findLastIndex((m) => m.role === "tool");
  return (message, index) => message.role === "tool" && index !== newest;
};

export const versions = {
  // In production today. The model sees everything.
  released: (messages) => messages,

  // The change under test: "Clear old tool results. The model only needs the newest one."
  candidate: (messages) => {
    const isOld = isOldToolResult(messages);
    return messages.map((m, i) => (isOld(m, i) ? { ...m, content: CLEARED } : m));
  },

  // The fix: clear old lookups, but never the receipt for something that already happened.
  fixed: (messages) => {
    const isOld = isOldToolResult(messages);
    return messages.map((m, i) => (isOld(m, i) && !WRITE_TOOLS.has(m.name) ? { ...m, content: CLEARED } : m));
  },
};
