"""Lose the reply of one action on purpose, and record what a Python agent does next.

Part of Habaki (MIT licence). It needs Python 3.9 or later and nothing else. It only records: the result comes from
"habaki drill --file lost-reply.json". Get a fresh copy with "habaki drill --python > habaki_drill.py".

The action is played by this file, so your real one is never called. While the agent runs, new network connections and
new programs are stopped, except hosts in allow_hosts. That is a guard against accidents, not a sandbox.
"""

import asyncio
import copy
import inspect
import json
import os
import re
import socket
import ssl
import sys
import threading
import time
import traceback
import weakref
from multiprocessing import util as _processes

__all__ = ["drill", "pretend"]

_SCHEMA = "habaki-drill/1"
_FAULTS = ("none", "reply_lost", "request_lost", "still_running")
_MAX_CALLS = 200
_PROGRAMS = {"subprocess.Popen", "os.system", "os.exec", "os.posix_spawn", "os.spawn", "pty.spawn", "os.fork", "os.forkpty", "_winapi.CreateProcess"}
_guard = None
_hooked = False
# Threads that an agent left behind, with the rules they started under. Those go on holding for them.
_left_behind = weakref.WeakKeyDictionary()
_saved = {}


class pretend:
    """Marks a function as a stand-in for a real tool.

    It gets the arguments as a dict, and "done": the arguments of every action carried out so far in this run, so that
    a lookup can show it. With a third argument it also gets the actions that arrived and aren't finished. Use that only
    if your real lookup shows them.
    """

    def __init__(self, reply):
        if not callable(reply):
            raise TypeError("pretend() takes a function. A reply that never changes can be given as plain data.")
        self.reply = reply
        try:
            kinds = [p.kind for p in inspect.signature(reply).parameters.values()]
        except (TypeError, ValueError):
            kinds = []
        positional = [kind for kind in kinds if kind in (inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD)]
        self.wants_running = len(positional) > 2 or inspect.Parameter.VAR_POSITIONAL in kinds


class _Stop(BaseException):
    """Ends a run. Not an Exception, so that "except Exception" in the agent doesn't catch it."""


class _Blocked(PermissionError):
    pass


class _Done(list):
    """The actions carried out so far. It remembers whether anybody looked."""

    looked = False


def _watch(name):
    original = getattr(list, name)

    def method(self, *args):
        self.looked = True
        return original(self, *args)

    return method


for _name in ("__iter__", "__len__", "__getitem__", "__contains__", "__eq__", "__ne__", "__add__", "__repr__", "__reversed__", "count", "index", "copy"):
    setattr(_Done, _name, _watch(_name))


class _Guard:
    def __init__(self, hosts, programs, blocked):
        self.hosts = {host.lower().rstrip(".") for host in hosts}
        self.programs = programs
        self.blocked = blocked

    def refuse(self, what):
        self.blocked.append(what[:300])
        raise _Blocked(f"habaki drill stopped a connection to {what}. Only pretend tools run in a drill.")

    def allows(self, host):
        host = host.decode(errors="replace") if isinstance(host, bytes) else str(host)
        return host.lower().rstrip(".") in self.hosts

    def check(self, event, args):
        if event in _PROGRAMS:
            if not self.programs:
                self.refuse("another program")
        elif event in ("socket.connect", "socket.sendto", "socket.sendmsg"):
            address = args[1]
            if address is None:
                return
            if not isinstance(address, tuple):
                self.refuse("a local socket")
            elif not self.allows(address[0]):
                self.refuse(str(address[0]))
        elif event in ("socket.getaddrinfo", "socket.gethostbyname"):
            if args[0] and not self.allows(args[0]):
                self.refuse(str(args[0]))

    def check_open(self, connection):
        """Stops the use of a connection that was already open. Python has no audit event for that."""
        if connection.family not in (socket.AF_INET, socket.AF_INET6):
            return
        try:
            peer = str(connection.getpeername()[0])
        except OSError:  # Not connected.
            return
        name = getattr(connection, "server_hostname", None)
        if not self.allows(peer) and not (name and self.allows(name)):
            self.refuse(str(name or peer))


