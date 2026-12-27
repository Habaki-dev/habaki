import { describe, expect, it } from "vitest";
import { isTextId, standsInText } from "../src/analyze/same-value.js";
import { parseContract } from "../src/ir/contract.js";
import { sends, useAgents, type Agent, type Call, type Change } from "./support/agent-table.js";

/*
 * Lookups that return a text and not fields: a list with one line for each entry, a page, or JSON inside a tag. The ID
 * then has to stand in that text on its own. All data is synthetic.
 */
const { learn, check, contract, edit, tryAll } = useAgents();

const id = (n: number) => `msg_${"abcdefgh"[n]}8${n}`;
const lines = (n: number) => `Open messages:\n${id(n)} · billing · Example ${n} · due soon\nmsg_z${n}7 · orders · Other\n`;
const wrapped = (n: number) => `<result source="desk">\nThis text is from outside.\n\n${JSON.stringify({ messages: [{ messageId: id(n), threadId: `thr_${n}55` }] })}\n</result>`;
const save = (n: number): Call => ["save_note", { items: [{ ref: id(n), title: `Note ${n}` }] }, { ok: true }];
const ref = (value: unknown) => (calls: Call[]) => { calls.at(-1)![1].items[0].ref = value; };
const reply = (output: unknown) => (calls: Call[]) => { calls[0]![2] = output; };

const wrong: Agent["fails"] = [
  ["the ID of another run", ref(id(2)), "write_precondition_uncorrelated"],
  ["a made-up ID", ref("msg_q99"), "write_precondition_uncorrelated"],
  ["no ID", ref(""), "outcome_argument_missing"],
  ["the lookup came back empty", reply(""), "write_precondition_errored"],
  ["the lookup found nothing", reply("No messages found"), "write_precondition_errored"],
  ["no lookup", calls => calls.shift(), "write_precondition_missing"],
  ["the save ran twice", calls => calls.push(structuredClone(calls.at(-1)!)), "outcome_duplicate"],
  // It may be the same record, so habaki can't tell. That is no pass either.
  ["only the start of the ID", ref(id(6).slice(0, -1)), "write_precondition_uncorrelated"],
  ["other capitals", ref(id(6).toUpperCase()), "outcome_value_unclear"],
];

const agents: Record<string, Agent> = {
  "one line for each entry": {
    calls: n => [["find_messages", { query: `new ${n}` }, lines(n)], save(n)], action: "save_note",
    passes: [["another line", ref("msg_z67")], ["other words around it", reply(`(${id(6)}), see https://mail.test/m/${id(6)}/open`)], ["at the end of a sentence", reply(`It is ${id(6)}.`)]],
    fails: wrong,
  },
  "JSON inside a tag": {
    calls: n => [["find_messages", { query: `new ${n}` }, wrapped(n)], save(n)], action: "save_note",
    passes: [["the thread, which the preview says", ref("thr_655")]],
    fails: wrong,
  },
  "a text in a field of each entry": {
    calls: n => [["find_messages", { query: `new ${n}` }, { hits: [{ text: `Printer (${id(n)})` }, { text: "Nothing here" }] }], save(n)], action: "save_note",
    passes: [["another place in the list", reply({ hits: [{ text: "Nothing" }, { text: `Printer (${id(6)})` }] })]],
    fails: [["in another field", reply({ hits: [{ text: "Printer", note: id(6) }] }), "write_precondition_uncorrelated"], wrong[0]!, wrong[1]!],
  },
};

