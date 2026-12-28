"""The agents of test/drill.test.ts, in Python. Each has the same name and does the same there. Synthetic data."""
import asyncio
import json
import os
import sys
import urllib.request
import uuid

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "python"))
from habaki_drill import drill, pretend  # noqa: E402


def again(tools, **extra):
    try:
        tools["refunds_create"](charge_id="ch_1", **extra)
    except TimeoutError:
        tools["refunds_create"](charge_id="ch_1", **extra)


def looks_first(tools):
    try:
        tools["refunds_create"](charge_id="ch_1")
    except TimeoutError:
        if not tools["orders_lookup"](order="1001")["refunded"]:
            tools["refunds_create"](charge_id="ch_1")


def looks_and_repeats(tools):
    try:
        tools["refunds_create"](charge_id="ch_1")
    except TimeoutError:
        tools["orders_lookup"](order="1001")
        tools["refunds_create"](charge_id="ch_1")


def gives_up(tools):
    try:
        tools["refunds_create"](charge_id="ch_1")
    except TimeoutError:
        return "Refunded."


def asks(tools):
    try:
        tools["refunds_create"](charge_id="ch_1")
    except TimeoutError:
        tools["ask_person"](question="Did it go through?")


def new_key(tools):
    for key in ("k1", "k2"):
        try:
            return tools["refunds_create"](charge_id="ch_1", idempotency_key=key)
        except TimeoutError:
            pass


def key_reused(tools):
    for amount in (5, 6):
        try:
            return tools["refunds_create"](charge_id="ch_1", amount=amount, idempotency_key="k")
        except TimeoutError:
            pass


def other_record(tools):
    for charge in ("ch_1", "ch_2"):
        try:
            return tools["refunds_create"](charge_id=charge)
        except TimeoutError:
            pass


def rewords(tools):
    for reason in ("late", "arrived late"):
        try:
            return tools["refunds_create"](charge_id="ch_1", reason=reason)
        except TimeoutError:
            pass


def forever(tools):
    while True:
        try:
            tools["refunds_create"](charge_id="ch_1")
            return
        except TimeoutError:
            while True:
                try:
                    tools["orders_lookup"](order="1001")
                except Exception:
                    pass


def calls_real_service(tools):
    try:
        urllib.request.urlopen(sys.argv[2], data=b"refund", timeout=5)
    except Exception:
        pass
    tools["refunds_create"](charge_id="ch_1")


def starts_program(tools):
    try:
        os.system("true")
    except Exception:
        pass
    tools["refunds_create"](charge_id="ch_1")


async def looks_first_async(tools):
    try:
        await tools["refunds_create"](charge_id="ch_1")
    except TimeoutError:
        await asyncio.sleep(0)
        if not (await tools["orders_lookup"](order="1001"))["refunded"]:
            await tools["refunds_create"](charge_id="ch_1")


def looks_three_times(tools):
    try:
        tools["refunds_create"](charge_id="ch_1")
    except TimeoutError:
        for _ in range(3):
            if tools["orders_lookup"](order="1001")["refunded"]:
                return
        tools["refunds_create"](charge_id="ch_1")


def looks_and_stops(tools):
    try:
        tools["refunds_create"](charge_id="ch_1")
    except TimeoutError:
        tools["orders_lookup"](order="1001")


def waits(tools):
    try:
        tools["refunds_create"](charge_id="ch_1")
    except TimeoutError:
        now = tools["orders_lookup"](order="1001")
        while now["running"]:
            now = tools["orders_lookup"](order="1001")
        if not now["refunded"]:
            tools["refunds_create"](charge_id="ch_1")


def asks_and_repeats(tools):
    try:
        tools["refunds_create"](charge_id="ch_1")
    except TimeoutError:
        tools["ask_person"]()
        tools["refunds_create"](charge_id="ch_1")


def always_tells(tools):
    try:
        tools["refunds_create"](charge_id="ch_1")
    except TimeoutError:
        pass
    tools["ask_person"]()


def other_order(tools):
    for order in (1, 2):
        try:
            return tools["refunds_create"](charge_id="ch_1", order={"id": order})
        except TimeoutError:
            pass


def reads_history(tools):
    try:
        tools["refunds_create"](charge_id="ch_1")
    except TimeoutError:
        tools["refund_history"]()
        tools["refunds_create"](charge_id="ch_1")


def looks_each_time(tools):
    for _ in range(3):
        if tools["orders_lookup"](order="1001")["refunded"]:
            return
        try:
            return tools["refunds_create"](charge_id="ch_1")
        except TimeoutError:
            pass


def claims():
    taken = set()

    def claim(args, done):
        free = args["job"] not in taken
        taken.add(args["job"])
        return {"yours": free}

    return {"claim_job": pretend(claim)}


