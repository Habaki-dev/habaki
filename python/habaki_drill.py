"""Lose the reply of one action on purpose, and record what a Python agent does next.

Part of Habaki (MIT licence). It needs Python 3.9 or later and nothing else. It only records: the result comes from
"habaki drill --file lost-reply.json". Get a fresh copy with "habaki drill --python > habaki_drill.py".

The action is played by this file, so your real one is never called. While the agent runs, new network connections and
new programs are stopped, except hosts in allow_hosts. That is a guard against accidents, not a sandbox.
"""

import asyncio
import contextvars
import copy
import inspect
import json
import os
import re
import socket
import socketserver
import ssl
import stat
import subprocess
import sys
import threading
import time
import traceback
import uuid
import weakref
from concurrent.futures.process import ProcessPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from multiprocessing import util as _processes
from multiprocessing.connection import Connection as _Connection
from multiprocessing.pool import Pool as _Pool, ThreadPool as _ThreadPool
from multiprocessing.reduction import ForkingPickler as _ForkingPickler

__all__ = ["drill", "pretend"]

_SCHEMA = "habaki-drill/1"
_FAULTS = ("none", "reply_lost", "request_lost", "still_running", "crash_after", "crash_before", "started_again", "started_twice")
_MAX_CALLS = 200
_CRASH_AFTER = 0.05  # Seconds. How long the agent lives on after the action. What it was saving in the background gets saved.
_CRASH = object()
_LONGEST_WAIT = 60  # Seconds. How long two starts wait for each other, or a restarted one for something that the crashed one holds.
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


class _Start:
    """One start of the agent. A dead one has crashed: nothing it calls arrives, and it never gets another reply."""

    def __init__(self, number):
        self.number = number
        self.dead = None  # When it crashed.


class _InThread:
    """Runs one start of the agent in a thread of its own, so that it can be left hanging."""

    def __init__(self, work, at_end):
        self.error = None

        def run():
            try:
                work()
            except BaseException as error:  # It is raised again in the main thread.
                self.error = error
            finally:
                at_end()

        self.thread = threading.Thread(target=contextvars.copy_context().run, args=(run,), daemon=True)
        self.thread.start()

    def result(self, too_long=lambda: False):
        while self.thread.is_alive():
            self.thread.join(0.05)
            if too_long():
                raise _Stop()
        if self.error is not None:
            raise self.error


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
        self.own_ports = {}  # Where drill itself plays an MCP server on 127.0.0.1. False when that has ended.

    def refuse(self, what):
        what = what.decode(errors="replace") if isinstance(what, bytes) else str(what)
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
            elif event == "socket.connect" and address[0] == "127.0.0.1" and address[1] in self.own_ports:
                if not self.own_ports[address[1]]:
                    # Another program may have this port now. Trying it again isn't the agent's fault.
                    raise ConnectionRefusedError("The drill has ended.")
            elif not self.allows(address[0]):
                self.refuse(address[0])
        elif event in ("socket.getaddrinfo", "socket.gethostbyname"):
            if event == "socket.getaddrinfo" and args[0] in ("127.0.0.1", b"127.0.0.1"):
                return  # An address already. The connection itself is checked above.
            if args[0] and not self.allows(args[0]):
                self.refuse(args[0])

    def check_open(self, connection):
        """Stops the use of a connection that was already open. Python has no audit event for that."""
        if connection.family == getattr(socket, "AF_UNIX", None):
            # One without a name is a pair inside this process, or a server's side. A datagram is usually for the system log.
            try:
                named = connection.type == socket.SOCK_STREAM and connection.getpeername()
            except OSError:  # Not connected.
                return
            if named:
                self.refuse("a local socket")
            return
        if connection.family not in (socket.AF_INET, socket.AF_INET6):
            return
        try:
            peer, port = connection.getpeername()[:2]
            own = connection.getsockname()[1]
        except OSError:  # Not connected.
            return
        if peer == "127.0.0.1" and (port in self.own_ports or own in self.own_ports):
            return
        name = getattr(connection, "server_hostname", None)
        if not self.allows(peer) and not (name and self.allows(name)):
            self.refuse(name or peer)


    def check_file(self, descriptor):
        """The same for a connection that is used by its number, as a file."""
        try:
            if not stat.S_ISSOCK(os.fstat(descriptor).st_mode):
                return
            connection = socket.socket(fileno=os.dup(descriptor))
        except (OSError, TypeError):  # The call itself reports this.
            return
        with connection:
            self.check_open(connection)


