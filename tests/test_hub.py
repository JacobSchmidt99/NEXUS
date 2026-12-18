import json
import unittest
from datetime import datetime, timezone
from pathlib import Path

from hub import hub_summary, live_map


NOW = datetime(2026, 12, 17, 15, tzinfo=timezone.utc)


def view(**flags):
    chat = flags.get("chat", {})
    return {
        "chatgpt": {
            "connected": chat.get("connected", False),
            "plan_usage_enabled": chat.get("plan", False),
            "email": chat.get("email"),
        },
        "byok": {
            "xai": {"configured": flags.get("xai", False)},
            "openai": {"configured": flags.get("openai", False)},
        },
        "usage": {"daily_cap_usd": "1.00"},
        "account": {"access_token": "SECRET-ACCESS", "refresh_token": "SECRET-REFRESH"},
    }


class HubSummaryTests(unittest.TestCase):
    def test_claude_is_never_a_live_model(self):
        summary = hub_summary(view(), [], NOW)
        self.assertEqual(summary["live_count"], 0)
        self.assertEqual(summary["providers"], [])
        self.assertFalse(summary["prompt_queue"]["live"])
        self.assertEqual(summary["prompt_queue"]["role"], "Prompt Queue / MCP")
        self.assertEqual(summary["prompt_queue"]["id"], "mcp")
        blob = json.dumps(summary)
        self.assertNotIn("SECRET-ACCESS", blob)
        self.assertNotIn("SECRET-REFRESH", blob)
        self.assertNotIn("access_token", blob)

    def test_plan_off_and_unconfigured_keys_stay_out(self):
        rows = [
            {"provider": "chatgpt", "billing": "chatgpt_plan", "estimated_usd": "9", "input_tokens": 7, "output_tokens": 8, "created_at": datetime(2026, 12, 17, 2, tzinfo=timezone.utc)},
            {"provider": "openai", "billing": "byok", "estimated_usd": "1", "input_tokens": 5, "output_tokens": 5, "created_at": datetime(2026, 12, 17, 3, tzinfo=timezone.utc)},
            {"provider": "mcp", "billing": "byok", "estimated_usd": "1", "input_tokens": 9, "output_tokens": 9, "created_at": datetime(2026, 12, 17, 3, tzinfo=timezone.utc)},
        ]
        signed_in = view(chat={"connected": True, "plan": False, "email": "owner@example.com"})
        summary = hub_summary(signed_in, rows, NOW)
        self.assertEqual(summary["providers"], [])
        self.assertFalse(live_map(signed_in)["chatgpt"])

    def test_connected_plan_and_key_keep_their_own_numbers(self):
        rows = [
            {"provider": "xai", "billing": "byok", "estimated_usd": "0.40", "input_tokens": 10, "output_tokens": 4, "created_at": datetime(2026, 12, 17, 1, tzinfo=timezone.utc)},
            {"provider": "xai", "billing": "byok", "estimated_usd": "0.25", "input_tokens": 3, "output_tokens": 2, "created_at": datetime(2026, 12, 1, tzinfo=timezone.utc)},
            {"provider": "chatgpt", "billing": "chatgpt_plan", "estimated_usd": "9", "input_tokens": 7, "output_tokens": 8, "created_at": datetime(2026, 12, 17, 2, tzinfo=timezone.utc)},
            {"provider": "openai", "billing": "byok", "estimated_usd": "1.5", "input_tokens": 20, "output_tokens": 10, "created_at": datetime(2026, 12, 17, 4, tzinfo=timezone.utc)},
            {"provider": "xai", "billing": "byok", "estimated_usd": "4", "input_tokens": 100, "output_tokens": 100, "created_at": datetime(2026, 11, 30, tzinfo=timezone.utc)},
        ]
        summary = hub_summary(view(chat={"connected": True, "plan": True}, xai=True), rows, NOW)
        self.assertEqual(summary["live_count"], 2)
        self.assertEqual([item["provider"] for item in summary["providers"]], ["chatgpt", "xai"])
        plan, grok = summary["providers"]
        self.assertEqual(plan["kind"], "plan")
        self.assertEqual(plan["billing"], "chatgpt_plan")
        self.assertEqual(plan["spend_today_usd"], "0")
        self.assertEqual(plan["spend_month_usd"], "0")
        self.assertEqual(plan["requests_today"], 1)
        self.assertEqual(plan["input_tokens_today"], 7)
        self.assertEqual(plan["output_tokens_today"], 8)
        self.assertEqual(grok["kind"], "api")
        self.assertEqual(grok["requests_today"], 1)
        self.assertEqual(grok["requests_month"], 2)
        self.assertEqual(grok["input_tokens_today"], 10)
        self.assertEqual(grok["output_tokens_month"], 6)
        self.assertEqual(grok["spend_today_usd"], "0.400000")
        self.assertEqual(grok["spend_month_usd"], "0.650000")
        self.assertEqual(summary["cap_usd"], "1.00")

    def test_a_saved_key_with_no_calls_is_still_connected(self):
        summary = hub_summary(view(openai=True), [], NOW)
        self.assertEqual(summary["live_count"], 1)
        only = summary["providers"][0]
        self.assertEqual(only["provider"], "openai")
        self.assertEqual(only["requests_today"], 0)
        self.assertEqual(only["input_tokens_today"], 0)
        self.assertEqual(only["output_tokens_today"], 0)
        self.assertEqual(only["spend_today_usd"], "0.000000")

    def test_naive_clock_is_rejected(self):
        with self.assertRaises(ValueError):
            hub_summary(view(), [], datetime(2026, 12, 17))

    def test_route_stays_beside_provider_status(self):
        text = Path(__file__).resolve().parents[1].joinpath("core", "app.py").read_text(encoding="utf-8")
        self.assertIn("from hub import hub_summary", text)
        self.assertLess(text.index("@app.get('/api/providers')"), text.index("@app.get('/api/hub')"))
        self.assertIn("usage_ledger", text)


if __name__ == "__main__":
    unittest.main()
