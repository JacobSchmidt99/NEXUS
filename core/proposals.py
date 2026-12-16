"""Validation and provenance for owner-reviewed memory proposals."""
from uuid import UUID

MAX_PROPOSAL = 6000
MAX_PENDING = 20
CONNECTOR = "Claude Desktop MCP (configured label; not independently authenticated)"

def proposal_body(value):
    value = value.strip()
    if not value or len(value) > MAX_PROPOSAL:
        raise ValueError("Proposal must contain 1–6000 characters.")
    return value

def review_decision(value):
    if value not in ("approve", "reject"):
        raise ValueError("Choose approve or reject.")
    return "approved" if value == "approve" else "rejected"

def approved_note(proposal_id, source, body):
    return f"Source: {source}; owner-approved proposal {UUID(str(proposal_id))}\n\n{proposal_body(body)}"