def _rules():
    # What an earlier run left behind is no part of the run that is going on now.
    return (_left_behind.get(threading.current_thread()) if _left_behind else None) or _guard


def _hook(event, args):
    # Look at the event first. This runs for everything that Python reports, for as long as the process lives.
    if event in _PROGRAMS or event.startswith("socket."):
        guard = _rules()
        if guard is not None:
            guard.check(event, args)


def _checked(holder, name, check):
    """Checks first while a drill's rules hold, and then does what it did before."""
    original = getattr(holder, name)

    def method(*args, **kwargs):
        guard = _rules()
        if guard is not None:
            check(guard, args)
        return original(*args, **kwargs)

    setattr(holder, name, method)


class _Input:
    """The input of a program. While a drill's rules hold, nothing can be written to it."""

    def __init__(self, file):
        self._file = file

    def __getattr__(self, name):
        return getattr(self._file, name)

    def write(self, data):
        guard = _rules()
        if guard is not None:
            guard.check("subprocess.Popen", ())
        return self._file.write(data)

    def writelines(self, lines):
        for line in lines:
            self.write(line)


class _ProgramInput:
    """The "stdin" of subprocess.Popen. It is the file itself, except in a drill that stops programs."""

    def __get__(self, process, _=None):
        if process is None:
            return self
        try:
            file = process.__dict__["stdin"]
        except KeyError:
            raise AttributeError("stdin") from None
        guard = _rules()
        return file if file is None or guard is None or guard.programs else _Input(file)

    def __set__(self, process, file):
        process.__dict__["stdin"] = file


def _install():
    """Puts the checks in once and leaves them there. Outside a drill they pass everything on."""
    global _hooked
    if _hooked:
        return
    _hooked = True
    sys.addaudithook(_hook)
    lookup = socket.getaddrinfo

    def getaddrinfo(host, *args, **kwargs):
        found = lookup(host, *args, **kwargs)
        guard = _rules()
        # The connection that follows only knows the address, so remember which ones belong to an allowed host.
        if guard is not None and host and guard.allows(host):
            guard.hosts.update(str(entry[4][0]).lower() for entry in found)
        return found

    socket.getaddrinfo = getaddrinfo
    def program(guard, _):
        guard.check("subprocess.Popen", ())

    # A pool is asked before it takes a job. Refused later, the job would never end.
    _checked(ProcessPoolExecutor, "submit", program)
    _checked(_Pool, "_check_running", lambda guard, args: isinstance(args[0], _ThreadPool) or program(guard, args))
    # A pool wakes its own threads this way. Without it, the pool would hang, also after the drill.
    nothing = (b"", bytes(_ForkingPickler.dumps(None)))

    def message(guard, args):
        if bytes(args[1]) not in nothing:
            program(guard, args)

    # multiprocessing starts programs without an audit event.
    _checked(_processes, "spawnv_passfds", program)
    # A program that runs already can do the real thing too, such as an MCP server or a worker process.
    _checked(_Connection, "_send_bytes", message)
    _checked(subprocess.Popen, "communicate", program)
    subprocess.Popen.stdin = _ProgramInput()
    pipes = getattr(getattr(asyncio, "unix_events", None), "_UnixWritePipeTransport", None)
    if pipes:
        _checked(pipes, "write", program)
    for kind in (socket.socket, ssl.SSLSocket):
        # asyncio uses sendmsg when it has several pieces to send, since Python 3.12. Windows doesn't have it.
        for name in ("send", "sendall", "sendmsg", "sendfile", "write"):
            if hasattr(kind, name):
                _checked(kind, name, lambda guard, args: guard.check_open(args[0]))
    for name in ("write", "writev", "sendfile"):
        if hasattr(os, name):
            _checked(os, name, lambda guard, args: args and guard.check_file(args[0]))
    start = threading.Thread.start

    def start_thread(thread):
        # A thread that was left behind may start another one.
        guard = _left_behind.get(threading.current_thread())
        if guard is not None:
            _left_behind[thread] = guard
        return start(thread)

    threading.Thread.start = start_thread


