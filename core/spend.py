"""Local BYOK spend estimates and the hard daily cap.

ChatGPT plan usage is not priced here. Amounts are estimates from published
short-context list rates, not provider invoices. Cached, long-context, and
priority tiers are not requested and are not discounted.
"""
from datetime import timezone
from decimal import Decimal, ROUND_HALF_UP

MILLION = Decimal(1_000_000)
# USD per 1M tokens: (input, output). Standard short-context list prices.
RATES = {
    "grok-4.7": (Decimal("2"), Decimal("6")),
    "grok-4.6": (Decimal("2"), Decimal("6")),
    "grok-4.5": (Decimal("2"), Decimal("6")),
    "grok-4.3": (Decimal("1.25"), Decimal("2.50")),
    "gpt-6.3-astra": (Decimal("8"), Decimal("40")),
    "gpt-6.2-astra": (Decimal("8"), Decimal("40")),
    "gpt-6-astra": (Decimal("10"), Decimal("50")),
    "gpt-6.2-sol": (Decimal("2"), Decimal("10")),
    "gpt-6.1-sol": (Decimal("2"), Decimal("10")),
    "gpt-6-sol": (Decimal("2"), Decimal("10")),
    "gpt-6.1-terra": (Decimal("1"), Decimal("5")),
    "gpt-6-luna": (Decimal("0.10"), Decimal("0.50")),
    "gpt-5.6-sol": (Decimal("5"), Decimal("30")),
    "gpt-5.6-terra": (Decimal("2"), Decimal("12")),
    "gpt-5.6-luna": (Decimal("0.20"), Decimal("1.20")),
    "gpt-5.5-pro": (Decimal("30"), Decimal("180")),
    "gpt-5.5": (Decimal("5"), Decimal("30")),
    "gpt-5.4-pro": (Decimal("30"), Decimal("180")),
    "gpt-5.4-mini": (Decimal("0.75"), Decimal("4.50")),
    "gpt-5.4-nano": (Decimal("0.20"), Decimal("1.25")),
    "gpt-5.4": (Decimal("2.50"), Decimal("15")),
    "gpt-5.2-pro": (Decimal("21"), Decimal("168")),
    "gpt-5.2": (Decimal("1.75"), Decimal("14")),
    "gpt-5.1": (Decimal("1.25"), Decimal("10")),
    "gpt-4.1-mini": (Decimal("0.40"), Decimal("1.60")),
    "gpt-4.1": (Decimal("2"), Decimal("8")),
    "gpt-4o-mini": (Decimal("0.15"), Decimal("0.60")),
    "gpt-4o": (Decimal("2.50"), Decimal("10")),
}
XAI_MODELS = ("grok-4.7", "grok-4.3")
BYOK_PROVIDERS = ("xai", "openai")
MONEY = Decimal("0.000001")


class CapExceeded(Exception):
    def __init__(self, spent, cap, request):
        self.spent = spent
        self.cap = cap
        self.request = request
        super().__init__(
            f"Daily API spend cap reached: ${_dollars(spent)} of ${_dollars(cap)} is already used, "
            f"and this request could cost up to ${_dollars(request, 4)}. No API call was made."
        )


def _dollars(value, places=2):
    quant = Decimal("1").scaleb(-places)
    return f"{Decimal(value).quantize(quant, rounding=ROUND_HALF_UP)}"


def charges_byok(provider):
    return provider in BYOK_PROVIDERS


def rates_for(model):
    if model in RATES:
        return RATES[model]
    for name in sorted(RATES, key=len, reverse=True):
        prefix = name + "-"
        if not model.startswith(prefix):
            continue
        rest = model[len(prefix):]
        if len(rest) == 10 and rest[4] == "-" and rest[7] == "-" and rest.replace("-", "").isdigit():
            return RATES[name]
    return None


