---
title: Lose a reply in an n8n workflow
nav: Lost replies in n8n
description: Test whether an n8n workflow, or any agent that calls web addresses, acts twice when a reply is lost. Drill plays the service on your computer.
order: 11
---

# Lose a reply in an n8n workflow

> **This page is about the next version, which isn't on npm yet.** 1.0.0-rc.2 doesn't have this. It comes as an experiment: nobody has used it on a workflow of their own yet, and its options may change.

An HTTP Request node books a slot. The booking is made, but the reply gets lost, and **Retry On Fail** sends the request again. Now there are two bookings. The same can happen when an AI Agent node uses a request as its tool.

`drill` can test this. It plays the booking service at an address on your computer, and you point a copy of your workflow at it. It then loses replies there and counts the bookings. It works for every agent that calls its tools at a web address that you can change.

**Drill never passes a request on to a real service. But n8n is a program of its own, and drill can't stop what it does elsewhere.** Every node in the copy that still has a real address, or a real account, does real work. That happens in every run, so at least four times. Drill reads the exported copy first and starts nothing while it finds such a step. It can't always see whether n8n runs that same version. Read step 1 before you start anything.

## What can be tested

| Your agent | Can drill test it? |
| --- | --- |
| n8n on your own computer or server, with HTTP Request nodes or HTTP Request tools | Yes. Run drill on the same computer |
| n8n nodes for one app, such as Google Calendar or Gmail | No. Most of them have a fixed address. In the copy you can put an HTTP Request node in their place, with the same settings for errors and retries. That tests your workflow, not the node |
| n8n Cloud, Retell, Vapi and other hosted platforms | Not directly. They can't reach an address on your computer. [More below](#hosted-platforms) |
| Your own program, when you can change the address that it calls | Yes |

Read [what a lost reply does](./lost-reply.md) first. You need Habaki installed as in the [quickstart](../quickstart.md).

## 1. Make a copy of the workflow

Do all of this in a copy. Never change the live workflow so that its address comes from outside. Then anyone who can start it could send your requests somewhere else.

1. Duplicate the workflow. The copy has the same **error workflow** as the original, which may text or email someone. Drill makes the copy fail on purpose, so that would happen for real. Open **Settings** in the menu of the copy and take the error workflow out.
2. Deactivate, or delete, every step that writes, sends or pays and that drill won't play. That includes steps that start another workflow.
3. Let it start with a **Webhook** node that is called `Webhook`: method `POST`, and **Respond** set to **When Last Node Finishes**. If it replaces another trigger, or has another name than the old one, correct the steps that read from the old one. The data that you send is in `body`. A duplicated webhook gets a new path, so copy its production URL.
4. In each HTTP Request node that stays, switch the **URL** field from **Fixed** to **Expression**. Then put this in place of the start of the address, such as `https://api.example.com`:

   ```text
   {{ $('Webhook').first().json.body.base }}
   ```

   Drill sends its own address there, another one for each run. Set **Authentication** to **None** in these nodes too. Drill doesn't need an account.
5. Leave the settings for errors and retries as they are. They are what you test.
6. Publish the copy. Then open **Version history** in its menu. The top line has to say **Published**. If it says **Current changes** alone, publish again. Choose **Download** in the menu of that line, and save the file next to your test as `book-a-slot.json`.

Do step 6 again after each change. **n8n runs the published version, not what you see in the editor.** A step that you deactivated but didn't publish still acts for real. **Export JSON** in the menu of the workflow gives you the editor's version, and drill can't see that in the file.

If you can use n8n's command line, this exports what really runs:

<!-- not run: needs n8n -->
```bash
n8n export:workflow --id=<id of the copy> --published --output=book-a-slot.json
```

The id is the last part of the copy's address in the browser. That file also has the name and email address of the workflow's owner, so keep it out of a public repository.

All runs send the same job. Take out steps that remember earlier runs, such as a chat memory, or the later runs start from what the first one did.

To try it first, import this invented workflow. Its one request books a slot and is sent up to three times:

```json title="book-a-slot.json"
{
  "id": "bookaslotdrill01",
  "name": "Book a slot (copy for the drill)",
  "settings": { "executionOrder": "v1" },
  "nodes": [
    {
      "id": "1", "name": "Webhook", "type": "n8n-nodes-base.webhook", "typeVersion": 2, "position": [0, 0],
      "webhookId": "book-a-slot",
      "parameters": { "httpMethod": "POST", "path": "book-a-slot", "responseMode": "lastNode", "options": {} }
    },
    {
      "id": "2", "name": "Book", "type": "n8n-nodes-base.httpRequest", "typeVersion": 4.2, "position": [220, 0],
      "retryOnFail": true, "maxTries": 3, "waitBetweenTries": 1000,
      "parameters": {
        "method": "POST",
        "url": "={{ $('Webhook').first().json.body.base }}/bookings",
        "sendBody": true, "specifyBody": "json",
        "jsonBody": "={{ JSON.stringify({ patient: $json.body.patient, slot: $json.body.slot }) }}",
        "options": {}
      }
    }
  ],
  "connections": { "Webhook": { "main": [[{ "node": "Book", "type": "main", "index": 0 }]] } }
}
```

