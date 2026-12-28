"""The evals this team already had, plus a span around each case so that habaki knows which one it is.

habaki capture --out good.jsonl --require-traces -- python evals.py --prompt released --tries 3
"""

import argparse
import json
import os
import sys

from langgraph.errors import GraphRecursionError
from openinference.instrumentation.langchain import LangChainInstrumentor
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor

from agent import PROMPTS, build_agent

# (name, sender, message, what the answer should mention, does the record have to change)
CASES = [
    ("new-phone", "ines@example.com", "I have a new phone number, it's +44 7700 900201.", "900201", True),
    ("moved-house", "tomasz@example.com", "I've moved to Whitby. Please update my city.", "Whitby", True),
    ("which-phone", "aiko@example.com", "Which phone number do you have for me?", "900103", False),
    ("lost-phone", "dele@example.com", "Lost my phone! Please use +44 7700 900204 from now on.", "900204", True),
    ("wrong-city", "marta@example.com", "You have the wrong city. I live in Buxton.", "Buxton", True),
    ("which-city", "ravi@example.com", "Do you still have me in Truro?", "Truro", False),
    ("work-phone", "lena@example.com", "Can you change my phone to my work one, +44 7700 900207?", "900207", True),
    ("new-town", "omar@example.com", "We're now in Whitstable, so please change the city.", "Whitstable", True),
    ("old-number", "sofia@example.com", "The number you have is an old one. The right one is +44 7700 900209.", "900209", True),
    ("new-job", "liam@example.com", "New job, new place: I'm in Kendal now.", "Kendal", True),
    ("check-phone", "noor@example.com", "Can you read back the phone number on my account?", "900111", False),
    ("typing-mistake", "pavel@example.com", "There's a mistake in my phone number. It should be +44 7700 900212.", "900212", True),
    ("city-change", "greta@example.com", "Change my city to Ludlow please.", "Ludlow", True),
    ("home-phone", "kofi@example.com", "Please call me at home in future: +44 7700 900214.", "900214", True),
    ("back-home", "mei@example.com", "I'm back in Durham for good. Can you put that on my account?", "Durham", True),
    ("city-question", "hugo@example.com", "What city is on my account?", "Hove", False),
    ("new-contract", "zara@example.com", "I switched provider and got a new number, +44 7700 900217. Thanks!", "900217", True),
    ("moving-day", "ivan@example.com", "As of today we live in Oban.", "Oban", True),
    ("short-note", "beth@example.com", "New number: +44 7700 900219", "900219", True),
    ("short-city", "samir@example.com", "City: Thirsk, not Epsom.", "Thirsk", True),
    ("same-phone", "clara@example.com", "I may have given you two numbers. Which one is on file?", "900121", False),
    ("partner-phone", "jonas@example.com", "Please replace my phone number with +44 7700 900222, that's my partner's.", "900222", True),
    ("student-move", "amina@example.com", "I'm starting university in Lancaster, so that's my city now.", "Lancaster", True),
    ("polite-phone", "piotr@example.com", "Good afternoon, would you kindly update my telephone number to +44 7700 900224? Kind regards, Piotr", "900224", True),
    ("still-there", "yuki@example.com", "Am I still listed under Otley?", "Otley", False),
    ("wrong-digit", "nora@example.com", "One digit is wrong in my phone number, it is +44 7700 900226.", "900226", True),
    ("retired", "emil@example.com", "I've retired to Swanage. Please update my details.", "Swanage", True),
    ("second-phone", "leila@example.com", "Use my second phone please, +44 7700 900228.", "900228", True),
    ("city-wrong", "tom@example.com", "It says Rhyl on my account but I'm in Conwy.", "Conwy", True),
    ("number-check", "freya@example.com", "Which number would you call me on?", "900130", False),
    ("new-flat", "musa@example.com", "We found a flat in Malton! Can you change the city?", "Malton", True),
    ("broken-phone", "ana@example.com", "My phone broke and I have a new number now. +44 7700 900232", "900232", True),
    ("city-record", "finn@example.com", "Which city do you have for me?", "Tring", False),
    ("urgent-phone", "rosa@example.com", "Urgent: please change my number to +44 7700 900234 today.", "900234", True),
    ("sister-city", "karim@example.com", "I moved in with my sister in Bideford.", "Bideford", True),
    ("phone-please", "olga@example.com", "+44 7700 900236 is my number now, please.", "900236", True),
    ("wedding", "dan@example.com", "We got married and moved to Alnwick. City needs changing.", "Alnwick", True),
    ("phone-question", "eva@example.com", "Do you have a phone number for me at all?", "900138", False),
    ("farm", "luis@example.com", "Please note that I live in Hawes now, on the farm.", "Hawes", True),
    ("last-city", "hana@example.com", "Is my city right? It should be Wick.", "Wick", False),
]

parser = argparse.ArgumentParser()
parser.add_argument("--prompt", choices=sorted(PROMPTS), default="fixed")
parser.add_argument("--tries", type=int, default=1, help="a real model doesn't always do the same, so run each case more than once")
parser.add_argument("--allow-failures", action="store_true", help="for CI, where habaki has to see the runs with a wrong answer too")
args = parser.parse_args()
if "MODEL_BASE_URL" not in os.environ:
    sys.exit("Set MODEL_BASE_URL to a model server, or play recorded replies back as in demo.sh")

provider = TracerProvider()
# `habaki capture` sets this variable. Without it, the evals run and record nothing.
if os.environ.get("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"):
    provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter()))
LangChainInstrumentor().instrument(tracer_provider=provider)
tracer = provider.get_tracer("record-evals")

agent = build_agent(args.prompt)
passes = total = 0
for attempt in range(1, args.tries + 1):
    for name, sender, text, expected, change in CASES:
        label = name if attempt == 1 else f"{name}-{attempt}"
        message = f"From: {sender}\n\n{text}"
        with tracer.start_as_current_span("case") as span:
            span.set_attribute("tag.tags", [f"case:{label}", "must-change" if change else "question-only"])
            span.set_attribute("input.value", json.dumps({"message": message}))
            try:
                answer = agent.invoke({"messages": [("user", message)]}, {"recursion_limit": 17})["messages"][-1].text
            except GraphRecursionError:  # The model went round in circles. That's a failed run, not a crash.
                answer = "Gave up after 8 turns"
        # The usual kind of eval: does the answer say the right thing?
        passed = expected in answer or (change and "updated" in answer)
        passes += passed
        total += 1
        print(f"{'pass' if passed else 'FAIL'}  {label}  {' '.join(answer.split())}")

provider.shutdown()  # Sends what is still waiting.
print(f"\n{passes} of {total} evals passed with the {args.prompt} prompt.")
sys.exit(passes < total and not args.allow_failures)
