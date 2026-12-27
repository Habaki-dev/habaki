"""The agent: read a pull request, ask the team that owns the code to review it.

VERSIONS holds three revisions of the same agent, so one checkout can show the
history of a bug. Your own repo would only have the current one.
"""

from pydantic import BaseModel
from pydantic_ai import Agent

from fake_github import get_pull_request, request_review
from scripted_model import scripted_model

INSTRUCTIONS = """\
You triage pull requests. Read the pull request first.
Owners: billing/ is payments, auth/ is security, db/ is data.
If it is ready and touches owned code, request a review from the owning team.
Drafts and docs-only changes need no review. Finish with a one-line summary."""


class Triage(BaseModel):
    summary: str
    team: str | None


VERSIONS = {
    # In production today, on PydanticAI's default for v2.
    "released": {},
    # The change under test: "Stop as soon as we have the typed result."
    # 'early' drops any other tool call the model made in the same turn.
    # It was the default in PydanticAI v1.
    "candidate": {"end_strategy": "early"},
    # The fix: run the other tool calls first, then stop.
    "fixed": {"end_strategy": "graceful"},
}


def build_agent(version: str) -> Agent:
    return Agent(
        scripted_model(),  # For a real run, use a model name such as "anthropic:..." here.
        instructions=INSTRUCTIONS,
        output_type=Triage,
        tools=[get_pull_request, request_review],
        **VERSIONS[version],
    )