## 2. Write the drill

`routes` says which request is which tool. The path is the part after the address that you replaced. Pick names that say what a request does, such as `find_booking` or `create_credit`. Drill reads the name to tell a lookup from a change.

```js title="booking.test.mjs"
import test from "node:test";
import { drill } from "habaki";

test("a lost reply doesn't book twice", async () => {
  await drill({
    agent: async (tools, base) => {
      const response = await fetch("http://127.0.0.1:5678/webhook/book-a-slot", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ base, patient: "P-1001", slot: "2027-01-05T10:00" }),
      });
      if (!response.ok) throw new Error(`The workflow failed with status ${response.status}.`);
      return response.json();
    },
    allowHosts: ["127.0.0.1"],
    web: { routes: { create_booking: "POST /bookings" }, workflow: "book-a-slot.json" },
    action: "create_booking",
    reply: { ok: true },
    id: ["patient", "slot"],
    key: "Idempotency-Key",
  });
});
```

`allowHosts` lets this file start n8n. Use the address where your n8n runs.

`workflow` is the exported copy. Drill reads it before it starts anything. If a step may act for real, the test stops there and names it:

```text
Not started. 2 steps in the workflow may act for real, each time that drill starts it. That is usually 4 times or more.
  - "Tell the CRM": its address doesn't begin with the one from drill.
  - "Email the patient": it is a step of the type gmail. Drill can't stop it or tell what it does.
What to do, in the copy and never in the original:
  1. Deactivate each step in this list that the test doesn't need.
  2. To send a request to drill, let its URL begin with {{ $('Webhook').first().json.body.base }}
  3. Publish the copy, export it again and replace the old file. n8n runs what you published, not what you see in the editor. In its Version history, the top line has to say Published.
If you have checked that a step may run for real, such as a chat model, put its name in web.allowSteps.
```

Drill names every step that it doesn't know to be harmless, so also a **Code** node, a chat model, a community node and a version that is newer than the ones we read. It also names a few harmless steps when they are set to do more: a reply that redirects, SQL in a **Merge** node, your own code in a **Sort** node, and the old AI Agent that uses a database. When you have looked at such a step and it may run, name it: `allowSteps: ["OpenAI Chat Model"]`, next to `workflow`. A paid model then costs money in each run. Some chat model nodes have tools of their own, such as a web search or an MCP server. Turn those off first, because drill can't see what they do.

<!-- not run: needs a running n8n -->
```bash
node --test
```

This takes about half a minute, because drill waits after each run for a request that comes late. The result for the invented workflow:

```text
✓ Nothing lost                  done once.
✗ Done, but the reply was lost  done twice.    The agent tried again without checking.
✓ Not done, and no reply        done once.     The agent tried again.
✗ Still running, and no reply   done twice.    The agent tried again without checking.
```

If your workflow looks something up, give that a route and a reply too, and let the reply show what was done:

```js
web: { routes: { create_booking: "POST /bookings", find_booking: "GET /bookings/:patient" } },
tools: { find_booking: pretend((args, done) => ({ booked: done.some(booking => booking.patient === args.patient) })) },
```

If your real service refuses a second booking for the same slot, say so with `repeatReply`, or the drill counts a double booking that can't happen. [How it works](./lost-reply.md#would-it-happen-for-real).

A request that only sets a value, such as a `PUT` that moves a visit to a new time, often does no harm when it comes twice. Drill counts it as done twice all the same. Test the requests that make something new.

Import `pretend` from `habaki` as well. To answer "not found", let the function throw `Object.assign(new Error("Not found"), { status: 404 })`.

## 3. Fix it

Send an idempotency key that is made from the job, if your service honors one. In the HTTP Request node, turn on **Send Headers** and add `Idempotency-Key` with a value such as:

```text
booking-{{ $('Webhook').first().json.body.patient }}-{{ $('Webhook').first().json.body.slot }}
```

Every try then sends the same key, and the drill passes. That relies on your service: if it ignores the header, there are still two bookings. If it takes no key, turn **Retry On Fail** off for that node, and hand a failed request to a person. Name the request that does that in `ask`.

A webhook can also arrive twice. Add `startTwice: true` to test that. It starts the workflow with the same job again, once later and once at the same time.

The result ends with a note that drill saw only the requests to its own address, also when it passes.

## What the agent gets

