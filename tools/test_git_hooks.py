import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import unittest


HOOKS = Path(__file__).resolve().parent / "git-hooks"


class GitHooksTest(unittest.TestCase):
    def setUp(self):
        scratch = HOOKS.parent.parent / ".scratch"
        scratch.mkdir(exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(dir=scratch)
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name)
        self.repo = self.base / "repo"
        self.repo.mkdir()
        self.bin = self.base / "bin"
        self.bin.mkdir()
        self.log = self.base / "calls"
        self.env = {**os.environ, "PATH": str(self.bin), "HOOK_LOG": str(self.log)}
        for name in ("git", "bash", "dirname", "mkdir", "mktemp", "rm", "cat", "sort"):
            (self.bin / name).symlink_to(shutil.which(name))
        self.git("init", "-b", "main")
        self.git("config", "user.name", "Hook test")
        self.git("config", "user.email", "hook@example.invalid")
        for directory in (".", "sandbox", "mcsdk", "run-viewer", "testbots", "viewer"):
            self.write(f"{directory}/package.json", "{}\n")
            self.write(f"{directory}/bun.lock", "base\n")
        shutil.copytree(HOOKS, self.repo / "tools/git-hooks")
        shutil.copyfile(HOOKS.parent.parent / "ruff.toml", self.repo / "ruff.toml")
        self.commit()
        self.git("config", "core.hooksPath", "tools/git-hooks")

    def run_command(self, *args):
        return subprocess.run(args, cwd=self.repo, env=self.env, text=True,
                              capture_output=True, timeout=10)

    def git(self, *args):
        result = self.run_command("git", *args)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        return result.stdout.strip()

    def write(self, name, text):
        path = self.repo / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)

    def tool(self, name, text):
        path = self.bin / name
        path.write_text("#!/usr/bin/env bash\n" + text)
        path.chmod(0o755)

    def commit(self):
        self.git("add", ".")
        self.git("commit", "-qm", "fixture")

    def calls(self):
        return self.log.read_text().splitlines() if self.log.exists() else []

    def test_merge_installs_once_per_affected_package(self):
        self.tool("bun", 'printf "%s %s\\n" "$PWD" "$*" >> "$HOOK_LOG"\n')
        self.git("checkout", "-b", "dependency")
        self.write("sandbox/bun.lock", "new\n")
        self.write("sandbox/package.json", '{"new": true}\n')
        self.write("mcsdk/package.json", '{"new": true}\n')
        self.write("run-viewer/bun.lock", "new\n")
        self.commit()
        self.git("checkout", "main")
        self.log.unlink()
        self.git("merge", "--no-ff", "dependency", "-m", "merge dependency")
        self.assertEqual(self.calls(), [f"{self.repo}/sandbox install", f"{self.repo}/mcsdk install", f"{self.repo}/run-viewer install"])

    def test_merge_installs_testbots_and_viewer(self):
        self.tool("bun", 'printf "%s %s\\n" "$PWD" "$*" >> "$HOOK_LOG"\n')
        self.git("checkout", "-b", "dependency")
        self.write("testbots/bun.lock", "new\n")
        self.write("viewer/bun.lock", "new\n")
        self.commit()
        self.git("checkout", "main")
        self.log.unlink()
        self.git("merge", "--no-ff", "dependency", "-m", "merge dependency")
        self.assertEqual(self.calls(), [f"{self.repo}/testbots install", f"{self.repo}/viewer install"])

    def test_checkout_ignores_file_checkouts_and_unrelated_changes(self):
        self.tool("bun", 'printf "install\\n" >> "$HOOK_LOG"\n')
        self.git("checkout", "-b", "dependency")
        self.write("bun.lock", "new\n")
        self.commit()
        self.assertEqual(self.calls(), [])
        self.git("checkout", "main")
        self.assertEqual(self.calls(), ["install"])
        self.git("checkout", "dependency", "--", "bun.lock")
        self.assertEqual(self.calls(), ["install"])

    def test_nix_fallback_and_install_failure_do_not_fail_checkout(self):
        self.tool("nix", 'printf "%s\\n" "$*" >> "$HOOK_LOG"\nexit 1\n')
        self.git("checkout", "-b", "dependency")
        self.write("bun.lock", "new\n")
        self.commit()
        result = self.run_command("git", "checkout", "main")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("install failed", result.stderr)
        self.assertEqual(self.calls(), [f"develop {self.repo} -c bun install --cwd {self.repo}/."])

    def test_missing_install_tools_do_not_fail_checkout(self):
        self.git("checkout", "-b", "dependency")
        self.write("bun.lock", "new\n")
        self.commit()
        result = self.run_command("git", "checkout", "main")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Bun and Nix unavailable", result.stderr)

    def test_pre_commit_checks_index_and_skips_deleted_and_unstaged_files(self):
        self.tool("oxlint", 'shift 2\nfor file in "$@"; do printf "%s\\n" "${file##*/}" >> "$HOOK_LOG"; cat "$file" >> "$HOOK_LOG"; done\n')
        self.write("space name.ts", "staged\n")
        self.write("deleted.ts", "old\n")
        self.commit()
        self.log.unlink()
        self.write("space name.ts", "index\n")
        self.git("add", "space name.ts")
        self.write("space name.ts", "unstaged\n")
        self.git("rm", "deleted.ts")
        self.write("unstaged.ts", "ignored\n")
        started = time.monotonic()
        self.git("commit", "-qm", "staged only")
        self.assertLess(time.monotonic() - started, 5)
        self.assertEqual(self.calls(), ["space name.ts", "index"])

    def test_pre_commit_blocks_staged_whitespace_and_lint_errors(self):
        self.write("bad.ts", "bad  \n")
        self.git("add", "bad.ts")
        self.assertNotEqual(self.run_command("git", "commit", "-qm", "bad whitespace").returncode, 0)
        self.write("bad.ts", "bad\n")
        self.git("add", "bad.ts")
        self.tool("oxlint", "exit 1\n")
        self.assertNotEqual(self.run_command("git", "commit", "-qm", "bad lint").returncode, 0)

    def test_type_check_runs_once_per_package_with_staged_sources(self):
        self.tool("bun", 'printf "%s %s\\n" "${PWD##*/}" "$*" >> "$HOOK_LOG"\n')
        for name in ("sandbox/a.ts", "sandbox/b.ts", "mcsdk/src/c.ts", "viewer/App.svelte",
                     "testbots/d.ts", "run-viewer/README.md", "liveeval/e.ts"):
            self.write(name, "x\n")
            self.git("add", name)
        self.git("commit", "-qm", "sources")
        self.assertEqual(self.calls(), ["sandbox run check", "testbots run check", "viewer run check"])

    def test_type_check_skips_unrelated_changes_and_blocks_failures(self):
        self.tool("bun", 'printf "%s\\n" "$*" >> "$HOOK_LOG"\nexit 1\n')
        self.write("sandbox/notes.md", "x\n")
        self.write("viewer/server/a.py", "x\n")
        self.git("add", ".")
        self.git("commit", "-qm", "no sources")
        self.assertEqual(self.calls(), [])
        self.write("run-viewer/src/a.ts", "x\n")
        self.git("add", ".")
        self.assertNotEqual(self.run_command("git", "commit", "-qm", "broken types").returncode, 0)

    def test_missing_bun_skips_type_check(self):
        self.write("sandbox/a.ts", "x\n")
        self.git("add", ".")
        result = self.run_command("git", "commit", "-qm", "no bun")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Bun unavailable", result.stderr)

    def test_python_checks_staged_contents_only(self):
        ruff = shutil.which("ruff")
        if not ruff:
            self.skipTest("Ruff not on PATH; run inside nix develop")
        (self.bin / "ruff").symlink_to(ruff)
        self.write("tools/space name.py", "print(undefined_name)\n")
        self.git("add", "tools/space name.py")
        self.write("tools/space name.py", "print('valid working tree')\n")
        result = self.run_command("git", "commit", "-qm", "bad Python")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("F821", result.stdout + result.stderr)
        self.git("add", "tools/space name.py")
        self.write("tools/space name.py", "print(undefined_name)\n")
        started = time.monotonic()
        self.git("commit", "-qm", "valid staged Python")
        self.assertLess(time.monotonic() - started, 5)

    def test_shell_checks_staged_contents_only(self):
        shellcheck = shutil.which("shellcheck")
        if not shellcheck:
            self.skipTest("ShellCheck not on PATH; run inside nix develop")
        (self.bin / "shellcheck").symlink_to(shellcheck)
        self.write("tools/space name.sh", "#!/bin/bash\nif true; then\n")
        self.git("add", "tools/space name.sh")
        self.write("tools/space name.sh", "#!/bin/bash\necho valid\n")
        result = self.run_command("git", "commit", "-qm", "bad shell")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("SC", result.stdout + result.stderr)
        self.git("add", "tools/space name.sh")
        self.write("tools/space name.sh", "#!/bin/bash\nif true; then\n")
        started = time.monotonic()
        self.git("commit", "-qm", "valid staged shell")
        self.assertLess(time.monotonic() - started, 5)

    def test_nix_resolves_python_linter_once(self):
        self.tool("nix", 'printf "%s\\n" "$*" >> "$HOOK_LOG"\nprintf "%s\\n" "$PWD/ruff-stub"\n')
        self.write("ruff-stub", "#!/usr/bin/env bash\nexit 0\n")
        (self.repo / "ruff-stub").chmod(0o755)
        self.write("tools/a.py", "print(1)\n")
        self.write("tools/b.py", "print(2)\n")
        self.git("add", "tools/a.py", "tools/b.py")
        self.git("commit", "-qm", "Nix lint")
        self.assertEqual(len(self.calls()), 1)
        self.assertIn("develop", self.calls()[0])

    def test_missing_linter_is_reported_and_fast(self):
        self.write("good.ts", "fine\n")
        self.git("add", "good.ts")
        started = time.monotonic()
        result = self.run_command("git", "commit", "-qm", "no lint installed")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Oxlint unavailable", result.stderr)
        self.assertLess(time.monotonic() - started, 5)


if __name__ == "__main__":
    unittest.main()
