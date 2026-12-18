"""Home Hub summary for the signed-in account.

Live models are ChatGPT plan usage and saved API keys. Claude only queues
markdown prompts, so it is reported beside the live set and never counted in it.
Usage rows are returned only for providers that are connected right now.
"""
from decimal import Decimal

from spend import as_utc, money, start_of_day, start_of_month

LIVE_ORDER = ("chatgpt", "xai", "openai")
LABELS = {
    "chatgpt": "ChatGPT plan",
    "xai": "xAI Grok",
    "openai": "OpenAI API",
}


def live_map(view):
    view = view or {}
    chat = view.get("chatgpt") or {}
    byok = view.get("byok") or {}
    return {
        "chatgpt": bool(chat.get("connected") and chat.get("plan_usage_enabled")),
        "xai": bool((byok.get("xai") or {}).get("configured")),
        "openai": bool((byok.get("openai") or {}).get("configured")),
    }


def _cell():
    return {"requests": 0, "input": 0, "output": 0, "spend": Decimal("0")}


def hub_summary(view, rows, now):
    """Fold connection flags and ledger rows into a public hub payload."""
    if now.tzinfo is None:
        raise ValueError("Spend windows require a timezone-aware clock.")
    day = start_of_day(now)
    month = start_of_month(now)
    flags = live_map(view)
    buckets = {name: {"today": _cell(), "month": _cell()} for name in LIVE_ORDER}
    for row in rows or []:
        if not isinstance(row, dict):
            continue
        provider = str(row.get("provider") or "")
        if provider not in flags or not flags[provider]:
            continue
        created = row.get("created_at")
        if created is None:
            continue
        created = as_utc(created)
        if created < month:
            continue
        incoming = int(row.get("input_tokens") or 0)
        outgoing = int(row.get("output_tokens") or 0)
        usd = Decimal(row.get("estimated_usd") or 0)
        slot = buckets[provider]
        slot["month"]["requests"] += 1
        slot["month"]["input"] += incoming
        slot["month"]["output"] += outgoing
        slot["month"]["spend"] += usd
        if created >= day:
            slot["today"]["requests"] += 1
            slot["today"]["input"] += incoming
            slot["today"]["output"] += outgoing
            slot["today"]["spend"] += usd
    providers = []
    for name in LIVE_ORDER:
        if not flags[name]:
            continue
        slot = buckets[name]
        plan = name == "chatgpt"
        providers.append({
            "provider": name,
            "label": LABELS[name],
            "kind": "plan" if plan else "api",
            "billing": "chatgpt_plan" if plan else "byok",
            "requests_today": slot["today"]["requests"],
            "requests_month": slot["month"]["requests"],
            "input_tokens_today": slot["today"]["input"],
            "output_tokens_today": slot["today"]["output"],
            "input_tokens_month": slot["month"]["input"],
            "output_tokens_month": slot["month"]["output"],
            "spend_today_usd": "0" if plan else money(slot["today"]["spend"]),
            "spend_month_usd": "0" if plan else money(slot["month"]["spend"]),
        })
    usage = (view or {}).get("usage") or {}
    return {
        "live_count": len(providers),
        "providers": providers,
        "prompt_queue": {
            "id": "mcp",
            "label": "Claude",
            "role": "Prompt Queue / MCP",
            "live": False,
            "detail": "Queues markdown prompts for Claude. Not a live model connection.",
        },
        "cap_usd": str(usage.get("daily_cap_usd", "1.00")),
    }
