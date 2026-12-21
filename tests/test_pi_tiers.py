"""Exercise the installed command grammar with simultaneous, competing catalogs."""
import json

import pytest

from test_pi_cli import ROOT, invocation, launch, machine, render


@pytest.fixture
def mixed(machine):
    profile = machine['home'] / '.pi/agent'
    profile.mkdir()
    (profile / 'auth.json').write_text(json.dumps({'openai': {'type': 'oauth'}}))
    (profile / 'models-store.json').write_text(json.dumps({
        'openai-codex': {'models': [{'id': 'gpt-6.3-astra'}]},
    }))
    (profile / 'models.json').write_text(json.dumps({'providers': {
        'databricks-direct-openai': {'models': [{'id': 'system.ai.gpt-6-2-astra'}]},
    }}))
    entries = {
        'astra': 'gpt-6.5-astra', 'dbxastra': 'system.ai.gpt-6-4-astra',
        'carbon': 'gemini-4-carbon', 'gemini41carbon': 'gemini-4.1-carbon',
        'gemini4neon': 'gemini-4-neon', 'dbxcarbon': 'system.ai.gemini-4-carbon',
        'neon': 'databricks-gemini-4-neon', 'opus': 'claude-opus-6-7',
        'dbxopus': 'system.ai.claude-opus-5-5',
    }
    catalog = {'cloud:' + mid: {'alias': alias, 'provider_model_id': mid, 'provider': 'cloud'}
               for alias, mid in entries.items()}
    catalog['gpt-6.9-astra'] = {'alias': 'localastra', 'provider': 'local'}
    machine['aliases'].write_text(json.dumps(catalog))
    result = render(machine, '--direct-launchers', pi_agent_dir=None, models_out=profile / 'models.json')
    assert result.returncode == 0, result.stderr
    return profile


def set_policy(profile, auto=('databricks',), explicit=('subscription', 'api', 'local')):
    (profile / 'pi-model-policy.json').write_text(json.dumps({'version': 2, 'auto': auto, 'explicit': explicit}))


def check(machine, *tokens, expected):
    result = launch(machine, *tokens, '-p', 'hello')
    args = invocation(result)['argv']
    assert args == ['--provider', expected[0], '--model', expected[1], '-p', 'hello']
    explanation = launch(machine, 'models', '--explain', *tokens, '--json')
    assert explanation.returncode == 0, explanation.stderr
    data = json.loads(explanation.stdout)
    assert (data['selected']['provider'], data['selected']['model']) == expected
    assert [item for item in data['candidates'] if item['selected']] == [data['selected']]
    return data['candidates']


def test_astra_exp_only_selects_the_tested_subscription(machine, mixed):
    set_policy(mixed)
    (mixed / 'models-store.json').write_text(json.dumps({'openai-codex': {
        'models': [{'id': 'gpt-6.3-astra'}, {'id': 'gpt-6.4-astra'}]}}))
    inv = invocation(launch(machine, 'astra', 'exp', '-p', 'check',
                            env_extra={'OPENAI_API_KEY': 'fixture', 'OPENAI_BASE_URL': 'fixture'}))
    assert inv['argv'] == ['--provider', 'openai', '--model', 'gpt-6.3-astra',
                           '--extension', str(ROOT / 'extensions/_shared/astra-exp.ts'), '-p', 'check']
    assert inv['env']['OPENAI_API_KEY'] is None and inv['env']['OPENAI_BASE_URL'] is None
    assert not (mixed / 'settings.json').exists()
    assert invocation(launch(machine, 'astra', '--', 'exp'))['argv'][-2:] == ['--', 'exp']
    for flag in ('--api', '--default', '--api-key', '--thinking', '--provider', '--model', '--models'):
        assert launch(machine, 'astra', 'exp', flag, 'x').returncode != 0
    set_policy(mixed, explicit=())
    assert launch(machine, 'astra', 'exp').returncode != 0


def test_astra_exp_needs_login_and_catalog(machine, mixed):
    (mixed / 'auth.json').unlink()
    assert '/login openai' in launch(machine, 'astra', 'exp').stderr
    (mixed / 'auth.json').write_text(json.dumps({'openai': {'type': 'api_key'}}))
    assert launch(machine, 'astra', 'exp').returncode != 0
    (mixed / 'auth.json').write_text(json.dumps({'openai': {'type': 'oauth'}}))
    (mixed / 'models-store.json').unlink()
    assert launch(machine, 'astra', 'exp').returncode != 0
    machine['config'].unlink()
    assert launch(machine, 'astra', 'exp').returncode != 0