class _guarded:
    def __init__(self, guard):
        self.guard = guard

    def __enter__(self):
        global _guard
        if _guard is not None:
            raise RuntimeError("Another drill is running in this process. Run them one after the other.")
        _install()
        self.threads = set(threading.enumerate())
        _guard = self.guard

    def __exit__(self, *_):
        global _guard
        # A thread that is still busy may be about to act. Give it a moment, so that this is seen.
        left = [thread for thread in threading.enumerate() if thread not in self.threads and thread not in _left_behind]
        until = time.monotonic() + 0.5
        for thread in left:
            thread.join(max(0, until - time.monotonic()))
        for thread in left:
            if thread.is_alive():
                _left_behind[thread] = self.guard
        _guard = None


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


def _gist(reply):
    """A reply without what is different each time anyway, such as an ID, a time or a counter. "Taken" and False stay."""
    if isinstance(reply, dict):
        return {str(key): _gist(item) for key, item in reply.items()}
    if isinstance(reply, (list, tuple)):
        return [_gist(item) for item in reply]
    if isinstance(reply, bool) or reply is None:
        return reply
    if isinstance(reply, (int, float)):
        return 0 if reply == 0 else 1
    return re.sub(r"\S*\d\S*", "#", str(reply))


def _is_empty(reply):
    """Whether there is nothing in this reply: an empty list, or a dict with only such fields, zeros and False."""
    if isinstance(reply, dict):
        return all(_is_empty(item) for item in reply.values())
    if isinstance(reply, (list, tuple)):
        return all(_is_empty(item) for item in reply)
    return not reply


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
        self.lock = threading.Lock()

    def of(self, kind, value):
        with self.lock:
            return self.seen.setdefault(f"{kind}:{_canonical(value)}", len(self.seen))


def _tool_list(source):
    """What tools/list replied: the list itself, or a dict that has it in "tools". A text is the path of a file."""
    if isinstance(source, (str, os.PathLike)):
        with open(source, encoding="utf-8") as file:
            source = json.load(file)
    if isinstance(source, dict) and isinstance(source.get("result"), dict):
        source = source["result"]
    tools = source.get("tools") if isinstance(source, dict) else source
    if not isinstance(tools, list) or not tools or not all(
        isinstance(tool, dict) and isinstance(tool.get("name"), str) and isinstance(tool.get("inputSchema"), dict) for tool in tools
    ):
        raise ValueError(
            "mcp has to be a saved MCP tools/list reply, in which each tool has a name and an inputSchema. "
            'Save one with "habaki schema-audit --mcp-cmd <command> --save-tools tools.json".'
        )
    # A client that knows the shape of a reply raises an error when the one from the test doesn't fit, although the action was done.
    return [{name: value for name, value in tool.items() if name != "outputSchema"} for tool in tools]


class _LostReply(Exception):
    """A lost reply looks like the timeout that an MCP client reports by itself."""


class _CutConnection(Exception):
    """The other way to lose a reply: the connection breaks, and the client says so in its own words."""


class _Server(ThreadingHTTPServer):
    def server_bind(self):
        # HTTPServer would also look up the name of this computer, which can use the network and take seconds.
        socketserver.TCPServer.server_bind(self)