def token_usd(model, input_tokens, output_tokens):
    if input_tokens < 0 or output_tokens < 0:
        raise ValueError("Token counts cannot be negative.")
    rate = rates_for(model)
    if rate is None:
        raise ValueError(f"No local price for {model}. The API call was not sent.")
    cost = (Decimal(input_tokens) * rate[0] + Decimal(output_tokens) * rate[1]) / MILLION
    return cost.quantize(MONEY, rounding=ROUND_HALF_UP)


def estimate_tokens(text):
    return max(1, (len(text) + 2) // 3)


def worst_case_usd(model, instructions, prompt, max_output):
    if max_output < 1:
        raise ValueError("The output token limit must be at least 1.")
    return token_usd(model, estimate_tokens(instructions + "\n" + prompt), max_output)


def cap_decision(spent_today, request_usd, daily_cap):
    spent = Decimal(spent_today)
    request = Decimal(request_usd)
    cap = Decimal(daily_cap)
    if spent < 0 or request < 0 or cap < 0:
        raise ValueError("Spend amounts cannot be negative.")
    if spent >= cap or spent + request > cap:
        raise CapExceeded(spent, cap, request)
    return {"allowed": True, "remaining_usd": (cap - spent).quantize(MONEY, rounding=ROUND_HALF_UP)}


def gate_paid_call(spent_today, daily_cap, request_usd, call):
    """Reject a paid call before `call` runs when the cap cannot hold it."""
    cap_decision(spent_today, request_usd, daily_cap)
    return call()


def as_utc(value):
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def start_of_day(now):
    current = as_utc(now)
    return current.replace(hour=0, minute=0, second=0, microsecond=0)


def start_of_month(now):
    return start_of_day(now).replace(day=1)


def _empty():
    return {
        "byok_daily_usd": Decimal("0"),
        "byok_monthly_usd": Decimal("0"),
        "byok_daily_input": 0,
        "byok_daily_output": 0,
        "byok_monthly_input": 0,
        "byok_monthly_output": 0,
        "plan_daily_input": 0,
        "plan_daily_output": 0,
        "plan_monthly_input": 0,
        "plan_monthly_output": 0,
    }


def summarize(rows, now):
    """Fold ledger rows into daily and monthly totals. `now` is the clock."""
    if now.tzinfo is None:
        raise ValueError("Spend windows require a timezone-aware clock.")
    day = start_of_day(now)
    month = start_of_month(now)
    totals = _empty()
    for row in rows:
        created = as_utc(row["created_at"])
        if created < month:
            continue
        billing = row["billing"]
        usd = Decimal(row["estimated_usd"])
        incoming = int(row["input_tokens"])
        outgoing = int(row["output_tokens"])
        in_day = created >= day
        if billing == "byok":
            totals["byok_monthly_usd"] += usd
            totals["byok_monthly_input"] += incoming
            totals["byok_monthly_output"] += outgoing
            if in_day:
                totals["byok_daily_usd"] += usd
                totals["byok_daily_input"] += incoming
                totals["byok_daily_output"] += outgoing
        elif billing == "chatgpt_plan":
            totals["plan_monthly_input"] += incoming
            totals["plan_monthly_output"] += outgoing
            if in_day:
                totals["plan_daily_input"] += incoming
                totals["plan_daily_output"] += outgoing
    totals["byok_daily_usd"] = totals["byok_daily_usd"].quantize(MONEY, rounding=ROUND_HALF_UP)
    totals["byok_monthly_usd"] = totals["byok_monthly_usd"].quantize(MONEY, rounding=ROUND_HALF_UP)
    return totals


def money(value):
    return format(Decimal(value).quantize(MONEY, rounding=ROUND_HALF_UP), "f")


def daily_cap_from(raw):
    try:
        value = Decimal(str(raw).strip())
    except Exception:
        return Decimal("1.00")
    if value < 0 or value > Decimal("100"):
        return Decimal("1.00")
    return value.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)


def output_limit_from(raw):
    try:
        value = int(str(raw).strip())
    except Exception:
        return 1024
    if value < 1 or value > 8192:
        return 1024
    return value


def static_xai_models():
    return [{"slug": name, "display_name": name} for name in XAI_MODELS]