def test_tier_before_version_and_explicit_routes(machine, mixed):
    options = check(machine, 'astra', expected=('openai', 'gpt-6.3-astra'))
    assert {r['tier'] for r in options} == {'api', 'subscription', 'local', 'databricks'}
    assert 'explicit only' in {r['reason'] for r in options}
    check(machine, 'astra', '--api', expected=('model-gateway', 'gpt-6.5-astra'))
    check(machine, 'astra', '--local', expected=('model-gateway', 'gpt-6.9-astra'))
    check(machine, 'astra', '--databricks', expected=('model-gateway', 'system.ai.gpt-6-4-astra'))
    assert launch(machine, 'astra65').returncode != 0
    assert launch(machine, 'astra99').returncode != 0
    set_policy(mixed)
    check(machine, 'astra', expected=('model-gateway', 'system.ai.gpt-6-4-astra'))
    check(machine, 'astra', '--subscription', expected=('openai', 'gpt-6.3-astra'))
    check(machine, 'astra62', expected=('databricks-direct-openai', 'system.ai.gpt-6-2-astra'))
    assert launch(machine, 'astra63').returncode != 0
    assert launch(machine, 'astra', '--api', '--databricks').returncode != 0
    assert launch(machine, 'astra', '--api', '--model', 'foo').returncode != 0
    assert launch(machine, 'astra', '--api', '--default').returncode != 0
    assert launch(machine, 'astra', '--api', '--', '--subscription').returncode == 0
    assert 'system.ai.gpt-6-4-astra' in launch(machine, 'models', '--explain', 'astra').stdout
    assert 'astra\tmodel-gateway/system.ai.gpt-6-4-astra' in launch(machine, '--launcher-list', upstream=False).stdout


def test_misleading_catalog_aliases_cannot_override_pins_or_tiers(machine, mixed):
    entries = json.loads(machine['aliases'].read_text())
    entries['cloud:system.ai.gpt-6-4-astra']['alias'] = 'astra62'
    entries['cloud:claude-opus-6-7']['provider_model_id'] = 'anthropic/claude-opus-6-7'
    entries['cloud:bad'] = {'alias': 'fable', 'provider_model_id': 'custom-name'}
    entries['unknown-local'] = {'alias': 'hydrogen'}
    machine['aliases'].write_text(json.dumps(entries))
    for name in ['opus', 'fable', 'hydrogen']:
        assert launch(machine, name).returncode != 0
    check(machine, 'opus', '--api', expected=('model-gateway', 'anthropic/claude-opus-6-7'))
    set_policy(mixed)
    check(machine, 'astra62', expected=('databricks-direct-openai', 'system.ai.gpt-6-2-astra'))
    assert launch(machine, 'astra62', '--default').returncode == 0
    assert invocation(launch(machine))['argv'][-1] == 'system.ai.gpt-6-2-astra'


def test_unnamed_direct_pin(machine, mixed):
    set_policy(mixed)
    path = mixed / 'models.json'
    existing = json.loads(path.read_text())
    mid = 'system.ai.gpt-6-4-astra-healthcare'
    provider = 'databricks-direct-openai'
    existing['providers'][provider]['models'].append({'id': mid})
    path.write_text(json.dumps(existing))
    (mixed / 'settings.json').write_text(json.dumps({'defaultProvider': provider, 'defaultModel': mid}))
    assert invocation(launch(machine))['argv'] == ['--provider', provider, '--model', mid]


def test_claude_plan_is_distinct_from_newer_api_and_workspace(machine, mixed):
    from pathlib import Path
    executable = Path(machine['upstream'])
    script = executable.read_text()
    executable.write_text(script.replace(
        'import json, os, sys', "import json, os, sys\nif '--list-models' in sys.argv:\n"
        "    print('claude-bridge claude-opus-5-3')\n    raise SystemExit(0)"))
    (mixed / 'settings.json').write_text(json.dumps({'packages': ['npm:pi-claude-bridge@0.11.0']}))
    check(machine, 'opus', expected=('claude-bridge', 'claude-opus-5-3'))
    set_policy(mixed)
    check(machine, 'opus', expected=('model-gateway', 'system.ai.claude-opus-5-5'))
    check(machine, 'opus', '--subscription', expected=('claude-bridge', 'claude-opus-5-3'))
    check(machine, 'opus', '--api', expected=('model-gateway', 'claude-opus-6-7'))


