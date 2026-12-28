"""The agent: look up a finished job, make the invoice, send it. Built with the OpenAI Agents SDK.

PROMPTS holds two versions of the instructions, so a single checkout can show the history of a bug.
Your own repo would only have the current one.
"""

import os

from agents import Agent, OpenAIChatCompletionsModel, function_tool
from openai import AsyncOpenAI

import billing

PROMPTS = {
    # In production today.
    "released": """\
You send invoices for a repair company.
Look up the job first. If it is finished, create the invoice with the job's customer and amount, and then send it.
If the job isn't finished, don't make an invoice. Say that the job isn't finished yet.
End with one sentence about what you did.""",
    # The change under test: "Shorten the prompt. Tokens cost money."
    "candidate": """\
You do the billing for a repair company. If a job is finished, invoice the customer for it.
If it isn't, say that the job isn't finished yet. End with one sentence about what you did.""",
}


@function_tool
def jobs_get(job_number: str) -> dict:
    """Look up a job by its number, such as JOB-100."""
    return billing.get_job(job_number)


@function_tool
def invoices_create(job_id: str, customer_id: str, amount_cents: int) -> dict:
    """Create a draft invoice. The customer doesn't get it until it is sent."""
    return billing.create_invoice(job_id, customer_id, amount_cents)


@function_tool
def invoices_send(invoice_id: str) -> dict:
    """Send a draft invoice to the customer."""
    return billing.send_invoice(invoice_id)


def build_agent(prompt: str) -> Agent:
    # Any server with an OpenAI-style API: a provider, or a model on your own machine.
    client = AsyncOpenAI(base_url=os.environ["MODEL_BASE_URL"], api_key=os.environ.get("MODEL_API_KEY", "none"))
    return Agent(
        name="Billing agent",
        instructions=PROMPTS[prompt],
        tools=[jobs_get, invoices_create, invoices_send],
        model=OpenAIChatCompletionsModel(model=os.environ.get("MODEL_NAME", "local-model"), openai_client=client),
    )
