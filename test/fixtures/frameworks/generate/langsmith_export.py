"""Run records from the real LangSmith client, written the way `client.list_runs()` returns them.

Usage: langsmith_export.py good|candidate <out.jsonl>
There is no LangSmith account here. A local stub stands in for the server: it stores the runs
the SDK uploads and serves them back to `list_runs`. Nothing leaves the machine.
"""
import email
import json
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

RUNS: dict = {}


class Stub(BaseHTTPRequestHandler):
    def log_message(self, *args): pass

    def reply(self, body):
        data = json.dumps(body).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path.endswith("/info"):
            return self.reply({"batch_ingest_config": {"use_multipart_endpoint": True, "size_limit": 100, "size_limit_bytes": 20_971_520, "scale_up_nthreads_limit": 1, "scale_up_qsize_trigger": 1000}})
        self.reply([])

    def do_POST(self):
        length = self.headers.get("Content-Length")
        body = self.rfile.read(int(length)) if length else self.read_chunked()
        if self.headers.get("Content-Encoding") == "zstd":
            import zstandard
            body = zstandard.ZstdDecompressor().decompressobj().decompress(body)
        if self.path.endswith("/runs/query"):
            return self.reply({"runs": sorted(RUNS.values(), key=lambda r: r["dotted_order"]), "cursors": {}})
        if self.path.endswith("/runs/multipart"):
            message = email.message_from_bytes(b"Content-Type: " + self.headers["Content-Type"].encode() + b"\r\n\r\n" + body)
            for part in message.get_payload():
                _, run_id, *field = part.get_param("name", header="content-disposition").split(".")
                value = json.loads(part.get_payload(decode=True))
                RUNS.setdefault(run_id, {}).update({field[0]: value} if field else {k: v for k, v in value.items() if v is not None})
        self.reply({})

    def read_chunked(self):
        out = b""
        while size := int(self.rfile.readline().strip(), 16):
            out += self.rfile.read(size)
            self.rfile.readline()
        self.rfile.readline()
        return out


server = ThreadingHTTPServer(("127.0.0.1", 0), Stub)
threading.Thread(target=server.serve_forever, daemon=True).start()
os.environ.update(LANGSMITH_TRACING="true", LANGSMITH_ENDPOINT=f"http://127.0.0.1:{server.server_port}", LANGSMITH_API_KEY="synthetic-not-a-key", LANGSMITH_PROJECT="synthetic")

out = sys.argv[2]
sys.argv = [sys.argv[0], sys.argv[1], "prebuilt", "none"]
import langgraph_agent  # noqa: F401  Runs the agent.

from langchain_core.tracers.langchain import wait_for_all_tracers
from langsmith import Client

wait_for_all_tracers()
client = Client()
client.flush()
with open(out, "w") as f:
    for run in client.list_runs(project_id="00000000-0000-0000-0000-000000000000"):
        f.write(run.model_dump_json() + "\n")