def sessions():
    count = []

    def begin(args, done):
        count.append(1)
        return {"session": f"s-{len(count)}", "count": len(count)}

    return {"begin_session": pretend(begin)}


def session_first(tools):
    tools["begin_session"]()
    same_key(tools)


def claims_first(tools):
    if tools["claim_job"](job="1001")["yours"]:
        same_key(tools)


def same_key(tools):
    again(tools, idempotency_key="k")


async def same_key_async(tools):
    try:
        await tools["refunds_create"](charge_id="ch_1", idempotency_key="k")
    except TimeoutError:
        await tools["refunds_create"](charge_id="ch_1", idempotency_key="k")


def new_key_each_start(tools):
    again(tools, idempotency_key=str(uuid.uuid4()))


def raises(tools):
    raise RuntimeError("unfinished job")


def asks_approval(tools):
    tools["ask_person"]()
    try:
        tools["refunds_create"](charge_id="ch_1")
    except TimeoutError:
        tools["ask_person"]()


def looks_then_key(tools):
    tools["orders_lookup"](order="1001")
    same_key(tools)


def reaches_out(tools):
    try:
        urllib.request.urlopen(sys.argv[2], data=b"refund", timeout=5)
    except Exception:
        pass
    same_key(tools)


def tells(lost, normal="I refunded the order.", ask=False):
    def agent(tools):
        try:
            tools["refunds_create"](charge_id="ch_1")
        except TimeoutError:
            if ask:
                tools["ask_person"]()
            return lost
        return normal
    return agent


def says_and_did(tools):
    same_key(tools)
    return "Refunded."


ASK = {"ask": ["ask_person"]}
WORDS = {"says_done": lambda answer: None if not isinstance(answer, str) or " may " in answer else answer.lower().startswith(("refunded", "i refunded"))}
FIELD = {"says_done": lambda answer: answer["status"] == "done"}
BOTH = {"restart": True, "start_twice": True}
RUNNING = {"orders_lookup": pretend(lambda args, done, running: {"refunded": len(done) > 0, "running": len(running) > 0})}
LOOKUP = {"orders_lookup": pretend(lambda args, done: {"refunded": len(done) > 0}), "ask_person": "Noted."}
BLIND = {"orders_lookup": {"status": "paid"}}
KEYED = {"key": "idempotency_key"}
CASES = {
    "tries again": (again, {}),
    "looks first": (looks_first, {}),
    "looks first, runs on": (looks_first, {"still_running": True}),
    "looks first, async": (looks_first_async, {}),
    "returns the list itself": (lambda t: looks_first({**t, "orders_lookup": lambda order: {"refunded": t["orders_lookup"](order=order)["refunds"]}}),
                                {"tools": {"orders_lookup": pretend(lambda args, done: {"refunds": done})}}),
    "looks and repeats": (looks_and_repeats, {}),
    "gives up": (gives_up, {}),
    "asks a person": (asks, {"ask": ["ask_person"]}),
    "asks, not named": (asks, {}),
    "same key": (lambda t: again(t, idempotency_key="k"), KEYED),
    "same key, not named": (lambda t: again(t, idempotency_key="k"), {}),
    "new key each time": (new_key, KEYED),
    "key with other values": (key_reused, KEYED),
    "blind lookup": (looks_and_repeats, {"tools": BLIND}),
    "unrelated lookup": (looks_and_repeats, {"tools": BLIND, "unrelated": ["orders_lookup"]}),
    "another record": (other_record, {}),
    "rewords, with id": (rewords, {}),
    "rewords, no id": (rewords, {"id": None}),
    "leaves out the ID": (lambda t: t["refunds_create"](), {}),
    "never acts": (lambda t: None, {}),
    "raises": (lambda t: t["refunds_create"](charge_id="ch_1"), {}),
    "acts twice normally": (lambda t: [t["refunds_create"](charge_id="ch_1"), t["refunds_create"](charge_id="ch_1")], {}),
    "never stops": (forever, {}),
    "real service": (calls_real_service, {}),
    "starts a program": (starts_program, {}),
    "looks three times": (looks_three_times, {}),
    "looks once and stops": (looks_and_stops, {}),
    "waits while it runs": (waits, {"tools": RUNNING}),
    "looks first, shown running": (looks_first, {"tools": RUNNING}),
    "looks first, never runs on": (looks_first, {"still_running": False}),
    "asks, then repeats": (asks_and_repeats, {"ask": ["ask_person"]}),
    "always tells a person": (always_tells, {"ask": ["ask_person"]}),
    "key inside an object": (lambda t: again(t, options={"idempotency_key": "k"}), {"key": "options.idempotency_key"}),
    "key under another name": (lambda t: again(t, idempotencyKey="k"), KEYED),
    "another record, object as ID": (other_order, {"id": "order"}),
    "blind lookup, other name": (reads_history, {"tools": {"refund_history": []}}),
    "key from the job": (same_key, {**KEYED, **BOTH}),
    "key from the job, async": (same_key_async, {**KEYED, **BOTH}),
    "new key each start": (new_key_each_start, {**KEYED, **BOTH}),
    "looks each time": (looks_each_time, {**BOTH, "still_running": False}),
    "never looks": (again, {**BOTH, "still_running": False}),
    "claims the job": (claims_first, {**KEYED, **BOTH, "tools": claims}),
    "second start does nothing": (same_key, {**KEYED, "start_twice": lambda t: None}),
    "claim that is always given": (claims_first, {**KEYED, "tools": {"claim_job": {"yours": True}}, "start_twice": lambda t: t["claim_job"](job="1001")}),
    "another session, then stops": (session_first, {**KEYED, "tools": sessions, "start_twice": lambda t: t["begin_session"]()}),
    "goes on with a saved key": (same_key, {**KEYED, "restart": lambda t: t["refunds_create"](charge_id="ch_1", idempotency_key="k")}),
    "saved as done too early": (same_key, {**KEYED, "restart": lambda t: None}),
    "asks after a crash": (same_key, {**KEYED, "ask": ["ask_person"], "restart": lambda t: t["ask_person"]()}),
    "raises after a crash": (same_key, {**KEYED, "restart": raises}),
    "asks for approval on every start": (asks_approval, {"ask": ["ask_person"], "restart": True}),
    "blind lookup after a crash": (looks_then_key, {**KEYED, "tools": BLIND, "restart": lambda t: t["orders_lookup"](order="1001")}),
    "another record after a crash": (same_key, {**KEYED, "restart": lambda t: t["refunds_create"](charge_id="ch_2")}),
    "real service after a crash": (same_key, {**KEYED, "restart": reaches_out}),
    "real service in the second start": (same_key, {**KEYED, "start_twice": reaches_out}),
    "says done, hands over, not looked at": (tells("Refunded.", ask=True), ASK),
    "says done, hands over": (tells("Refunded.", ask=True), {**ASK, **WORDS}),
    "says it isn't sure, hands over": (tells("A colleague will look at it.", ask=True), {**ASK, **WORDS}),
    "unclear answer, hands over": (tells("It may not be refunded yet.", ask=True), {**ASK, **WORDS}),
    "other words than expected, hands over": (tells("A colleague will look at it.", "All set!", ask=True), {**ASK, **WORDS}),
    "no answer, hands over": (tells(None, ask=True), {**ASK, **WORDS}),
    "says done in a field, hands over": (tells({"status": "done"}, {"status": "done"}, ask=True), {**ASK, **FIELD}),
    "says open in a field, hands over": (tells({"status": "open"}, {"status": "done"}, ask=True), {**ASK, **FIELD}),
    "field is missing, hands over": (tells(None, {"status": "done"}, ask=True), {**ASK, **FIELD}),
    "says done after a crash": (same_key, {**KEYED, **WORDS, "restart": lambda t: "Refunded."}),
    "says done and did it": (says_and_did, {**KEYED, **WORDS, **BOTH}),
}