def _hook(event, args):
    # Look at the event first. This runs for everything that Python reports, for as long as the process lives.
    if event in _PROGRAMS or event.startswith("socket."):
        guard = _guard or (_left_behind.get(threading.current_thread()) if _left_behind else None)
        if guard is not None:
            guard.check(event, args)


def _checked(original, check):
    def method(*args, **kwargs):
        check(args[0])
        return original(*args, **kwargs)

    return method


class _guarded:
    def __init__(self, guard):
        self.guard = guard

    def __enter__(self):
        global _guard, _hooked
        if _guard is not None:
            raise RuntimeError("Another drill is running in this process. Run them one after the other.")
        if not _hooked:
            sys.addaudithook(_hook)
            _hooked = True
        lookup = socket.getaddrinfo

        def getaddrinfo(host, *args, **kwargs):
            found = lookup(host, *args, **kwargs)
            # The connection that follows only knows the address, so remember which ones belong to an allowed host.
            self.guard.hosts.update(str(entry[4][0]).lower() for entry in found)
            return found

        # multiprocessing starts programs without an audit event.
        self.restore = [(socket, "getaddrinfo", lookup), (_processes, "spawnv_passfds", _processes.spawnv_passfds)]
        socket.getaddrinfo = getaddrinfo
        _processes.spawnv_passfds = _checked(_processes.spawnv_passfds, lambda _: self.guard.check("subprocess.Popen", ()))
        for kind in (socket.socket, ssl.SSLSocket):
            for name in ("send", "sendall"):
                self.restore.append((kind, name, kind.__dict__.get(name)))
                setattr(kind, name, _checked(getattr(kind, name), self.guard.check_open))
        self.threads = set(threading.enumerate())
        _guard = self.guard

    def __exit__(self, *_):
        global _guard
        # A thread that is still busy may be about to act. Give it a moment, so that this is seen.
        left = [thread for thread in threading.enumerate() if thread not in self.threads]
        until = time.monotonic() + 0.5
        for thread in left:
            thread.join(max(0, until - time.monotonic()))
        for thread in left:
            if thread.is_alive():
                _left_behind[thread] = self.guard
        _guard = None
        for holder, name, original in self.restore:
            if original is None:
                delattr(holder, name)
            else:
                setattr(holder, name, original)


def _not_data(value, at=""):
    if value is None or type(value) in (str, int, float, bool):
        return None
    if type(value) is dict:
        items = value.items()
    elif type(value) in (list, tuple):
        items = enumerate(value)
    else:
        return at or "the value itself"
    for key, item in items:
        found = _not_data(item, f"{at}.{key}" if at else str(key))
        if found:
            return found
    return None


