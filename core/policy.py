"""Fail closed for static brainstorm. Live model calls are a separate explicit path."""
AGENTS = ('ChatGPT', 'Claude', 'Grok')
TEMPLATES = {
    'ChatGPT': 'Define the user goal, acceptance criteria, and smallest useful deliverable.',
    'Claude': 'Design modular components, identify dependencies, and plan deterministic tests.',
    'Grok': 'Validate assumptions, compare alternatives, and identify external constraints.',
}
CONSENSUS = (
    'Record the objective, validate blockers, and agree on a small testable milestone. '
    'These are static templates; no AI provider was contacted.'
)

def authorize(mode, agents, rounds=1):
    if mode != 'simulation':
        raise ValueError('Live providers and paid API fallback are disabled.')
    if not agents or len(set(agents)) != len(agents) or any(a not in AGENTS for a in agents):
        raise ValueError('Choose distinct supported agents.')
    if rounds != 1:
        raise ValueError('Only one simulated round is supported.')
    return {'mode': 'simulation', 'planned_steps': len(agents)+1, 'provider_calls': 0, 'extra_budget_usd': 0}

def simulation_result(agents):
    """Local static templates. No network and no provider calls."""
    return {
        'mode': 'simulation',
        'responses': [{'agent': agent, 'text': TEMPLATES[agent]} for agent in agents],
        'consensus': CONSENSUS,
    }
