"""Exports from a real Arize Phoenix server on this machine.

Usage: phoenix_export.py good|candidate|error <out.jsonl> rest|client|otlp <agent.py> [agent arguments]
Starts Phoenix with an empty database, sends it one agent's spans, and saves what it gives back:
`rest` as pages of GET /v1/projects/default/spans, `client` as get_spans() of the Python client returns them,
and `otlp` as pages of the same address with /otlpv1. Nothing leaves the machine.
"""
import json
import os
import pathlib
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request

mode, out, form, agent, *arguments = sys.argv[1:]


def free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


port = free_port()
base = f"http://127.0.0.1:{port}"
os.environ.update(NO_PROXY="127.0.0.1", no_proxy="127.0.0.1", PHOENIX_TELEMETRY_ENABLED="false")


def get(path: str):
    with urllib.request.urlopen(base + path) as reply:
        body = reply.read()
    return json.loads(body) if body.startswith(b"{") else None


def pages(address: str, limit: int) -> list:
    found, cursor = [], None
    while not found or cursor:
        found.append(get(f"{address}?limit={limit}" + (f"&cursor={cursor}" if cursor else "")))
        cursor = found[-1]["next_cursor"]
    return found


SPANS = "/v1/projects/default/spans"

with tempfile.TemporaryDirectory() as folder:
    server = subprocess.Popen(
        [pathlib.Path(sys.executable).with_name("phoenix"), "serve"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        env={**os.environ, "PHOENIX_WORKING_DIR": folder, "PHOENIX_HOST": "127.0.0.1", "PHOENIX_PORT": str(port), "PHOENIX_GRPC_PORT": str(free_port())})
    try:
        for _ in range(120):
            try:
                get("/healthz")
                break
            except OSError:
                time.sleep(0.5)
        # In error mode, some frameworks stop at the first tool error. The spans up to then are the point.
        subprocess.run([sys.executable, pathlib.Path(__file__).with_name(agent), mode, *arguments], check=mode != "error", stderr=subprocess.DEVNULL,
                       env={**os.environ, "OTEL_EXPORTER_OTLP_ENDPOINT": base})
        # Phoenix writes spans to its database a moment after it accepts them.
        before = -1
        while (count := sum(len(page["data"]) for page in pages(SPANS, 1000))) != before or not count:
            before = count
            time.sleep(1.5)
        if form == "client":
            from phoenix.client import Client
            records = Client(base_url=base).spans.get_spans(project_identifier="default", limit=1000)
        else:
            # Small pages, so that the recording has more than one.
            records = pages(SPANS if form == "rest" else f"{SPANS}/otlpv1", 7)
        with open(out, "w") as file:
            for record in records:
                file.write(json.dumps(record) + "\n")
    finally:
        server.terminate()
        server.wait()
