"""Task constraints shared by the local owner UI and the scoped MCP connector."""
from uuid import UUID

ASSIGNEE = "Claude"
MAX_OPEN_TASKS = 20

def checked_text(value, maximum, field):
    value = value.strip()
    if not value or len(value) > maximum:
        raise ValueError(f"{field} must contain 1–{maximum} characters.")
    return value

def task_fields(title, objective, assignee):
    if assignee != ASSIGNEE:
        raise ValueError("Only Claude is connected for task delegation in this preview.")
    return checked_text(title,120,"Title"), checked_text(objective,3000,"Objective"), assignee

def task_key(value):
    return UUID(value)

def task_result(value):
    return checked_text(value,12000,"Result")

def reviewed_status(decision):
    if decision == "accept":
        return "accepted"
    if decision == "return":
        return "queued"
    raise ValueError("Choose accept or return.")
