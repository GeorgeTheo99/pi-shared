"""Real-SDK failure probes plus isolated generated-profile wiring tests."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

import pytest

ROOT = Path(__file__).resolve().parents[1]
PROBE = ROOT / "bin/pi-profile-check"


def invoke(tmp_path, *, code=None, settings=None, args=(), env_extra=None):
    home = tmp_path / "home"
    agent = home / ".pi/agent"
    agent.mkdir(parents=True, exist_ok=True)
    extension = tmp_path / "extension.ts"
    extension.write_text(code or "export default function () {}")
    (agent / "settings.json").write_text(json.dumps(settings or {"extensions": [str(extension)]}))
    env = {**os.environ, "HOME": str(home), "PI_OFFLINE": "1"}
    if env_extra:
        env.update(env_extra)
    return subprocess.run([str(PROBE), "--agent-dir", str(agent), *args], env=env,
                          capture_output=True, text=True, timeout=90)


@pytest.mark.skipif(not shutil.which("pi") or not shutil.which("node"), reason="requires installed Pi SDK + Node")
def test_real_sdk_accepts_healthy_extension_and_rejects_throw(tmp_path):
    good = invoke(tmp_path)
    assert good.returncode == 0, good.stderr
    assert "1 extensions imported" in good.stdout
    bad = invoke(tmp_path, code='export default function () { throw new Error("PROBE_BROKEN"); }')
    assert bad.returncode == 1
    assert "PROBE_BROKEN" in bad.stderr


@pytest.mark.skipif(not shutil.which("pi") or not shutil.which("node"), reason="requires installed Pi SDK + Node")
def test_required_package_not_loaded_is_failure(tmp_path):
    package = tmp_path / "required-package"
    package.mkdir()
    result = invoke(tmp_path, args=["--expect-package", str(package)])
    assert result.returncode == 1
    assert "No extensions loaded from required package" in result.stderr


def test_missing_models_never_passes(tmp_path):
    result = invoke(tmp_path, args=["--require-models"])
    assert result.returncode == 1
    assert "Missing model catalog" in result.stderr


@pytest.mark.skipif(not shutil.which("node"), reason="requires Node")
@pytest.mark.parametrize("module, message", [
    ("process.exit(42);", "exited 42 without"),
    ("process.exit(0);", "exited 0 without"),
    ("await new Promise(() => setInterval(() => {}, 1000));", "timed out"),
])
def test_bad_process_or_timeout_cannot_fake_readiness(tmp_path, module, message):
    sdk = tmp_path / "sdk"
    sdk.mkdir()
    (sdk / "package.json").write_text(json.dumps({"name": "@earendil-works/pi-coding-agent", "main": "index.mjs"}))
    (sdk / "index.mjs").write_text(module)
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    pi = bin_dir / "pi"
    pi.write_text("#!/bin/sh\nexit 0\n")
    pi.chmod(0o755)
    result = invoke(tmp_path, args=["--timeout", "1"], env_extra={
        "PI_INSTALL_DIR": str(sdk), "PATH": str(bin_dir) + os.pathsep + os.environ["PATH"]})
    assert result.returncode == 1
    assert message in result.stderr


def test_installer_wires_unified_profile_without_user_bin_on_path(tmp_path):
    home = tmp_path / "home"
    home.mkdir()
    overlay = tmp_path / "overlay"
    overlay.mkdir()
    (overlay / "package.json").write_text(json.dumps({"name": "overlay", "pi": {"extensions": ["./extensions"]}}))
    aliases = tmp_path / "aliases.json"
    aliases.write_text(json.dumps({"cloud:test": {"alias": "test", "name": "test", "provider": "cloud", "provider_model_id": "test"}}))
    paths = [str(Path(shutil.which("python3")).parent), "/usr/bin", "/bin"]
    env = {**os.environ, "HOME": str(home), "PATH": os.pathsep.join(paths)}
    args = [str(ROOT / "bin/pi-shared-install"), "--no-deps", "--no-agy", "--aliases", str(aliases), "--overlay", str(overlay)]
    profile = home / ".pi/agent"
    snapshots = []
    for _ in range(2):
        result = subprocess.run(args, env=env, capture_output=True, text=True, timeout=30)
        assert result.returncode == 0, result.stderr
        snapshots.append(tuple((profile / name).read_bytes() for name in ("settings.json", "models.json")))
    assert snapshots[0] == snapshots[1]
    settings = json.loads((profile / "settings.json").read_text())
    packages = [(profile / value).resolve() for value in settings["packages"]]
    assert packages == [ROOT.resolve(), overlay.resolve()]
    assert (profile / "AGENTS.md").is_symlink()
    assert "model-gateway" in json.loads((profile / "models.json").read_text())["providers"]
    # One profile only: no split gateway profile and no generated zsh launcher.
    assert not (home / ".pi-omlx").exists()
    assert not (home / ".pi/generated").exists()
    config = json.loads((home / ".pi/launcher.json").read_text())
    assert "--pi-agent-dir" not in config["generation"]["args"]
    assert config["generation"]["args"][config["generation"]["args"].index("--models-out") + 1] == str((profile / "models.json").resolve())
    check = subprocess.run([sys.executable, str(ROOT / "bin/pi-launch"), "--launcher-check"],
                           env={**env, "PI_LAUNCHER_CONFIG": str(home / ".pi/launcher.json")},
                           capture_output=True, text=True, timeout=30)
    assert check.returncode == 0, check.stderr
    assert snapshots[1] == tuple((profile / name).read_bytes() for name in ("settings.json", "models.json"))


def _stub_sdk(sdk: Path) -> None:
    sdk.mkdir()
    (sdk / "package.json").write_text(json.dumps({"name": "@earendil-works/pi-coding-agent", "main": "index.mjs"}))
    (sdk / "index.mjs").write_text('''
export const SettingsManager = { create: () => ({drainErrors: () => []}) };
export class DefaultResourceLoader {
  async reload() {}
  getExtensions() { return {errors: [], extensions: []}; }
}
''')


@pytest.mark.skipif(not shutil.which("node"), reason="requires Node")
@pytest.mark.parametrize("via", ["sibling", "env"])
def test_sdk_discovery_follows_pi_upstream_not_the_shared_launcher(tmp_path, via):
    # Packaging wires `pi` to the shared launcher; the stock SDK is reached via a
    # sibling `pi-upstream` symlink (→ cli.js) or PI_UPSTREAM_BIN, never by
    # walking up from the launcher (which lands in pi-shared, not the SDK).
    sdk = tmp_path / "sdk"
    _stub_sdk(sdk)
    cli = sdk / "index.mjs"
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    (bin_dir / "node").symlink_to(Path(shutil.which("node")).resolve())
    (bin_dir / "python3").symlink_to(Path(shutil.which("python3")).resolve())
    # `pi` resolves to the real shared launcher; walking up from it must fail.
    (bin_dir / "pi").symlink_to((ROOT / "bin/pi-launch").resolve())
    env_extra = {"PATH": str(bin_dir) + ":/usr/bin:/bin"}
    if via == "sibling":
        (bin_dir / "pi-upstream").symlink_to(cli)
    else:
        env_extra["PI_UPSTREAM_BIN"] = str(cli)
    result = invoke(tmp_path, env_extra=env_extra)
    assert result.returncode == 0, result.stderr


@pytest.mark.skipif(not shutil.which("node"), reason="requires Node")
def test_explicit_sdk_directory_does_not_require_pi_executable(tmp_path):
    sdk = tmp_path / "sdk"
    _stub_sdk(sdk)
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    (bin_dir / "node").symlink_to(Path(shutil.which("node")).resolve())
    (bin_dir / "python3").symlink_to(Path(shutil.which("python3")).resolve())
    result = invoke(tmp_path, env_extra={"PI_INSTALL_DIR": str(sdk), "PATH": str(bin_dir) + ":/usr/bin:/bin"})
    assert result.returncode == 0, result.stderr
