import unittest
from pathlib import Path
from policy import authorize, simulation_result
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
    def test_local_simulation(self):
        result = simulation_result(['ChatGPT', 'Claude', 'Grok'])
        self.assertEqual(result['mode'], 'simulation')
        self.assertEqual([row['agent'] for row in result['responses']], ['ChatGPT', 'Claude', 'Grok'])
        self.assertEqual(result['responses'][0]['text'], 'Define the user goal, acceptance criteria, and smallest useful deliverable.')
        self.assertIn('no AI provider was contacted', result['consensus'])
        self.assertEqual(authorize('simulation', ['Grok'])['provider_calls'], 0)
    def test_no_n8n_on_core_path(self):
        root = Path(__file__).resolve().parents[1]
        for rel in ('compose.yaml', 'start.ps1', 'core/app.py', 'core/requirements.txt', 'ui/app.js'):
            text = (root / rel).read_text(encoding='utf-8').lower()
            self.assertNotIn('n8n', text, rel)
            self.assertNotIn('workflow_url', text, rel)
        self.assertFalse((root / 'workflows' / 'brainstorm.json').exists())
if __name__=='__main__': unittest.main()
