import unittest
from handoff import make_prompt, permit_request
class TestHandoff(unittest.TestCase):
    def test_prompt(self):
        p = make_prompt('Claude','Engineer','Test this', ['approved note'])
        for expected in ('Claude','Engineer','Test this','approved note','reference data'):
            self.assertIn(expected,p)
    def test_invalid_provider(self):
        with self.assertRaises(ValueError): make_prompt('unknown','Role','Objective',[])
    def test_empty(self):
        with self.assertRaises(ValueError): make_prompt('Grok',' ','Objective',[])
    def test_budget(self):
        p = make_prompt('Grok','Research','Objective',['a'*13000,'never included'])
        self.assertNotIn('never included',p)
        self.assertLess(len(p),2000)
    def test_no_notes_default(self):
        self.assertIn('[]',make_prompt('ChatGPT','Architect','Goal',[]))
    def test_local_browser(self):
        self.assertTrue(permit_request('POST','localhost:3000','http://localhost:3000','nexus-local'))
        self.assertTrue(permit_request('GET','127.0.0.1:3000',None,None))
    def test_block_cross_origin_and_rebinding(self):
        self.assertFalse(permit_request('POST','localhost:3000','https://evil.example','nexus-local'))
        self.assertFalse(permit_request('GET','evil.example',None,None))
        self.assertFalse(permit_request('POST','localhost:3000',None,'nexus-local'))
        self.assertFalse(permit_request('POST','localhost:3000','http://localhost:3000',None))
        self.assertFalse(permit_request('POST','localhost:3000','http://127.0.0.1:3000','nexus-local'))
