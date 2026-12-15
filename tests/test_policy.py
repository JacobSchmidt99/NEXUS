import unittest
from policy import authorize
class TestPolicy(unittest.TestCase):
    def test_sim(self):
        self.assertEqual(authorize('simulation',['ChatGPT','Claude','Grok'])['provider_calls'],0)
    def test_live_block(self):
        with self.assertRaises(ValueError): authorize('live',['ChatGPT'])
    def test_duplicates(self):
        with self.assertRaises(ValueError): authorize('simulation',['Grok','Grok'])
    def test_rounds(self):
        with self.assertRaises(ValueError): authorize('simulation',['Grok'],2)
    def test_unknown(self):
        with self.assertRaises(ValueError): authorize('simulation',['Other'])
    def test_empty(self):
        with self.assertRaises(ValueError): authorize('simulation',[])
if __name__=='__main__': unittest.main()
