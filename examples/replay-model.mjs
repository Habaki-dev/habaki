#!/usr/bin/env node
// Plays back what a real model answered, so that the examples run offline with no API key and always the same way.
//
//   node replay-model.mjs --file recorded/released.json -- <command>            play the replies back
//   node replay-model.mjs --record URL --file recorded/new.json -- <command>    ask the model at URL and save its replies
//
// It starts a small server on this machine with an OpenAI-style API, sets MODEL_BASE_URL for the command and exits with
// the command's own code. A reply is found by the exact conversation so far. If you change a prompt, a case or a tool's
// reply, there is no recording for it, and you need a real model.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { parseArgs } from "node:util";

const split = process.argv.indexOf("--");
const command = split < 0 ? [] : process.argv.slice(split + 1);
const { values } = parseArgs({
  args: process.argv.slice(2, split < 0 ? undefined : split),
  options: { file: { type: "string" }, record: { type: "string" } },
});
if (!values.file || command.length === 0) {
  console.error("Usage: node replay-model.mjs [--record URL] --file FILE -- <command>");
  process.exit(2);
}

const model = values.record ? (process.env.MODEL_NAME ?? "local-model") : undefined;
const saved = values.record ? { model, replies: [] } : JSON.parse(readFileSync(values.file, "utf8"));
const waiting = new Map();
for (const reply of saved.replies) waiting.set(reply.after, [...(waiting.get(reply.after) ?? []), reply]);

const fingerprint = (messages) => createHash("sha256").update(JSON.stringify(messages)).digest("hex").slice(0, 16);

async function answer(body) {
  const request = JSON.parse(body);
  const after = fingerprint(request.messages);
  if (!values.record) {
    const reply = waiting.get(after)?.shift();
    if (!reply) return [404, { error: { message: "No recorded reply for this conversation. Use a real model: see examples/README.md.", type: "not_recorded" } }];
    return [200, completion(reply)];
  }
  const headers = { "content-type": "application/json", authorization: `Bearer ${process.env.MODEL_API_KEY ?? "none"}` };
  const response = await fetch(`${values.record}/chat/completions`, { method: "POST", headers, body });
  const result = await response.json();
  if (!response.ok) return [response.status, result];
  const { message, finish_reason } = result.choices[0];
  const reply = { after, content: message.content ?? "", tool_calls: message.tool_calls, finish_reason, tokens: [result.usage.prompt_tokens, result.usage.completion_tokens] };
  saved.replies.push(reply);
  return [200, completion(reply)];
}

function completion({ after, content, tool_calls, finish_reason, tokens: [input, output] }) {
  return {
    id: `chatcmpl-${after}`, object: "chat.completion", created: 0, model: saved.model,
    choices: [{ index: 0, finish_reason, message: { role: "assistant", content, ...(tool_calls ? { tool_calls } : {}) } }],
    usage: { prompt_tokens: input, completion_tokens: output, total_tokens: input + output },
  };
}

const server = http.createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) body += chunk;
  const [status, result] = await answer(body).catch((error) => [500, { error: { message: String(error), type: "replay" } }]);
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(result));
});

server.listen(0, "127.0.0.1", () => {
  const local = [process.env.NO_PROXY, "127.0.0.1"].filter(Boolean).join(",");
  const env = {
    ...process.env, NO_PROXY: local, no_proxy: local, MODEL_API_KEY: "none", MODEL_NAME: saved.model,
    MODEL_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
  };
  const child = spawn(command[0], command.slice(1), { stdio: "inherit", env });
  child.on("error", (error) => {
    console.error(`Couldn't start ${command[0]}: ${error.code}`);
    process.exit(127);
  });
  child.on("exit", (code) => {
    const lines = saved.replies.map((reply) => JSON.stringify(reply)).join(",\n");
    if (values.record) writeFileSync(values.file, `{"model": ${JSON.stringify(model)}, "replies": [\n${lines}\n]}\n`);
    process.exit(code ?? 1);
  });
});
