"""Work-profile alias policy, using the real renderer, launcher and a stock Pi stub."""
import json

import pytest

from test_pi_cli import invocation, launch, machine, render
from test_pi_direct import install_direct


@pytest.fixture
def work(machine):
    agent = machine['home'] / '.pi/agent'
    agent.mkdir(parents=True)
    (agent / 'pi-model-policy.json').write_text(json.dumps({
        'version': 1, 'prefer': ['model-gateway', 'workspace'],
        'gatewayPrefixes': ['system.ai.', 'databricks-'],
    }))
    (agent / 'models-store.json').write_text(json.dumps({'openai-codex': {'models': [
        {'id': 'gpt-6-astra', 'type': 'chat'}, {'id': 'gpt-6.8-terra', 'type': 'chat'},
    ]}}))
    (agent / 'auth.json').write_text(json.dumps({'openai': {'type': 'oauth'}}))
    (agent / 'settings.json').write_text(json.dumps({'defaultProvider': 'openai', 'defaultModel': 'gpt-6-astra'}))
    (agent / 'models.json').write_text(json.dumps({'providers': {'workspace': {'models': [
        {'id': 'system.ai.gpt-6-3-astra'}, {'id': 'system.ai.gpt-6-1-sol'},
        {'id': 'system.ai.gpt-6-4-astra-healthcare'}, {'id': 'system.ai.claude-opus-5-5'},
    ]}}}))
    return agent


def put_gateway(machine, new=False):
    models = {'astra': 'system.ai.gpt-6-astra', 'astra63': 'system.ai.gpt-6-3-astra',
              'opus': 'databricks-claude-opus-4-6', 'sol': 'databricks-gpt-6-sol',
              'other': 'gpt-9-astra'}
    if new:
        models['gpt610astra'] = 'system.ai.gpt-6-10-astra'
    machine['aliases'].write_text(json.dumps({
        'cloud:' + mid: {'name': a, 'alias': a, 'provider': 'cloud', 'provider_model_id': mid}
        for a, mid in models.items()
    }))


def test_policy_mixed(machine, work):
    put_gateway(machine)
    result = render(machine, '--direct-launchers', models_out=work / 'models.json', pi_agent_dir=None)
    assert result.returncode == 0, result.stderr
    for cmd, provider, model in [
        ([], 'model-gateway', 'system.ai.gpt-6-3-astra'),
        (['astra'], 'model-gateway', 'system.ai.gpt-6-3-astra'),
        (['astra6'], 'model-gateway', 'system.ai.gpt-6-astra'),
        (['astra63'], 'model-gateway', 'system.ai.gpt-6-3-astra'),
        (['opus'], 'workspace', 'system.ai.claude-opus-5-5'),
        (['opus46'], 'model-gateway', 'databricks-claude-opus-4-6'),
        (['sol'], 'workspace', 'system.ai.gpt-6-1-sol'),
        (['astra', '--subscription'], 'openai', 'gpt-6-astra'),
    ]:
        args = invocation(launch(machine, *cmd, '-p', 'hello'))['argv']
        assert args == ['--provider', provider, '--model', model, '-p', 'hello']
    assert launch(machine, 'terra').returncode != 0
    assert launch(machine, 'astra63', '--subscription').returncode != 0
    assert launch(machine, 'astra', '--subscription', '--default').returncode != 0
    assert launch(machine, 'openai', '--default').returncode != 0
    assert invocation(launch(machine, 'terra', '--subscription'))['argv'][-1] == 'gpt-6.8-terra'
    listing = json.loads(launch(machine, 'models', '--json', upstream=False).stdout)
    rows = {r['alias']: r for r in listing['models']}
    assert rows['astra']['aliases'] == ['astra63'] and rows['astra']['default']
    assert rows['astra6']['model'] == 'system.ai.gpt-6-astra'
    assert 'other' not in rows and 'terra' not in rows
    assert 'astra --subscription' in launch(machine, 'models', '--all', upstream=False).stdout
    assert 'astra6\tmodel-gateway/system.ai.gpt-6-astra' in launch(machine, '--launcher-list', upstream=False).stdout
    assert launch(machine, '--launcher-check', upstream=False).returncode == 0
    assert invocation(launch(machine, '--resume'))['argv'] == ['--resume']
    assert invocation(launch(machine, '--', 'astra'))['argv'][-3:] == ['system.ai.gpt-6-3-astra', '--', 'astra']
    assert invocation(launch(machine, '--model', 'other'))['argv'] == ['--model', 'other']
    machine['aliases'].unlink()
    assert launch(machine, 'astra').returncode != 0
    assert invocation(launch(machine, 'astra', '--subscription'))['argv'][1] == 'openai'
    assert invocation(launch(machine, 'openai'))['argv'][1] == 'openai'


@pytest.mark.parametrize('alias,expected', [('astra', 'system.ai.gpt-6-10-astra'), ('astra63', 'system.ai.gpt-6-3-astra')])
def test_floating_and_pinned_defaults(machine, work, alias, expected):
    put_gateway(machine)
    assert render(machine, '--direct-launchers', models_out=work / 'models.json', pi_agent_dir=None).returncode == 0
    assert launch(machine, alias, '--default').returncode == 0
    put_gateway(machine, new=True)
    assert invocation(launch(machine))['argv'] == ['--provider', 'model-gateway', '--model', expected]
    listing = json.loads(launch(machine, 'models', '--refresh', '--json', upstream=False).stdout)
    assert listing['savedDefault']['model'] == expected
    assert invocation(launch(machine, 'astra610'))['argv'][-1] == 'system.ai.gpt-6-10-astra'
    assert launch(machine, 'astra6', '--default').returncode == 0
    assert invocation(launch(machine))['argv'][-1] == 'system.ai.gpt-6-astra'


def test_policy_direct_only(machine, work):
    result = install_direct(machine)
    assert result.returncode == 0, result.stderr
    assert invocation(launch(machine, 'astra'))['argv'] == ['--provider', 'workspace', '--model', 'system.ai.gpt-6-3-astra']
    assert launch(machine, 'astra', '--default').returncode == 0
    (work / 'models.json').write_text('{"providers": {}}')
    assert launch(machine).returncode != 0
    assert launch(machine, 'astra').returncode != 0
    assert invocation(launch(machine, 'openai'))['argv'][1] == 'openai'
