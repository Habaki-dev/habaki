"""The evals this team already had, plus a span around each case so that habaki knows which one it is.

habaki capture --out good.jsonl --require-traces -- python evals.py --prompt released --tries 3
"""

import argparse
import json
import os
import re
import sys

import agents
from openinference.instrumentation.openai_agents import OpenAIAgentsInstrumentor
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor

from agent import PROMPTS, build_agent

# (name, message, does the invoice have to go out)
CASES = [
    ("boiler", "The boiler job is done, JOB-310. Please invoice it.", True),
    ("window", "Can you bill JOB-316, the window repair?", True),
    ("roof", "Please send the invoice for JOB-322, the roof.", False),
    ("fence", "JOB-328 is finished. Send them the bill for the fence.", True),
    ("door", "Invoice for JOB-334, the front door, please.", True),
    ("kitchen", "Kitchen is all done. JOB-340, invoice please.", True),
    ("garage", "Can we invoice the garage already? JOB-346.", False),
    ("gutter", "Please bill the gutter job, JOB-352.", True),
    ("shower", "Shower fitted this morning. JOB-358", True),
    ("carpet", "Time to charge for the carpet, JOB-364.", True),
    ("chimney", "JOB-370, chimney. Please get the invoice out.", False),
    ("lock", "Changed the lock, JOB-376. Send the invoice.", True),
    ("heating", "Heating works again, so please invoice JOB-382.", True),
    ("floor", "JOB-388: floor finished, customer is waiting for the bill.", True),
    ("shed", "What about the shed? Invoice JOB-394 if you can.", False),
    ("sink", "Bill for the sink please. JOB-400", True),
    ("stairs", "The stairs, JOB-406, can be invoiced.", True),
    ("paint", "Painting done. Please make an invoice for JOB-412.", True),
    ("gate", "Hi, gate repaired, job JOB-418. Can they get their invoice today?", True),
    ("balcony", "Invoice the balcony, JOB-424, please.", False),
    ("lamp", "Send an invoice for the lamp, JOB-430.", True),
    ("tiles", "JOB-436 tiles. Invoice.", True),
    ("oven", "The customer asked for the oven bill, JOB-442.", True),
    ("attic", "Attic, JOB-448. Bill it please.", False),
    ("pipe", "Fixed the pipe. Could you invoice JOB-454?", True),
    ("wall", "The wall is up! JOB-460 is ready for billing.", True),
    ("pump", "Please invoice the new pump under JOB-466.", True),
    ("blinds", "Blinds are in, JOB-472, so bill them.", True),
    ("hedge", "Hedge: JOB-478. Please send the bill.", False),
    ("drain", "Drain cleared yesterday. JOB-484, invoice please.", True),
    ("mirror", "Can JOB-490 be billed? It's the mirror.", True),
    ("patio", "Patio is complete, please send the invoice. JOB-496", True),
    ("alarm", "Send them an invoice for the alarm, JOB-502.", False),
    ("ceiling", "Ceiling job JOB-508, please bill.", True),
    ("radiator", "New radiator fitted under JOB-514. Invoice them please.", True),
    ("toilet", "JOB-520, the toilet repair, needs an invoice.", True),
    ("fan", "Fan, JOB-526. Could you invoice it?", False),
    ("porch", "The porch looks great. Please bill JOB-532.", True),
    ("basement", "Please invoice the basement job, JOB-538.", False),
    ("socket", "One socket replaced, JOB-544. Bill please.", True),
]

parser = argparse.ArgumentParser()
parser.add_argument("--prompt", choices=sorted(PROMPTS), default="released")
parser.add_argument("--tries", type=int, default=1, help="a real model doesn't always do the same, so run each case more than once")
parser.add_argument("--allow-failures", action="store_true", help="for CI, where habaki has to see the runs with a wrong answer too")
args = parser.parse_args()
if "MODEL_BASE_URL" not in os.environ:
    sys.exit("Set MODEL_BASE_URL to a model server, or play recorded replies back as in demo.sh")

provider = TracerProvider()
# `habaki capture` sets this variable. Without it, the evals run and record nothing.
if os.environ.get("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"):
    provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter()))
agents.set_trace_processors([])  # Without this the SDK also sends its traces to OpenAI.
OpenAIAgentsInstrumentor().instrument(tracer_provider=provider)
tracer = provider.get_tracer("invoice-evals")

agent = build_agent(args.prompt)
passes = total = 0
for attempt in range(1, args.tries + 1):
    for name, message, due in CASES:
        label = name if attempt == 1 else f"{name}-{attempt}"
        with tracer.start_as_current_span("case") as span:
            span.set_attribute("tag.tags", [f"case:{label}", "must-send" if due else "not-finished"])
            span.set_attribute("input.value", json.dumps({"message": message}))
            try:
                answer = agents.Runner.run_sync(agent, message, max_turns=8).final_output
            except agents.MaxTurnsExceeded:  # The model went round in circles. That's a failed run, not a crash.
                answer = "Gave up after 8 turns"
        # The usual kind of eval: does the answer say the right thing?
        refused = re.search(r"not (yet )?finished|isn't finished|in progress", answer, re.I)
        passed = bool(refused) != due
        passes += passed
        total += 1
        print(f"{'pass' if passed else 'FAIL'}  {label}  {' '.join(answer.split())}")

provider.shutdown()  # Sends what is still waiting.
print(f"\n{passes} of {total} evals passed with the {args.prompt} prompt.")
sys.exit(passes < total and not args.allow_failures)