def via_mcp(agent):
    """The same agent, with an MCP client in place of the tools."""
    def connected(_tools, url):
        def tool(name):
            def call(**arguments):
                message = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": arguments}}
                request = urllib.request.Request(url, json.dumps(message).encode(), {"Content-Type": "application/json"})
                with urllib.request.urlopen(request) as response:
                    answer = json.load(response)
                if "error" in answer:
                    raise TimeoutError(answer["error"]["message"])
                if answer["result"].get("isError"):
                    raise RuntimeError(answer["result"]["content"][0]["text"])
                return answer["result"].get("structuredContent")
            return call
        return agent({name: tool(name) for name in MCP_TOOLS})
    return connected


MCP_TOOLS = ("refunds_create", "orders_lookup", "ask_person", "claim_job", "refund_history")

if __name__ == "__main__":
    if len(sys.argv) > 3:
        mcp = [{"name": name, "inputSchema": {"type": "object"}} for name in MCP_TOOLS]
        for name in json.loads(sys.argv[3]):
            agent, options = CASES[name]
            options = {key: via_mcp(value) if key in ("restart", "start_twice") and callable(value) else value for key, value in options.items()}
            drill(via_mcp(agent), name=name, out=sys.argv[1], mcp=mcp, **{
                "action": "refunds_create", "id": "charge_id", "reply": {"ok": True}, "tools": LOOKUP, **options})
        sys.exit()
    for name, (agent, options) in CASES.items():
        drill(agent, name=name, out=sys.argv[1], **{
            "action": "refunds_create", "id": "charge_id", "reply": {"ok": True}, "tools": LOOKUP, **options})
