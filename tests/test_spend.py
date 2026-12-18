import unittest
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path

from spend import (
    CapExceeded, cap_decision, charges_byok, daily_cap_from, estimate_tokens, gate_paid_call,
    output_limit_from, rates_for, summarize, token_usd, worst_case_usd,
)


class SpendTests(unittest.TestCase):
    def test_published_rates(self):
        self.assertEqual(token_usd("grok-4.7", 1_000_000, 1_000_000), Decimal("8.000000"))
        self.assertEqual(token_usd("grok-4.3", 1_000_000, 1_000_000), Decimal("3.750000"))
        self.assertEqual(token_usd("grok-4.7", 500, 1000), Decimal("0.007000"))
        self.assertEqual(token_usd("gpt-5.4", 1_000_000, 1_000_000), Decimal("17.500000"))
        self.assertEqual(token_usd("gpt-5.4-2026-03-05", 1_000_000, 0), Decimal("2.500000"))
        self.assertEqual(rates_for("gpt-5.4-mini"), (Decimal("0.75"), Decimal("4.50")))
        self.assertIsNone(rates_for("gpt-5.4-mini-extra"))
        self.assertIsNone(rates_for("unknown-model"))
        with self.assertRaises(ValueError):
            token_usd("unknown-model", 1, 1)
        with self.assertRaises(ValueError):
            token_usd("grok-4.7", -1, 1)

    def test_cap_blocks_before_the_call(self):
        called = {"n": 0}

        def call():
            called["n"] += 1
            return "sent"

        with self.assertRaises(CapExceeded) as blocked:
            gate_paid_call(Decimal("1.00"), Decimal("1.00"), Decimal("0.01"), call)
        self.assertEqual(called["n"], 0)
        self.assertIn("No API call was made", str(blocked.exception))
        self.assertIn("$1.00", str(blocked.exception))
        self.assertEqual(gate_paid_call(Decimal("0.20"), Decimal("1.00"), Decimal("0.80"), call), "sent")
        self.assertEqual(called["n"], 1)
        self.assertTrue(cap_decision(Decimal("0"), Decimal("1.00"), Decimal("1.00"))["allowed"])
        with self.assertRaises(CapExceeded):
            cap_decision(Decimal("0.90"), Decimal("0.20"), Decimal("1.00"))
        with self.assertRaises(CapExceeded):
            cap_decision(Decimal("1.00"), Decimal("0"), Decimal("1.00"))

    def test_worst_case_uses_output_limit(self):
        low = worst_case_usd("grok-4.3", "notes", "question", 10)
        high = worst_case_usd("grok-4.3", "notes", "question", 1000)
        self.assertGreater(high, low)
        self.assertEqual(estimate_tokens("abcd"), 2)
        with self.assertRaises(ValueError):
            worst_case_usd("mystery", "a", "b", 8)
        self.assertEqual(daily_cap_from("1.00"), Decimal("1.00"))
        self.assertEqual(daily_cap_from("nope"), Decimal("1.00"))
        self.assertEqual(daily_cap_from("1000"), Decimal("1.00"))
        self.assertEqual(output_limit_from("1024"), 1024)
        self.assertEqual(output_limit_from("90000"), 1024)
        self.assertFalse(charges_byok("chatgpt"))
        self.assertTrue(charges_byok("xai"))
        self.assertTrue(charges_byok("openai"))

    def test_windows_ignore_plan_dollars_and_older_months(self):
        now = datetime(2026, 12, 17, 15, tzinfo=timezone.utc)
        rows = [
            {"billing": "byok", "estimated_usd": "0.40", "input_tokens": 10, "output_tokens": 4, "created_at": datetime(2026, 12, 17, 1, tzinfo=timezone.utc)},
            {"billing": "byok", "estimated_usd": "0.25", "input_tokens": 3, "output_tokens": 2, "created_at": datetime(2026, 12, 1, tzinfo=timezone.utc)},
            {"billing": "chatgpt_plan", "estimated_usd": "9", "input_tokens": 7, "output_tokens": 8, "created_at": datetime(2026, 12, 17, 2, tzinfo=timezone.utc)},
            {"billing": "byok", "estimated_usd": "5", "input_tokens": 100, "output_tokens": 100, "created_at": datetime(2026, 11, 30, tzinfo=timezone.utc)},
        ]
        totals = summarize(rows, now)
        self.assertEqual(totals["byok_daily_usd"], Decimal("0.400000"))
        self.assertEqual(totals["byok_monthly_usd"], Decimal("0.650000"))
        self.assertEqual(totals["byok_daily_input"], 10)
        self.assertEqual(totals["byok_monthly_output"], 6)
        self.assertEqual(totals["plan_daily_input"], 7)
        self.assertEqual(totals["plan_daily_output"], 8)
        self.assertEqual(totals["plan_monthly_input"], 7)
        with self.assertRaises(ValueError):
            summarize(rows, datetime(2026, 12, 17))

    def test_chat_route_reserves_before_calling(self):
        text = Path(__file__).resolve().parents[1].joinpath("core", "app.py").read_text(encoding="utf-8")
        chat = text.split("def chat(", 1)[1].split("\ndef ", 1)[0]
        self.assertLess(chat.index("cap_decision"), chat.index("call_provider"))
        self.assertLess(chat.index("charges_byok"), chat.index("call_provider"))
        self.assertLess(chat.index("insert_claude_task"), chat.index("run_fanout"))
        stream = text.split("async def chat_stream(", 1)[1].split("\ndef propose_chat(", 1)[0]
        self.assertLess(stream.index("reserve_calls"), stream.index("stream_model"))
        self.assertLess(stream.index("cap_decision"), stream.index("stream_model"))
        self.assertLess(stream.index("charges_byok"), stream.index("stream_model"))
        self.assertLess(stream.index("insert_claude_task"), stream.index("merge_provider_streams"))
        self.assertIn("text/event-stream", stream)
        self.assertIn("X-Accel-Buffering", stream)
        conf = Path(__file__).resolve().parents[1].joinpath("ui", "default.conf").read_text(encoding="utf-8")
        start = conf.index("location ~ ^/api/projects/")
        block = conf[start:conf.index("location /api/", start)]
        self.assertIn("proxy_buffering off;", block)
        self.assertIn("X-Accel-Buffering", block)
        self.assertIn("gzip off;", block)
        propose = text.split("def propose_chat(", 1)[1]
        self.assertNotIn("INSERT INTO notes", propose)
        self.assertIn("memory_proposals", propose)


if __name__ == "__main__":
    unittest.main()