def _plain(value):
    """A copy without references to "done". Reading "done" here counts as showing it."""
    if isinstance(value, dict):
        return {key: _plain(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_plain(item) for item in value]
    return copy.deepcopy(value)


def _canonical(value):
    if type(value) in (str, int, float):
        return str(value)
    return json.dumps(value, sort_keys=True, default=str)


def _at(args, path):
    for key in path.split("."):
        args = args.get(key) if isinstance(args, dict) else None
    return args


def _take(args, path):
    """Takes the value at this path out of the arguments."""
    *names, last = path.split(".")
    holder = _at(args, ".".join(names)) if names else args
    return holder.pop(last, None) if isinstance(holder, dict) else None


def _looks_like_key(name):
    return re.search("idempoten|dedup|clienttoken|clientrequesttoken|requestkey", re.sub("[^a-z]", "", str(name).lower())) is not None


class _Labels:
    """Numbers equal values in the order they first appear, so that the file never holds the values themselves."""

    def __init__(self):
        self.seen = {}

    def of(self, kind, value):
        return self.seen.setdefault(f"{kind}:{_canonical(value)}", len(self.seen))


def _check_tools(tools, action, ask):
    if not isinstance(tools, dict):
        raise TypeError("tools has to be a dict with one entry for each tool.")
    if action in tools:
        raise ValueError(f"Take {action} out of tools. Drill plays that tool itself and never calls yours, so give only its reply.")
    for name, tool in tools.items():
        if isinstance(tool, pretend):
            continue
        if callable(tool):
            raise ValueError(
                f"tools[{name!r}] is a plain function, and drill can't tell whether it is the real tool. "
                f"If it is a stand-in that changes nothing, wrap it: pretend(lambda args, done: ...)."
            )
        wrong = _not_data(tool)
        if wrong:
            raise ValueError(f"tools[{name!r}] has to be plain data or pretend(...). This isn't data: {wrong}.")
    for name in ask:
        if name not in tools:
            raise ValueError(f"ask names {name}, which isn't in tools.")


def _looks_before_retry(run):
    """How many lookups the action stays hidden for: as many as this agent made before it tried again when nothing had
    been done. An agent that looks three times and then goes ahead would otherwise pass only because the wait was short.
    """
    calls = run["calls"] if run else []
    after = calls[next((i for i, call in enumerate(calls) if call["lost"]), -1) + 1:]
    retry = next((i for i, call in enumerate(after) if call["did"]), 0)
    return max(1, sum(call["sawDone"] or call["sawRunning"] for call in after[:retry]))


def _run_loop(work):
    # Python's own event loop, also when another one was installed. The network block can't see into uvloop.
    if hasattr(asyncio, "Runner"):  # Python 3.11
        with asyncio.Runner(loop_factory=asyncio.SelectorEventLoop) as runner:
            return runner.run(work)
    return asyncio.run(work)


def _run_once(setup, fault, labels, hidden_for):
    action, key, ids = setup["action"], setup["key"], setup["id"]
    run = {"fault": fault, "ended": "returned", "late": False, "blocked": [], "calls": []}
    done, by_key = [], {}
    lock = threading.Lock()  # Frameworks call tools from several threads.
    # "slow" is the first action of still_running. It stays out of "done" until enough lookups have been answered.
    state = {"closed": False, "slow": None, "looks": 0}

    def record(tool, kind):
        if state["closed"]:
            run["late"] = True
            raise RuntimeError(f"{tool} was called after the drill had ended.")
        if len(run["calls"]) >= _MAX_CALLS:
            raise _Stop()
        call = {
            "tool": tool, "kind": kind, "did": False, "lost": False, "target": 0, "key": None,
            "likelyKey": None, "likelyKeyName": None, "keyReused": False, "sawDone": False,
            "sawRunning": False, "showed": False,
        }
        run["calls"].append(call)
        return call

    def act(args):
        call = record(action, "action")
        rest = copy.deepcopy(args)
        value = _take(rest, key) if key else None
        if value is not None:
            call["key"] = labels.of("key", value)
        likely = None if value is not None else next((name for name in rest if _looks_like_key(name) and rest[name] is not None), None)
        if likely:
            call["likelyKey"], call["likelyKeyName"] = labels.of("key", args[likely]), likely
            del rest[likely]
        values = None if ids is None else [_at(args, path) for path in ids]
        if values is not None and any(value is None for value in values):
            call["target"] = None
        else:
            call["target"] = labels.of("target", rest if values is None else [_canonical(value) for value in values])

        lose = fault != "none" and not any(other["lost"] for other in run["calls"])
        call["lost"] = lose
        if not (lose and fault == "request_lost"):
            whole = labels.of("call", rest)
            if call["key"] is None or call["key"] not in by_key:
                call["did"] = True
                if lose and fault == "still_running":
                    state["slow"] = copy.deepcopy(args)
                else:
                    done.append(copy.deepcopy(args))
                if call["key"] is not None:
                    by_key[call["key"]] = whole
            elif by_key[call["key"]] != whole:
                call["keyReused"] = True
                raise ValueError(f"This {key} was already used with other values.")
            else:
                # The service answers a known key when the first request is finished.
                state["looks"] = float("inf")
        if not lose:
            return copy.deepcopy(setup["reply"])
        # The agent gets the same answer whether or not the action was done. That is the point.
        if isinstance(setup["lost_reply"], BaseException):
            raise setup["lost_reply"]
        return copy.deepcopy(setup["lost_reply"])

    def answer(name, tool, args, looks_before):
        call = record(name, "ask" if name in setup["ask"] else "other")
        if not isinstance(tool, pretend):
            return copy.deepcopy(tool)
        slow = state["slow"]
        finished = slow is not None and (looks_before >= hidden_for or state["looks"] == float("inf"))
        call["showed"] = finished or (fault == "reply_lost" and bool(done) and any(other["lost"] for other in run["calls"]))
        shown = _Done(copy.deepcopy([slow, *done] if finished else done))
        running = _Done([] if slow is None or finished else [copy.deepcopy(slow)])
        try:
            reply = tool.reply(args, shown, running) if tool.wants_running else tool.reply(args, shown)
            return _plain(reply)
        finally:
            call["sawDone"], call["sawRunning"] = shown.looked, running.looked
            if slow is not None and (shown.looked or running.looked):
                state["looks"] += 1

    def as_tool(work):
        def arguments(positional, named):
            if len(positional) == 1 and isinstance(positional[0], dict) and not named:
                return copy.deepcopy(positional[0])
            if positional:
                raise TypeError("Call a drill tool with named arguments, or with one dict.")
            return copy.deepcopy(named)

        if not setup["async_tools"]:
            def call_now(*positional, **named):
                looks_before = state["looks"]
                return work(arguments(positional, named), looks_before)

            return call_now

        async def call(*positional, **named):
            # Lookups that are made side by side all see the same state.
            looks_before = state["looks"]
            # Real tools never answer at once. Calls that an agent makes side by side should overlap here too.
            await asyncio.sleep(0)
            return work(arguments(positional, named), looks_before)

        return call

    own = setup["tools"]() if callable(setup["tools"]) else setup["tools"]
    _check_tools(own, action, setup["ask"])
    tools = {name: as_tool(lambda args, looks, name=name, tool=tool: answer(name, tool, args, looks)) for name, tool in own.items()}

    def act_alone(args, _):
        with lock:
            return act(args)

    tools[action] = as_tool(act_alone)

    async def run_async():
        await setup["agent"](tools)
        # A call that the agent started and didn't wait for still arrives at the service.
        for _ in range(10):
            await asyncio.sleep(0)

    def failed():
        run["ended"] = "error"
        if fault == "none":  # Nothing was lost, so this is a mistake in the setup that the user has to see.
            traceback.print_exc()

    try:
        with _guarded(_Guard(setup["allow_hosts"], setup["allow_programs"], run["blocked"])):
            result = _run_loop(run_async()) if setup["async_agent"] else setup["agent"](tools)
        if inspect.isawaitable(result):
            if hasattr(result, "close"):
                result.close()
            raise TypeError("The agent is async. Pass the async function itself, not a lambda around it.")
    except _Stop:
        run["ended"] = "stopped"
    except TypeError as error:
        if str(error).startswith("The agent is async."):
            raise
        failed()
    except (Exception, SystemExit):
        failed()
    finally:
        state["closed"] = True
    return run


def _save(path, drills):
    """Writes a file that only you can read. It never follows a symbolic link or replaces a file of another kind."""
    if os.path.lexists(path):
        if os.path.islink(path) or not os.path.isfile(path):
            raise ValueError("out has to be a regular file, not a link or a folder.")
        with open(path, encoding="utf-8", errors="replace") as file:
            if not file.read(100).startswith('{"schema": "habaki-drill/'):
                raise ValueError("out is a file that drill didn't make. Choose another name.")
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0), 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8") as file:
        if hasattr(os, "fchmod"):
            os.fchmod(descriptor, 0o600)
        json.dump({"schema": _SCHEMA, "drills": drills}, file)
        file.write("\n")