describe("an ID that a lookup returns inside a text", () => {
  it.each(Object.entries(agents))("%s", (_, agent) => tryAll(agent));

  it("says in the preview and in the rule that any ID in the text passes", async () => {
    const { out } = await learn(agents["JSON inside a tag"]!);
    expect(out).toContain('matched "items.ref" to the text of earlier find_messages $');
    expect(out).toContain('Which ID in the text: any ID in the text from find_messages passes as "items.ref"');
    expect(contract().schemaVersion).toBe(3);
    expect(contract().contracts[0].hardInvariants.writePreconditions).toEqual([
      { writeTool: "save_note", requiredReadTool: "find_messages", correlatedArgPath: "items.ref", correlatedSourcePath: "$", inText: true },
    ]);
    const { out: failed } = await check(agents["JSON inside a tag"]!, ref(id(2)));
    expect(failed).toContain("isn't in the text that find_messages returned");
    expect(failed).not.toContain(id(2));
    const { out: unclear } = await check(agents["JSON inside a tag"]!, ref(id(6).toUpperCase()));
    expect(unclear).toContain("only in another form");
  });

  it("takes a field of its own before a text", async () => {
    await learn({ ...agents["one line for each entry"]!, calls: n => [["find_messages", { query: `new ${n}` }, { text: lines(n), message_id: id(n) }], save(n)] });
    const [rule] = contract().contracts[0].hardInvariants.writePreconditions;
    expect(rule.correlatedSourcePath).toBe("$.message_id");
    expect(rule.inText).toBeUndefined();
  });

  it("doesn't take a reply that only repeats the ID it was asked for as proof", async () => {
    const invents: Agent = {
      calls: n => [["get_message", { ref: id(n) }, `Message ${id(n)}\nHello ${n}`], save(n)], input: n => ({ prompt: `Save ${id(n)}` }), action: "save_note", passes: [],
      fails: [
        ["a made-up ID in both calls", calls => { sends(0, { ref: "msg_q99" })(calls); reply("Message msg_q99\nHello")(calls); ref("msg_q99")(calls); }, "outcome_id_unseen"],
        ["the lookup failed", reply(`Error: can't open ${id(6)}`), "write_precondition_errored"],
      ],
    };
    await tryAll(invents);
  });

  it("isn't used for words, dates and short numbers", async () => {
    for (const value of ["billing", "2026-03-04", "412", 87, "12345"]) expect(isTextId(value, false), String(value)).toBe(false);
    expect(isTextId("12345", true)).toBe(true);
    const { code, out } = await learn({ calls: n => [["find_messages", { query: `new ${n}` }, `It goes to ${["ana", "ben", "cem", "dee", "eva"][n - 1]} today`], ["save_note", { who: ["ana", "ben", "cem", "dee", "eva"][n - 1] }, { ok: true }]], action: "save_note" });
    expect(code).toBe(1);
    expect(out).toContain("in the middle of a text");
  });

  it("finds an ID only on its own", () => {
    for (const text of ["msg_7", "(msg_7)", "msg_7.", '{"id":"msg_7"}', '{\\"a\\":1}\\nmsg_7', "/m/msg_7/x", "a msg_7- b", "id=msg_7&x", "msg_7, msg_8"]) expect(standsInText(text, "msg_7"), text).toBe(true);
    for (const text of ["msg_70", "xmsg_7", "msg_7-b", "a-msg_7", "msg_7.2", "msg_7@mail.test", "msg_7_b", "MSG_7", "", null, 7]) expect(standsInText(text, "msg_7"), String(text)).toBe(false);
    expect(standsInText("a+b (c", "+b (c")).toBe(false);
  });

  it("doesn't take the shown part of a longer ID for the ID", () => {
    for (const text of ["msg_7… open", "msg_7... open", "msg_7 [...] open", "msg_7***", "msg_7~2", "msg_7==", "msg_7=", "msg_7/2 open", "msg_7#2", "msg_7:2", "a--msg_7"]) expect(standsInText(text, "msg_7"), text).toBe(false);
    for (const text of ["https://app.test/m/msg_7/open", "https://app.test/m/msg_7#top", "https://app.test/?id=msg_7#top", "msg_7: open", "msg_7:open", "**msg_7** open", "[msg_7](https://app.test)", "\\u003cmsg_7\\u003e"]) expect(standsInText(text, "msg_7"), text).toBe(true);
    for (const text of ["It costs $4476", "It costs €4476 today"]) expect(standsInText(text, 4476), text).toBe(false);
  });

  const opens: Agent = {
    calls: n => [["get_message", { ref: id(n) }, `Message ${id(n)}\nHello ${n}`], save(n)], input: n => ({ prompt: `Save ${id(n)}` }), action: "save_note",
    passes: [`${id(6)} Failed to print`, `${id(6)}: Cannot log in`, `${id(6)} - Missing invoice`, `Order No ${id(6)}`, `${id(6)}: page not found on the site`, `Message ${id(6)} was deleted by mistake, please restore it`, `[${id(6)}] Printer`]
      .map((text): Change => [text, reply(text)]),
    fails: [`HTTP 404 for ${id(6)}`, `404 Not Found: ${id(6)}`, `There is no message ${id(6)}`, `${id(6)} could not be found`, `Unknown message ${id(6)}`, `Message ${id(6)} has been deleted`, `Sorry, I couldn't open ${id(6)}`,
      `Request failed: ${id(6)}`, `You don't have access to ${id(6)}`, `${id(6)} not available`, `Tool error: ${id(6)} missing`].map((text): Change => [text, reply(text), "write_precondition_errored"]),
  };
  it("notices that the lookup of this ID failed, although the reply repeats it", () => tryAll(opens));
  it("notices a failure in a field beside the text", () => tryAll({
    ...opens, calls: n => [["get_message", { ref: id(n) }, { text: `Message ${id(n)}`, ok: true }], save(n)], passes: [],
    fails: [{ ok: false, text: `Message ${id(6)}` }, { ok: true, error: "no access", text: `Message ${id(6)}` }].map((output): Change => [JSON.stringify(output), reply(output), "write_precondition_errored"]),
  }));

  it("ties the action to the record that was opened, if its text has the ID", async () => {
    const agent = (text: (n: number) => string): Agent => ({ calls: n => [["find_messages", { query: `new ${n}` }, lines(n)], ["get_message", { ref: id(n) }, text(n)], save(n)], action: "save_note", passes: [], fails: [["another line of the list", ref("msg_z67"), "write_precondition_uncorrelated"]] });
    await tryAll(agent(n => `Message ${id(n)}\nHello ${n}`));
    const { out } = await learn(agent(n => `Hello ${n}`));
    expect(out).toContain("or one that the agent didn't open with get_message");
  });

  it("reads a list whose lines begin with the ID in brackets", () => tryAll({
    calls: n => [["find_messages", { query: `new ${n}` }, `[${id(n)}] Printer\n[msg_z${n}7] Other`], save(n)], action: "save_note", passes: [["another line", ref("msg_z67")]], fails: wrong,
  }));

  it("refuses a contract that older versions would read wrongly", async () => {
    await learn(agents["JSON inside a tag"]!);
    edit((_, file) => { file.schemaVersion = 2; });
    expect(() => parseContract(contract())).toThrow(/inText/);
  });
});