def test_disabled_and_invalid_policy_are_closed(machine, mixed):
    set_policy(mixed, explicit=())
    for args in [('astra', '--api'), ('astra', '--subscription'), ('carbon', '--api'), ('openai',), ('astra', '--local')]:
        assert launch(machine, *args).returncode != 0
    output = launch(machine, 'models', '--explain', 'astra', '--api', '--json')
    assert output.returncode != 0 and json.loads(output.stdout)['selected'] is None
    assert 'disabled' in output.stdout
    for auto in ([], ['bill'], ['api', 'api'], ['subscription']):
        set_policy(mixed, auto=auto)
        assert launch(machine, 'astra').returncode != 0
    assert launch(machine, '--version').returncode == 0


def test_google_namespace(machine, mixed, tmp_path):
    agy = tmp_path / 'agy'
    agy.write_text('#!/bin/sh\nprintf "gemini-5-carbon-high\\tGemini 5 Carbon (High)\\ngemini-5-neon-low\\tGemini 5 Neon (Low)\\n"\n')
    agy.chmod(0o755)
    with agy.open('a') as out:
        out.write('printf "gemini-4-carbon-high\\tGemini 4 Carbon (High)\\n"\n')
    machine['env']['PI_ANTIGRAVITY_BIN'] = str(agy)
    for alias in ('carbon', 'neon'):
        api = 'gemini-4.1-carbon' if alias == 'carbon' else 'gemini-4-neon'
        check(machine, alias, expected=('model-gateway', api))
        check(machine, 'agy', alias, expected=('antigravity', 'gemini-5-' + alias))
        check(machine, alias, '--subscription', expected=('antigravity', 'gemini-5-' + alias))
    set_policy(mixed)
    check(machine, 'carbon', expected=('model-gateway', 'system.ai.gemini-4-carbon'))
    check(machine, 'neon', expected=('model-gateway', 'databricks-gemini-4-neon'))
    check(machine, 'carbon', '--api', expected=('model-gateway', 'gemini-4.1-carbon'))
    check(machine, 'agy', 'carbon', expected=('antigravity', 'gemini-5-carbon'))
    nested = launch(machine, 'carbon', '--subscription', env_extra={'PI_ANTIGRAVITY_NO_NEST': '1'})
    assert nested.returncode != 0
    assert launch(machine, 'carbon', '--subscription', '--default').returncode != 0


def test_no_plan_fallback_or_prompt_on_missing_google_api(machine, mixed):
    machine['aliases'].write_text(json.dumps({'cloud:other': {'alias': 'test', 'provider_model_id': 'other'}}))
    assert launch(machine, 'carbon').returncode != 0
    assert launch(machine, 'neon').returncode != 0
    assert invocation(launch(machine, '--', 'neon'))['argv'] == ['--', 'neon']


def test_personal_floating_default_and_pin(machine, mixed):
    assert launch(machine, 'astra', '--default').returncode == 0
    store = mixed / 'models-store.json'
    store.write_text(json.dumps({'openai-codex': {'models': [{'id': 'gpt-6.3-astra'}, {'id': 'gpt-6.4-astra'}]}}))
    assert invocation(launch(machine))['argv'] == ['--provider', 'openai', '--model', 'gpt-6.4-astra']
    assert launch(machine, 'astra63', '--default').returncode == 0
    assert 'piSharedDefaultFamily' not in json.loads((mixed / 'settings.json').read_text())
    assert json.loads(launch(machine, 'models', '--json').stdout)['savedDefault']['model'] == 'gpt-6.3-astra'


def test_explicit_order_never_chooses_newer_second_tier(machine, mixed):
    set_policy(mixed, auto=['subscription', 'api'], explicit=['databricks', 'local'])
    check(machine, 'astra', expected=('openai', 'gpt-6.3-astra'))
    check(machine, 'carbon', expected=('model-gateway', 'gemini-4.1-carbon'))
    set_policy(mixed, auto=['api', 'subscription'], explicit=['databricks', 'local'])
    check(machine, 'astra', expected=('model-gateway', 'gpt-6.5-astra'))
