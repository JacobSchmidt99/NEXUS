import json
import unittest
from uuid import uuid4
from mcp_memory import make_context, project_scope, search_text, MAX_CONTEXT

class TestMcpMemory(unittest.TestCase):
    def test_scope_required(self):
        for value in (None, "", "bad"):
            with self.assertRaises(ValueError): project_scope(value)
    def test_scope_uuid(self):
        key=uuid4()
        self.assertEqual(project_scope(str(key)), key)
    def test_search_literal(self):
        self.assertEqual(search_text("  %_test  "), "%_test")
        for value in (" ", "x"*201):
            with self.assertRaises(ValueError): search_text(value)
    def test_context_and_limit(self):
        project={"id":uuid4(),"name":"test"}
        notes=[{"id":uuid4(),"body":"note","created_at":"today"},
               {"id":uuid4(),"body":"x"*MAX_CONTEXT,"created_at":"today"}]
        context=make_context(project,notes)
        data=json.loads(context)
        self.assertEqual(data["notes"][0]["body"],"note")
        self.assertEqual(len(data["notes"]),1)
        self.assertTrue(data["truncated"])
        self.assertLessEqual(len(context),MAX_CONTEXT)
    def test_record_cap_is_reported(self):
        project={"id":uuid4(),"name":"test"}
        notes=[{"id":uuid4(),"body":"note","created_at":"today"} for _ in range(21)]
        result=json.loads(make_context(project,notes))
        self.assertEqual(len(result["notes"]),20)
        self.assertTrue(result["truncated"])