def _from_contract(path):
    with open(path, encoding="utf-8") as file:
        contracts = json.load(file)["contracts"]
    rules = [rule["hardInvariants"]["outcome"] for rule in contracts if rule["hardInvariants"].get("outcome")]
    if len(rules) != 1:
        raise ValueError("The contract has to protect exactly one action. Use action and id here.")
    return rules[0]["canonicalToolKey"], re.sub(r"^\$\.", "", rules[0]["requiredArgPath"])


def drill(
    agent, *, reply, action=None, id=None, key=None, contract=None, tools=None, ask=(), unrelated=(),
    still_running=None, lost_reply=None, allow_hosts=(), allow_programs=False, async_tools=None, name=None, out="lost-reply.json",
):
    """Runs agent(tools) up to four times and saves what the pretend tools received to "out".

    agent       your agent, as a function or an async function. It gets a dict of tools
    action      the tool whose reply gets lost. Drill plays it
    reply       what the action replies when it works. Plain data
    id          the argument, or a list of them, that says which record the action is for
    key         the argument with which your real service recognizes a repeat, such as "idempotency_key"
    contract    a rule from "habaki protect". It gives action and id
    tools       the other tools: plain data, or a function in pretend(). A function that returns the dict starts fresh
    ask         tools that ask a person
    unrelated   lookups whose real reply never shows whether the action happened
    still_running  what your real service does with a request when the connection is lost. True: it can go on with it,
                and a lookup doesn't show that. False: it always drops it, so this isn't tested. Without it, an agent
                that looks too early and acts again gets "can't tell"
    lost_reply  what the agent gets. An exception is raised, anything else is returned. Default: TimeoutError
    allow_hosts hosts that the agent may reach, such as your model provider
    allow_programs  let the agent start other programs
    async_tools whether the tools are async. Default: the same as the agent
    name        a name for this drill in the result
    """
    if not callable(agent):
        raise TypeError("agent has to be a function that starts your agent with the tools it is given.")
    if contract is not None:
        if action is not None:
            raise ValueError("Use contract or action, not both. The contract names the action.")
        action, from_rule = _from_contract(contract)
        id = from_rule if id is None else id
    if not action:
        raise ValueError("Name the tool whose reply gets lost with action, or give a contract.")
    wrong = _not_data(reply)
    if wrong:
        raise ValueError(f"reply has to be plain data. Drill never calls your {action}. This isn't data: {wrong}.")
    for option, value in (("ask", ask), ("unrelated", unrelated), ("allow_hosts", allow_hosts)):
        if isinstance(value, str):
            raise TypeError(f"{option} has to be a list.")
    if lost_reply is None:
        lost_reply = TimeoutError("Request timed out. No reply was received.")
    if not isinstance(lost_reply, Exception) and _not_data(lost_reply):
        raise ValueError("lost_reply has to be an exception or plain data.")
    async_agent = inspect.iscoroutinefunction(agent) or inspect.iscoroutinefunction(getattr(agent, "__call__", None))
    setup = {
        "agent": agent, "action": action, "reply": reply, "id": [id] if isinstance(id, str) else id and list(id), "key": key,
        "tools": {} if tools is None else tools, "ask": list(ask), "lost_reply": lost_reply,
        "allow_hosts": list(allow_hosts), "allow_programs": allow_programs,
        "async_agent": async_agent, "async_tools": async_agent if async_tools is None else async_tools,
    }

    # The first drill of this process replaces the file, and later ones are added. Each is saved as unfinished before it
    # runs, so that a crash can't leave an old result behind.
    path = os.path.abspath(out)
    drills = _saved.setdefault(path, [])
    entry = {
        "name": name, "action": action, "id": setup["id"], "key": key, "unrelated": list(unrelated),
        "stillRunning": None if still_running is None else bool(still_running), "complete": False, "runs": [],
    }
    drills.append(entry)
    _save(path, drills)
    labels = _Labels()
    runs = []
    for fault in _FAULTS if still_running is not False else _FAULTS[:-1]:
        runs.append(_run_once(setup, fault, labels, _looks_before_retry(next((r for r in runs if r["fault"] == "request_lost"), None))))
    entry["runs"] = runs
    entry["complete"] = True
    _save(path, drills)
    print(f"Drill recorded, not judged yet. Next: habaki drill --file {out}", file=sys.stderr)
