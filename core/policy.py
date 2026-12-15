"""Fail closed: v0.1 cannot dispatch paid or live model calls."""
AGENTS = ('ChatGPT', 'Claude', 'Grok')

def authorize(mode, agents, rounds=1):
    if mode != 'simulation':
        raise ValueError('Live providers and paid API fallback are disabled.')
    if not agents or len(set(agents)) != len(agents) or any(a not in AGENTS for a in agents):
        raise ValueError('Choose distinct supported agents.')
    if rounds != 1:
        raise ValueError('Only one simulated round is supported.')
    return {'mode': 'simulation', 'planned_steps': len(agents)+1, 'provider_calls': 0, 'extra_budget_usd': 0}
