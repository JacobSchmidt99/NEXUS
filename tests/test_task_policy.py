import unittest
from uuid import uuid4
from task_policy import task_fields, task_key, task_result, reviewed_status

class TestTaskPolicy(unittest.TestCase):
    def test_canonical_fields(self):
        self.assertEqual(task_fields(" name "," work ","Claude"),("name","work","Claude"))
    def test_other_assignee(self):
        with self.assertRaises(ValueError): task_fields("x","y","Grok")
    def test_blank_and_bounds(self):
        for a,b in ((" ","x"),("x"," "),("a"*121,"b"),("a","b"*3001)):
            with self.assertRaises(ValueError): task_fields(a,b,"Claude")
    def test_result_bounds(self):
        self.assertEqual(task_result(" hi "),"hi")
        for value in (" ","x"*12001):
            with self.assertRaises(ValueError): task_result(value)
    def test_task_key(self):
        u=uuid4()
        self.assertEqual(task_key(str(u)),u)
        with self.assertRaises(ValueError): task_key("invalid")
    def test_review_status(self):
        self.assertEqual(reviewed_status("accept"),"accepted")
        self.assertEqual(reviewed_status("return"),"queued")
        with self.assertRaises(ValueError): reviewed_status("submit")
