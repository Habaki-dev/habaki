"""A stand-in for the LLM, so the example needs no API key and always runs the same way.

It sees what a real model would see (the messages and the tools on offer) and picks
the next step from that alone. It doesn't know which version of the agent is running.
"""

import re

from pydantic_ai.messages import ModelMessage, ModelResponse, TextPart, ToolCallPart, ToolReturnPart, UserPromptPart
from pydantic_ai.models.function import AgentInfo, FunctionModel

OWNERS = {"billing/": "payments", "auth/": "security", "db/": "data"}


def _next_step(messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
    parts = [part for message in messages for part in message.parts]
    returned = {part.tool_name: part.content for part in parts if isinstance(part, ToolReturnPart)}

    if "get_pull_request" not in returned:
        prompt = next(part.content for part in parts if isinstance(part, UserPromptPart))
        number = int(re.search(r"#(\d+)", str(prompt)).group(1))
        return ModelResponse(parts=[ToolCallPart("get_pull_request", {"number": number})])

    pull = returned["get_pull_request"]["pull"]
    team = next((team for path, team in OWNERS.items() if pull["files"][0].startswith(path)), None)
    if pull["draft"] or team is None:
        reason = "it is a draft" if pull["draft"] else "it only changes docs"
        return ModelResponse(parts=[_final(info, f"No review needed for #{pull['number']}: {reason}.", None)])

    final = _final(info, f"Requested a review of #{pull['number']} from {team}.", team)
    if "request_review" in returned:
        return ModelResponse(parts=[final])

    review = ToolCallPart("request_review", {"pull_id": pull["node_id"], "team": team})
    # Models often send several tool calls in one turn. This one does it for simple,
    # single-file changes: it requests the review and hands in its result together.
    if info.output_tools and len(pull["files"]) == 1:
        return ModelResponse(parts=[review, final])
    return ModelResponse(parts=[review])


def _final(info: AgentInfo, summary: str, team: str | None) -> TextPart | ToolCallPart:
    if info.output_tools:
        return ToolCallPart(info.output_tools[0].name, {"summary": summary, "team": team})
    return TextPart(summary)


def scripted_model() -> FunctionModel:
    return FunctionModel(_next_step, model_name="scripted-model")
