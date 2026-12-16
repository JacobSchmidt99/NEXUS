import unittest
from uuid import uuid4
from proposals import proposal_body, review_decision, approved_note, MAX_PROPOSAL

class TestProposals(unittest.TestCase):
    def test_trim(self):
        self.assertEqual(proposal_body("  note "), "note")
    def test_invalid(self):
        for value in (" ", "x"*(MAX_PROPOSAL+1)):
            with self.assertRaises(ValueError): proposal_body(value)
    def test_review(self):
        self.assertEqual(review_decision("approve"),"approved")
        self.assertEqual(review_decision("reject"),"rejected")
        with self.assertRaises(ValueError): review_decision("pending")
    def test_provenance(self):
        pid=uuid4()
        note=approved_note(pid,"Claude Desktop MCP","test")
        self.assertIn(str(pid), note)
        self.assertIn("owner-approved",note)
        self.assertTrue(note.endswith("test"))
