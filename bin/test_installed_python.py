"""Startup coverage for the installed Python entry points, without installing a runtime."""

import importlib.machinery
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import ModuleType

try:
    from bin.conftest import scrub_caller_process_env
except ModuleNotFoundError:
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
    from bin.conftest import scrub_caller_process_env

scrub_caller_process_env()

BIN = Path(__file__).resolve().parent


def load_installer():
    loader = importlib.machinery.SourceFileLoader("loop_pi_install", str(BIN / "loop-pi-install"))
    installer = ModuleType(loader.name)
    installer.__file__ = loader.path
    loader.exec_module(installer)
    return installer


class InstalledPythonTest(unittest.TestCase):
    def test_wrapper_starts_each_payload_without_ambient_python(self):
        installer = load_installer()
        with tempfile.TemporaryDirectory(prefix="loop-pi Python ") as tmp:
            root = Path(tmp)
            staging, prefix = root / "staging", root / "build's prefix"
            (staging / "bin").mkdir(parents=True)
            repo = root / "repo"
            repo.mkdir()
            env = {
                "HOME": str(root),
                "PATH": os.pathsep.join((".", str(repo))),
                "PYTHONHOME": str(repo / "invalid-home"),
                "PYTHONPATH": str(repo),
            }
            for name in ("python3", "python3.15"):
                decoy = repo / name
                decoy.write_text("#!/bin/sh\nexit 87\n")
                decoy.chmod(0o755)
            (repo / "sitecustomize.py").write_text("raise SystemExit(88)\n")
            for name in (*installer.CLI_TOOLS, "loop-state"):
                shutil.copy2(BIN / name, staging / "bin" / name)
            installer.bind_python_tools(staging, prefix, installer.installed_python())
            staging.rename(prefix)
            bins = root / "installed bin"
            bins.mkdir()
            for name in (*installer.CLI_TOOLS, "loop-state"):
                with self.subTest(tool=name):
                    copied = bins / name
                    shutil.copy2(prefix / "bin" / name, copied)
                    result = subprocess.run(
                        [copied, "--help"],
                        check=False,
                        cwd=repo,
                        env=env,
                        capture_output=True,
                        text=True,
                        timeout=10,
                    )
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertTrue(result.stdout.strip(), name)
                    self.assertEqual(
                        (prefix / "libexec" / name).read_bytes(), (BIN / name).read_bytes()
                    )

    def test_failed_or_missing_interpreter_refuses_to_start(self):
        installer = load_installer()
        with tempfile.TemporaryDirectory(prefix="loop-pi Python ") as tmp:
            root = Path(tmp)
            interpreter = root / "unavailable interpreter"
            payload = root / "payload"
            payload.write_text("print('payload started')\n")
            launcher = root / "loop-tool"
            launcher.write_bytes(installer.python_launcher(interpreter, payload))
            launcher.chmod(0o755)
            for present in (False, True):
                with self.subTest(interpreter_present=present):
                    if present:
                        interpreter.write_text(
                            '#!/bin/sh\nif [ "$3" = "-c" ]; then exit 1; fi\necho unexpected-exec\n'
                        )
                        interpreter.chmod(0o755)
                    result = subprocess.run(
                        [launcher],
                        check=False,
                        cwd=root,
                        env={"PATH": ""},
                        capture_output=True,
                        text=True,
                        timeout=10,
                    )
                    self.assertEqual(result.returncode, 78, result.stderr)
                    self.assertIn("trusted Python 3.15 is unavailable", result.stderr)
                    self.assertEqual(result.stdout, "")
