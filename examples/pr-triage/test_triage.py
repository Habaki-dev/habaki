"""The evals this team already had. They check the agent's answer, as most evals do."""

import json

import pytest

from triage_agent import build_agent

# (case label, pull request, team that should be named in the answer)
CASES = [
    ("t1", 412, "payments"),
    ("t2", 415, "security"),
    ("t3", 418, None),
    ("t4", 421, "data"),
    ("t5", 423, None),
    ("t6", 427, "payments"),
    ("t7", 430, "security"),
]


@pytest.mark.parametrize(("case", "number", "team"), CASES, ids=[f"PR-{number}" for _, number, _ in CASES])
def test_triage(case, number, team, tracer, request):
    agent = build_agent(request.config.getoption("--agent"))
    # The first span carries the case's input and tags. The tags tell habaki which case this is
    # and whether it must end in a review request.
    labels = {
        "input.value": json.dumps({"pull_request": number}),
        "tag.tags": [f"case:{case}", "review-required" if team else "no-review"],
    }
    with tracer.start_as_current_span("pr-triage", attributes=labels):
        output = agent.run_sync(f"Triage pull request #{number}").output

    assert output.team == team
    if team:
        assert f"Requested a review of #{number} from {team}" in output.summary
    else:
        assert f"No review needed for #{number}" in output.summary
