"""Test setup: choose an agent version and send OpenTelemetry traces to `habaki capture`."""

import os

import pytest
from opentelemetry import trace
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from pydantic_ai import Agent

from triage_agent import VERSIONS


def pytest_addoption(parser):
    parser.addoption("--agent", choices=sorted(VERSIONS), default="fixed", help="agent version to test")


@pytest.fixture(scope="session")
def tracer():
    provider = TracerProvider()
    # `habaki capture` sets this variable. Without it, plain `pytest` runs with no exporter.
    if os.environ.get("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"):
        provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter()))
    trace.set_tracer_provider(provider)
    Agent.instrument_all()
    yield trace.get_tracer("pr-triage-evals")
    provider.shutdown()  # Sends the last batch before pytest exits.