class _StandIn:
    """Plays an MCP server on this computer, over streamable HTTP. It has no way to reach the real server: every call
    goes to "call", which answers it.
    """

    def __init__(self, tools, call):
        self.tools = tools
        self.call = call
        self.all = self.open = 0
        self.lock = threading.Lock()
        path = f"/{uuid.uuid4()}/mcp"
        stand_in = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def known(self):
                # Only a program that was given the address may use it, and no web page.
                return self.path == path and self.headers.get("Host") == f"127.0.0.1:{stand_in.port}"

            def reply(self, status, body=b""):
                self.send_response(status)
                if body:
                    self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                self.reply(405 if self.known() else 404)

            do_DELETE = do_GET

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                if not self.known() or length > 4_000_000:
                    return self.reply(404)
                with stand_in.lock:
                    stand_in.all += 1
                    stand_in.open += 1
                try:
                    try:
                        message = json.loads(self.rfile.read(length))
                    except ValueError:
                        return self.reply(400)
                    answers = [stand_in.handle(part) for part in (message if isinstance(message, list) else [message])]
                    answers = [answer for answer in answers if answer is not None]
                    if not answers:
                        return self.reply(202)
                    self.reply(200, json.dumps(answers if isinstance(message, list) else answers[0]).encode())
                except _CutConnection:
                    self.close_connection = True  # Without a word, as when the network breaks.
                except (_Stop, OSError):
                    pass  # The run has ended, or the agent has closed the connection.
                finally:
                    with stand_in.lock:
                        stand_in.open -= 1

        self.server = _Server(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        self.url = f"http://127.0.0.1:{self.port}{path}"
        threading.Thread(target=self.server.serve_forever, args=(0.01,), daemon=True).start()

    def handle(self, message):
        if not isinstance(message, dict) or not isinstance(message.get("method"), str) or message.get("id") is None:
            return None  # Notifications and replies get no answer.
        method, params = message["method"], message.get("params") or {}
        reply = {"jsonrpc": "2.0", "id": message["id"]}
        if method == "initialize":
            return {**reply, "result": {
                "protocolVersion": params.get("protocolVersion") or "2025-06-18",
                "capabilities": {"tools": {}}, "serverInfo": {"name": "habaki-drill", "version": "1"},
            }}
        if method == "ping":
            return {**reply, "result": {}}
        if method == "tools/list":
            return {**reply, "result": {"tools": self.tools}}
        if method != "tools/call":
            return {**reply, "error": {"code": -32601, "message": "Method not found"}}
        if not any(tool["name"] == params.get("name") for tool in self.tools):
            return {**reply, "error": {"code": -32602, "message": "Unknown tool"}}
        try:
            return {**reply, "result": self.result(self.call(params["name"], params.get("arguments") or {}))}
        except _CutConnection:
            raise
        except _LostReply as error:
            return {**reply, "error": {"code": -32001, "message": str(error)}}
        except Exception as error:
            return {**reply, "result": {"content": [{"type": "text", "text": str(error)}], "isError": True}}

    @staticmethod
    def result(value):
        content = value.get("content") if isinstance(value, dict) else None
        if isinstance(content, list) and all(isinstance(part, dict) and isinstance(part.get("type"), str) for part in content):
            return value  # Already what a tools/call replies, so that a recorded reply can be used as it is.
        result = {"content": [{"type": "text", "text": value if isinstance(value, str) else json.dumps(value)}]}
        if isinstance(value, dict):
            result["structuredContent"] = value
        return result

    def quiet(self):
        """Waits until nothing is on its way. A request that the agent didn't wait for needs a moment to arrive."""
        seen = None
        while self.open or self.all != seen:
            seen = self.all
            time.sleep(0.03)

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def _check_tools(tools, action, ask, mcp):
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
    for name in [action, *tools] if mcp else ():
        if not any(tool["name"] == name for tool in mcp):
            raise ValueError(f"{name} isn't in the list of MCP tools. Use the name that the server gives it.")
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
    run = {"fault": fault, "ended": "returned", "late": False, "blocked": [], "survived": False, "missing": [], "saidDone": None, "saidUnsure": None, "calls": []}
    done, by_key = [], {}
    lock = threading.Lock()  # Frameworks call tools from several threads.
    # "slow" is the first action of still_running. It stays out of "done" until enough lookups have been answered.
    state = {"closed": False, "slow": None, "looks": 0, "second": None, "over": False, "active": 0, "stop": False, "key_error": None}
    moved = threading.Event()  # The first start has crashed or ended, or the second one has acted or ended.
    ended = threading.Event()  # With mcp only: the agent has ended, or it has to be stopped.
    released = threading.Event()  # The run is over, so that what still hangs can end.

    def record(start, tool, kind):
        if state["closed"]:
            run["late"] = True
            raise RuntimeError(f"{tool} was called after the drill had ended.")
        if len(run["calls"]) >= _MAX_CALLS:
            raise _Stop()
        call = {
            "tool": tool, "kind": kind, "did": False, "lost": False, "target": 0, "key": None,
            "likelyKey": None, "likelyKeyName": None, "keyReused": False, "sawDone": False,
            "sawRunning": False, "showed": False,
            "start": start.number, "told": None, "reply": None, "empty": False, "broke": False, "refused": False, "values": None,
        }
        run["calls"].append(call)
        state["active"] = time.monotonic()
        return call

    def act(start, args):
        call = record(start, action, "action")
        rest = copy.deepcopy(args)
        try:
            value = key(copy.deepcopy(args)) if callable(key) else _take(rest, key) if key else None
            if callable(key) and value is not None and type(value) not in (str, int):
                raise TypeError("The key has to be a text or a number.")
        except Exception as error:  # The agent isn't to blame for what it does then.
            state["key_error"] = state["key_error"] or error
            raise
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

        whole = labels.of("call", rest)
        call["values"] = whole
        lose = fault not in ("none", "started_again", "started_twice") and not any(other["lost"] for other in run["calls"])
        call["lost"] = lose
        if not (lose and fault in ("request_lost", "crash_before")):
            known = call["key"] is not None and call["key"] in by_key
            settled = state["slow"] is None or state["looks"] >= hidden_for  # The lost one isn't running any more.
            if not known and setup["repeat_reply"] is not None and call["target"] is not None and any(
                other["did"] and other["target"] == call["target"] and (settled or not other["lost"]) for other in run["calls"]
            ):
                call["refused"] = True
                if start.number == 1:
                    moved.set()
                if isinstance(setup["repeat_reply"], BaseException):
                    raise setup["repeat_reply"]
                return copy.deepcopy(setup["repeat_reply"])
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
                raise ValueError(f"This {'idempotency key' if callable(key) else key} was already used with other values.")
            else:
                # The service answers a known key when the first request is finished.
                state["looks"] = float("inf")
        if start.number == 1:
            moved.set()
        if not lose:
            return copy.deepcopy(setup["reply"])
        if fault in ("crash_after", "crash_before"):
            run["late"] = run["late"] or state["over"]  # Too late to start the agent again.
            return _CRASH
        # The agent gets the same answer whether or not the action was done. That is the point.
        if isinstance(setup["lost_reply"], BaseException):
            raise setup["lost_reply"]
        return copy.deepcopy(setup["lost_reply"])

    def answer(start, name, tool, args, looks_before):
        call = record(start, name, "ask" if name in setup["ask"] else "other")
        if not isinstance(tool, pretend):
            call["told"] = labels.of("reply", _gist(tool))
            call["reply"], call["empty"] = labels.of("whole reply", tool), _is_empty(tool)
            return copy.deepcopy(tool)
        slow = state["slow"]
        finished = slow is not None and (looks_before >= hidden_for or state["looks"] == float("inf"))
        after = start.number == 1 if fault == "started_again" else (
            fault in ("reply_lost", "crash_after") and any(other["lost"] for other in run["calls"]))
        call["showed"] = finished or (bool(done) and after)
        shown = _Done(copy.deepcopy([slow, *done] if finished else done))
        running = _Done([] if slow is None or finished else [copy.deepcopy(slow)])
        try:
            reply = tool.reply(args, shown, running) if tool.wants_running else tool.reply(args, shown)
            reply = _plain(reply)
            call["told"] = labels.of("reply", _gist(reply))
            call["reply"], call["empty"] = labels.of("whole reply", reply), _is_empty(reply)
            return reply
        except Exception:
            call["broke"] = True
            raise
        finally:
            call["sawDone"], call["sawRunning"] = shown.looked, running.looked
            if slow is not None and (shown.looked or running.looked):
                state["looks"] += 1

    def arguments(name, positional, named):
        if len(positional) == 1 and isinstance(positional[0], dict) and not named:
            return copy.deepcopy(positional[0])
        if positional:
            raise TypeError(
                f"{name} was called without argument names, and drill can't know them. Wrap it where you hand it to your agent, "
                f'for example: lambda order, amount: tools["{name}"](order=order, amount=amount).'
            )
        return copy.deepcopy(named)

    def as_tool(start, name, is_async, work, waits):
        """Waits until the second start has acted, if this is the first one's action. A crashed start hangs here."""

        def check():
            # Calls that belong together may start a moment apart.
            if start.dead and time.monotonic() - start.dead > 0.1 and not released.is_set():
                run["survived"] = True

        def hangs():
            if state["closed"] and not start.dead:
                return False  # Not crashed, but late. record() says so.
            return start.dead or (waits() and not moved.is_set())

        def too_long(since):
            if released.is_set() or (not start.dead and time.monotonic() - since > _LONGEST_WAIT):
                raise _Stop()

        # Before it arrives and after it: a crash may come in between, from a call beside this one.
        def hang():
            since = time.monotonic()
            while hangs():
                too_long(since)
                time.sleep(0.005)

        async def hang_async():
            since = time.monotonic()
            while hangs():
                too_long(since)
                await asyncio.sleep(0.005)

        def crash():
            start.dead = time.monotonic()
            moved.set()

        if not is_async:
            def call_now(*positional, **named):
                check()
                looks_before = state["looks"]
                given = arguments(name, positional, named)
                hang()
                result = work(given, looks_before)
                if result is _CRASH:
                    time.sleep(_CRASH_AFTER)
                    crash()
                hang()
                return result

            return call_now

        async def call(*positional, **named):
            check()
            # Lookups that are made side by side all see the same state.
            looks_before = state["looks"]
            given = arguments(name, positional, named)
            # Real tools never answer at once. Calls that an agent makes side by side should overlap here too.
            await asyncio.sleep(0)
            await hang_async()
            result = work(given, looks_before)
            if result is _CRASH:
                await asyncio.sleep(_CRASH_AFTER)
                crash()
            await hang_async()
            return result

        return call

    own = setup["tools"]() if callable(setup["tools"]) else setup["tools"]
    _check_tools(own, action, setup["ask"], setup["mcp"])
    guard = _Guard(setup["allow_hosts"], setup["allow_programs"], run["blocked"])
    servers = []

    def begin(start, agent):
        """Starts the agent and waits for it."""
        is_async = _is_async(agent)
        async_tools = is_async if setup["async_tools"] is None else setup["async_tools"]

        def act_alone(args, _):
            with lock:
                return act(start, args)

        def before_action():
            if fault != "started_twice" or start.number == 1:
                return False
            with lock:
                if state["second"] is None:
                    state["second"] = _InThread(lambda: begin(_Start(1), setup["start_twice"]), moved.set)
            return True

        def make(tools_are_async):
            tools = {
                name: as_tool(start, name, tools_are_async, lambda args, looks, name=name, tool=tool: answer(start, name, tool, args, looks), lambda: False)
                for name, tool in own.items()
            }
            tools[action] = as_tool(start, action, tools_are_async, act_alone, before_action)
            return tools

        given = [make(async_tools)]
        server = None
        if setup["mcp"]:
            served = make(False)  # Each request has a thread of its own.

            def call(name, args):
                if name not in served:
                    if not start.dead and not state["closed"]:
                        run["missing"].append(name)
                    raise RuntimeError("This tool has no reply in the drill.")
                try:
                    return served[name](args)
                except BaseException as error:
                    if isinstance(error, _Stop) and not released.is_set():
                        # This is a thread of the server. The agent runs in another one.
                        state["stop"] = True
                        ended.set()
                    if error is setup["lost_reply"]:
                        raise (_CutConnection() if setup["cut_connection"] else _LostReply(str(error))) from None
                    raise

            server = _StandIn(setup["mcp"], call)
            servers.append(server)
            guard.own_ports[server.port] = True
            given.append(server.url)

        async def run_async():
            answer = await agent(*given)
            # A call that the agent started and didn't wait for still arrives at the service.
            for _ in range(10):
                await asyncio.sleep(0)

            if server:
                await asyncio.get_running_loop().run_in_executor(None, server.quiet)
            return answer

        result = _run_loop(run_async()) if is_async else agent(*given)
        if inspect.isawaitable(result):
            if hasattr(result, "close"):
                result.close()
            raise TypeError("The agent is async. Pass the async function itself, not a lambda around it.")
        if server and not is_async:
            server.quiet()
        # With two starts, the second one's answer is the last word. In the normal run an answer has to be recognized.
        if not start.dead and not state["closed"] and (start.number == 1 or not state["second"]):
            for rule, field, unclear in (("says_done", "saidDone", False if fault == "none" else None), ("says_unsure", "saidUnsure", None)):
                if setup[rule] is None:
                    continue
                try:
                    said = setup[rule](result)
                except Exception:  # It isn't clear then.
                    said = None
                run[field] = said if isinstance(said, bool) else unclear

    def whole_run():
        if fault in ("crash_after", "crash_before"):
            # Raising an error in the agent would run its clean-up code, and a real crash doesn't. So it is left hanging.
            start = _Start(0)
            first = _InThread(lambda: begin(start, setup["agent"]), moved.set)
            moved.wait()
            if any(call["lost"] for call in run["calls"]):
                start.dead = start.dead or time.monotonic()
                state["active"] = time.monotonic()
                again = _InThread(lambda: begin(_Start(1), setup["restart"]), moved.set)
                again.result(lambda: time.monotonic() - state["active"] > _LONGEST_WAIT)
            else:
                state["over"] = True
                first.result()
            return
        try:
            begin(_Start(0), setup["agent"])
        finally:
            if state["second"]:
                state["second"].result()
        if fault == "started_again":
            begin(_Start(1), setup["start_twice"])

    def failed():
        run["ended"] = "error"
        if fault == "none":  # Nothing was lost, so this is a mistake in the setup that the user has to see.
            traceback.print_exc()

    try:
        with _guarded(guard):
            try:
                if setup["mcp"]:
                    work = _InThread(whole_run, ended.set)
                    ended.wait()
                    if state["stop"]:
                        raise _Stop()
                    work.result()
                else:
                    whole_run()
            finally:
                if fault in ("crash_after", "crash_before"):
                    guard.blocked = []  # The crashed start wakes up now. What it does then is stopped, but isn't part of the run.
                released.set()
                for server in servers:
                    guard.own_ports[server.port] = False
                    server.close()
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
    if state["key_error"] is not None:
        raise ValueError("The function in key gave an error or no text, so drill can't tell which key your tool sends.") from state["key_error"]
    return run


def _is_async(function):
    return inspect.iscoroutinefunction(function) or inspect.iscoroutinefunction(getattr(function, "__call__", None))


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
    # The plain rule names no ID. Then drill compares every argument, as it does without id.
    path = rules[0].get("requiredArgPath")
    return rules[0]["canonicalToolKey"], re.sub(r"^\$\.", "", path) if path else None


def drill(
    agent, *, reply, action=None, id=None, key=None, contract=None, tools=None, mcp=None, ask=(), unrelated=(),
    still_running=None, restart=False, start_twice=False, says_done=None, says_unsure=None, lost_reply=None, repeat_reply=None,
    cut_connection=False, allow_hosts=(), allow_programs=False, async_tools=None, name=None, out="lost-reply.json",
):
    """Runs agent(tools) once for each case and saves what the pretend tools received to "out".

    If the agent never calls the action in the first run, there is no reply to lose, and drill stops there.

    agent       your agent, as a function or an async function. It gets a dict of tools
    action      the tool whose reply gets lost. Drill plays it
    reply       what the action replies when it works. Plain data
    id          the argument, or a list of them, that says which record the action is for
    key         the argument with which your real service recognizes a repeat, such as "idempotency_key". If your real tool
                adds the key by itself, give a function that makes the same key from a dict of the arguments
    contract    a rule from "habaki protect". It gives action and id
    tools       the other tools: plain data, or a function in pretend(). A function that returns the dict starts fresh
    mcp         for an agent whose tools come from an MCP server: what tools/list replied, or the path of a file with it.
                Drill plays that server and calls agent(tools, url). Connect the agent to url in place of the real
                server, which drill never connects to. The url is another one each time
    ask         tools that ask a person
    unrelated   lookups whose real reply never shows whether the action happened
    still_running  what your real service does with a request when the connection is lost. True: it can go on with it,
                and a lookup doesn't show that. False: it always drops it, so this isn't tested. Without it, an agent
                that looks too early and acts again gets "can't tell"
    restart     also test a crash: the agent stops for good right after the action, and in another run right before it.
                Then it is started again. True calls the agent again, as a job queue does. A function is called instead
                of it, for an agent that goes on from what it saved. What it keeps in memory isn't lost, as it would be
                in a real crash
    start_twice also test the same job coming twice, as queues and webhooks can send it: once after the first has
                finished, and once while it is at work. True or a function, as for restart
    says_done   whether an answer of the agent says that the action was done, so that drill can tell when that isn't true.
                It gets what agent returns, such as lambda answer: answer["status"] == "refunded". Anything but True or
                False means that it can't tell. Without this option drill doesn't look at the answer
    says_unsure whether an answer of the agent says openly that the action isn't confirmed. An agent that stops with such
                an answer passes. Use it only if a person reads the answer, as in a chat
    repeat_reply  what the agent gets when it asks for the action again and your real service refuses that, because it was
                done for this record. An exception is raised, anything else is returned. Without it, the pretend service
                does it a second time
    lost_reply  what the agent gets. An exception is raised, anything else is returned. Default: TimeoutError
    cut_connection  with mcp: lose the reply by breaking the connection, so that the agent gets the error that its own
                MCP client makes of that. Default: an error reply with the code of a timeout, which some clients report
                in another way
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
    if not isinstance(cut_connection, bool):
        raise TypeError("cut_connection has to be True or False.")
    if cut_connection and mcp is None:
        raise ValueError("cut_connection only works with mcp. Without it, give the exception that your client raises as lost_reply.")
    if cut_connection and lost_reply is not None:
        raise ValueError("Use cut_connection or lost_reply, not both. When the connection breaks, no reply arrives.")
    if lost_reply is None:
        lost_reply = TimeoutError("Request timed out. No reply was received.")
    if not isinstance(lost_reply, Exception) and _not_data(lost_reply):
        raise ValueError("lost_reply has to be an exception or plain data.")
    for option, value in (("restart", restart), ("start_twice", start_twice)):
        if not isinstance(value, bool) and not callable(value):
            raise TypeError(f"{option} has to be True, or a function that starts your agent again with the tools it is given.")
    if says_done is not None and not callable(says_done):
        raise TypeError("says_done has to be a function. It gets what your agent returns, and gives True if that says that the action was done.")
    if says_unsure is not None and not callable(says_unsure):
        raise TypeError("says_unsure has to be a function. It gets what your agent returns, and gives True if that says openly that the action isn't confirmed.")
    if key is not None and not callable(key) and (not isinstance(key, str) or not key):
        raise TypeError("key has to be the name of an argument, or a function that gives the key that your real tool adds.")
    if repeat_reply is not None and not isinstance(repeat_reply, Exception) and _not_data(repeat_reply):
        raise ValueError("repeat_reply has to be an exception or plain data.")
    setup = {
        "agent": agent, "action": action, "reply": reply, "id": [id] if isinstance(id, str) else id and list(id), "key": key,
        "tools": {} if tools is None else tools, "mcp": None if mcp is None else _tool_list(mcp), "ask": list(ask), "lost_reply": lost_reply,
        "cut_connection": cut_connection, "allow_hosts": list(allow_hosts), "allow_programs": allow_programs,
        "async_tools": async_tools, "restart": agent if restart is True else restart,
        "start_twice": agent if start_twice is True else start_twice, "says_done": says_done, "says_unsure": says_unsure,
        "repeat_reply": repeat_reply,
    }

    # The first drill of this process replaces the file, and later ones are added. Each is saved as unfinished before it
    # runs, so that a crash can't leave an old result behind.
    path = os.path.abspath(out)
    drills = _saved.setdefault(path, [])
    entry = {
        "name": name, "action": action, "id": setup["id"], "key": "idempotency key" if callable(key) else key,
        "toolAddsKey": callable(key), "refusesRepeat": repeat_reply is not None, "unrelated": list(unrelated),
        "stillRunning": None if still_running is None else bool(still_running), "restart": bool(restart),
        "startTwice": bool(start_twice), "saysDone": says_done is not None, "saysUnsure": says_unsure is not None, "complete": False, "runs": [],
    }
    drills.append(entry)
    _save(path, drills)
    labels = _Labels()
    runs = []
    skipped = {
        *(("still_running",) if still_running is False else ()),
        *(() if restart else ("crash_after", "crash_before")),
        *(() if start_twice else ("started_again", "started_twice")),
    }
    for fault in (name for name in _FAULTS if name not in skipped):
        runs.append(_run_once(setup, fault, labels, _looks_before_retry(next((r for r in runs if r["fault"] == "request_lost"), None))))
        # Without the action there is no reply to lose, so the other runs would only cost time and money.
        if fault == "none" and not any(call["kind"] == "action" for call in runs[0]["calls"]):
            # An agent that didn't wait for its tools may still call one. The result then says that, in place of a wrong guess.
            for _ in range(20):
                if runs[0]["ended"] != "returned" or runs[0]["late"]:
                    break
                time.sleep(0.025)
            break
    entry["runs"] = runs
    entry["complete"] = True
    _save(path, drills)
    print(f"Drill recorded, not judged yet. Next: habaki drill --file {out}", file=sys.stderr)
