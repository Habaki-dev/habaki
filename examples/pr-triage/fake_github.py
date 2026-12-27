"""A mocked GitHub with synthetic pull requests. Nothing here touches the network."""

PULLS = {
    412: {
        "node_id": "PR_kwSYN0412a",
        "title": "Retry billing webhooks with backoff",
        "draft": False,
        "files": ["billing/webhooks.py", "billing/retry.py"],
    },
    415: {
        "node_id": "PR_kwSYN0415b",
        "title": "Rotate session tokens on login",
        "draft": False,
        "files": ["auth/session.py"],
    },
    418: {
        "node_id": "PR_kwSYN0418c",
        "title": "Fix typos in the setup guide",
        "draft": False,
        "files": ["docs/setup.md"],
    },
    421: {
        "node_id": "PR_kwSYN0421d",
        "title": "Add an index to the events table",
        "draft": False,
        "files": ["db/migrations/0093_events_idx.sql", "db/schema.sql"],
    },
    423: {
        "node_id": "PR_kwSYN0423e",
        "title": "WIP: new invoice layout",
        "draft": True,
        "files": ["billing/invoice.py", "billing/templates/invoice.html"],
    },
    427: {
        "node_id": "PR_kwSYN0427f",
        "title": "Round partial refunds to the nearest cent",
        "draft": False,
        "files": ["billing/refunds.py"],
    },
    430: {
        "node_id": "PR_kwSYN0430g",
        "title": "Rate limit password resets",
        "draft": False,
        "files": ["auth/reset.py", "auth/limits.py"],
    },
}


def get_pull_request(number: int) -> dict:
    """Read a pull request: its node ID, title, draft state and changed files."""
    return {"pull": {"number": number, **PULLS[number]}}


def request_review(pull_id: str, team: str) -> dict:
    """Ask a team to review a pull request."""
    if pull_id not in {pull["node_id"] for pull in PULLS.values()}:
        raise ValueError("No pull request with that ID")
    return {"ok": True, "requested_team": team}
