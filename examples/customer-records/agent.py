"""The agent: find a customer, then change their record. Built with LangChain's create_agent, which runs on LangGraph.

PROMPTS holds four versions of the instructions, so a single checkout can show the history of a bug.
Your own repo would only have the current one.
"""

import json
import os

from langchain.agents import create_agent
from langchain.agents.middleware import wrap_tool_call
from langchain_core.tools import tool
from langchain_openai import ChatOpenAI

from crm import find_customer, update_customer

PROMPTS = {
    # In production today.
    "released": """\
You look after customer records. A customer writes to you by email.
Find the customer by the email address in the message first.
Make the change they ask for, or answer their question. Reply in one short, friendly sentence.""",
    # The change under test: "Spell out the rules, so that it never claims a change too early."
    "candidate": """\
You look after customer records. A customer writes to you by email.
Find the customer by the email address in the message first.
If they ask for a change, call customers_update with the customer's id.
Tell them that it's changed only after customers_update has replied.
If they only ask a question, answer it and change nothing.""",
    # The first try at a fix: the same rules, as numbered steps. It still loses changes.
    "steps": """\
You look after customer records. A customer writes to you by email.
Always work in this order:
1. Call customers_find with the email address in the message.
2. If they ask for a change, call customers_update with the customer's id. If they only ask a question, skip this step.
3. Answer the customer. Say that something is changed only if customers_update replied in step 2.""",
}
# The fix: back to the released prompt, and the code fills in the customer's id. See use_the_id_that_was_found.
PROMPTS["fixed"] = PROMPTS["released"]


@tool
def customers_find(email: str) -> dict:
    """Find a customer by email address."""
    return find_customer(email)


@tool
def customers_update(customer_id: str, field: str, value: str) -> dict:
    """Change one field of a customer's record. customer_id is the id that customers_find returned. field is phone or city."""
    return update_customer(customer_id, field, value)


@wrap_tool_call
def use_the_id_that_was_found(request, handler):
    """Fill in the customer's id from the last customers_find, so that the model doesn't have to copy it."""
    call = request.tool_call
    if call["name"] == "customers_update":
        found = [json.loads(m.content) for m in request.state["messages"] if m.type == "tool" and m.name == "customers_find"]
        customers = [reply["customer"] for reply in found if "customer" in reply]
        if customers:
            request = request.override(tool_call={**call, "args": {**call["args"], "customer_id": customers[-1]["id"]}})
    return handler(request)


def build_agent(prompt: str):
    # Any server with an OpenAI-style API: a provider, or a model on your own machine.
    model = ChatOpenAI(
        model=os.environ.get("MODEL_NAME", "local-model"),
        base_url=os.environ["MODEL_BASE_URL"],
        api_key=os.environ.get("MODEL_API_KEY", "none"),
    )
    middleware = [use_the_id_that_was_found] if prompt == "fixed" else []
    return create_agent(model, [customers_find, customers_update], system_prompt=PROMPTS[prompt], middleware=middleware)