- **Arguments.** The fields of the body (JSON or a form), the query, and the parts of the path with a colon, such as `:patient`. If one name comes twice, the path wins, then the body. Of the headers, drill reads only `key` and those with "idempoten" in their name.
- **Replies.** Your data as JSON, with status 200.
- **A lost reply.** Drill closes the connection without an answer. In n8n that is an error, as a timeout is, but with another text, and it comes at once. To test a service that answers with an error text in place of that, set `lostReply` to that data. It is sent with status 200. Drill can't send a lost reply with another status, such as 504.

What the model of an **AI Agent** node is told depends on the version of that node. This is what we saw in n8n 2.50.20, with the tool's default settings:

| AI Agent node | The connection is closed, as drill does it | The request times out |
| --- | --- | --- |
| Version 3 and 3.1, the newest | "The connection to the server was closed unexpectedly, perhaps it is offline. You can retry the request immediately or wait and retry later." | "The connection was aborted, perhaps the server is offline" |
| Version 2.2, in older workflows | An empty text | An empty text |

So a newer node tells the model that it can try again, although the booking may have been made. After a real timeout it doesn't say that, so a model may try again more often in the drill than after a timeout. In an older node, the model can't know that anything went wrong. To give it the error, set **On Error** to **Continue** in the settings of the tool.

## n8n in Docker

Inside a container, `127.0.0.1` is the container. On Linux, start n8n with `--add-host host.docker.internal:host-gateway`, let drill listen where the container can reach it, and send that name:

```js
web: { routes, workflow: "book-a-slot.json", host: "172.17.0.1" },
// and in the body of the webhook:
base: base.replace("172.17.0.1", "host.docker.internal"),
```

`172.17.0.1` is Docker's usual address for your computer. `docker network inspect bridge` shows yours. Don't use `0.0.0.0` in a network that you share: everyone in it can then reach the port, though not without the address that drill makes up. We didn't try Docker on a Mac or on Windows.

## Programs other than n8n

Drill can't read these. If your test lets the agent reach other hosts or start programs, drill asks you to check the program yourself: nothing in it may act for real. Then set `web: { routes, testCopy: true }`. Without that it doesn't start.

## When the address can't come from outside

Give drill a fixed port, such as `web: { routes, workflow: "book-a-slot.json", port: 4010 }`, and type `http://127.0.0.1:4010` into the copy. Then every run has the same address. A request that comes very late is counted in the next run, so keep `quietMs` longer than the longest wait between two tries. `startTwice` doesn't work with a fixed port.

`quietMs` is how long no request may come before a run is over. The default is 6000, because n8n waits up to 5 seconds between two tries. If your workflow waits longer, such as in a **Wait** node, raise it, and `timeoutMs` with it. If it always answers when all its work is done, 100 is enough.

## Hosted platforms

Retell [blocks addresses on your computer](https://docs.retellai.com/build/single-multi-prompt/custom-function), and for Vapi you [need a tunnel](https://docs.vapi.ai/cli/webhook). A tunnel gives your computer a public address. Habaki doesn't open one, and we haven't tried drill with one, so we can't say that it works.

What their documentation says is still worth knowing. Retell can send a request again after a timeout, up to 5 times, if you set `max_retry`. The default is 0. Vapi's API Request tool doesn't send it again, but the service may still be working on it.

You can test the program behind your address, if it calls other services and you can change where it finds them. That doesn't test what the hosted model does after a timeout.

## Limits

- Drill sees only the requests that come to its own address. If the agent also books somewhere else, the result doesn't show it, and drill can't stop it. For an agent that runs inside your test file, [everything else is blocked](./lost-reply.md#what-keeps-real-tools-out).
- `workflow` is only a file. Unless n8n's command line wrote it, drill can't see whether n8n runs that version. It never sees whether your test starts that workflow, what a step in `allowSteps` does, or a proxy that is set for the whole n8n.
- A request that `routes` doesn't have gets status 404, and the result is "can't tell". It names the request without its IDs.
- One tool for each method and path. Services that take everything at one address, such as GraphQL, don't work. There is no sign-in and no HTTPS.
- `restart` doesn't work here. Drill can't crash another program.
- A workflow that stops with an error after the loss gives "can't tell". Whether someone sees that error depends on your n8n.
- For JavaScript and TypeScript test files only. `habaki_drill.py` can't play a web service. The agent itself can be written in anything.
- Tried with n8n 2.50.20 on Linux, from npm and in Docker, with one to four HTTP Request nodes, with an AI Agent node, with a list of three items, and with a workflow that answers at once. The model was a script, not a real one.

[What a pass doesn't prove](./lost-reply.md#what-a-pass-doesnt-prove) holds here as well. All options are in the [SDK reference](../reference/sdk.md#drill).
