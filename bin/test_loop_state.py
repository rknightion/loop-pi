"""Tests for loop-state. Stdlib unittest, runnable as `python3 -m unittest bin.test_loop_state`
from the repo root. Every test drives the CLI as a subprocess against a scratch repo."""

import json
import os
import subprocess
import sys
import tempfile
import unittest
from typing import ClassVar, cast

try:
    from bin.conftest import hermetic_env, scrub_caller_process_env
except ModuleNotFoundError:
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    from bin.conftest import hermetic_env, scrub_caller_process_env

scrub_caller_process_env()

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "loop-state")

OPEN = [
    "open",
    "charter_sha256=" + "a" * 64,
    "tier=routine",
    "root=llm",
    "root_model=m",
    'first_wave=["T1","T2"]',
]


def legacy_audit(lanes):
    return {
        "by_tier": {
            tier: {"lanes": len(lanes) if tier == "unknown" else 0, "reviews": 0}
            for tier in ("routine", "guarded", "unknown")
        },
        "audit_lanes": [
            {
                "lane": lane,
                "run": run,
                "tasks": tasks,
                "tier": "unknown",
                "surface": None,
                "kind": None,
            }
            for lane, run, tasks in lanes
        ],
    }


def load_cli():
    """bin/loop-state as a module, to render digest detail levels a small log never reaches."""
    import importlib.machinery
    import importlib.util

    loader = importlib.machinery.SourceFileLoader("loop_state_cli", SCRIPT)
    # SourceFileLoader works here, but its stub does not match LoaderProtocol.
    spec = importlib.util.spec_from_loader("loop_state_cli", loader)  # ty: ignore[invalid-argument-type]
    # The explicit source loader has a filename, so spec_from_loader returns a spec.
    mod = importlib.util.module_from_spec(cast(importlib.machinery.ModuleSpec, spec))
    loader.exec_module(mod)
    return mod


def run(*args, stdin=None, env=None):
    base = hermetic_env(**(env or {}))
    return subprocess.run(
        [sys.executable, SCRIPT, *args],
        input=stdin,
        capture_output=True,
        text=True,
        timeout=60,
        env=base,
        check=False,
    )


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.repo = os.path.realpath(self.tmp.name)
        os.makedirs(os.path.join(self.repo, "codex"))
        self.log = os.path.join(self.repo, "codex", "state-x-loop1.jsonl")

    def append(self, *args, ok=True, **kw):
        r = run("append", self.log, *args, **kw)
        if ok:
            self.assertEqual(r.returncode, 0, r.stderr)
        return r

    def events(self):
        with open(self.log, encoding="utf-8") as fh:
            return [json.loads(line) for line in fh if line.strip()]

    def seed(self):
        self.append(*OPEN)
        self.append("admit", "task=T1", "source=first-wave", 'owned=["a/**"]', "accept=ok")
        self.append("admit", "task=T2", "source=loop-created", "owned=b.txt", "accept=ok")


class CandidateReturnTests(Base):
    def test_candidate_is_recorded_but_not_readmitted_or_treated_as_landed(self):
        self.seed()
        self.append("dispatch", "lane=L1", "task=T1", "agent=worker", "run=r1", "base=b")
        self.append("return", "lane=L1", "run=r1", "status=candidate", "landed=false", "exit=null")
        self.assertEqual(self.events()[-1]["status"], "candidate")
        self.assertEqual(run("check", self.log).returncode, 0)
        self.assertIn(
            "T1: returned status=candidate lane=L1 run=r1", run("digest", self.log).stdout
        )
        self.assertNotIn("T1", json.loads(run("digest", self.log, "--json").stdout)["admissible"])

    def test_reviewer_return_records_verdict_separately_from_complete_status(self):
        self.seed()
        self.append(
            "dispatch", "lane=R1", "task=T1", "agent=reviewer", "kind=review", "run=r1", "base=b"
        )
        self.append("return", "lane=R1", "run=r1", "status=complete", "verdict=FAIL", "exit=1")
        row = self.events()[-1]
        self.assertEqual((row["status"], row["verdict"]), ("complete", "FAIL"))
        self.assertEqual(run("check", self.log).returncode, 0)
        bad = self.append(
            "return", "lane=R1", "run=r2", "status=complete", "verdict=MAYBE", ok=False
        )
        self.assertEqual(bad.returncode, 2)

    def test_digest_shows_reviewer_verdict_until_the_next_dispatch(self):
        self.seed()
        review = ("dispatch", "task=T1", "agent=reviewer", "kind=review", "base=b")
        self.append(*review, "lane=R1", "run=r1")
        self.append("return", "lane=R1", "run=r1", "status=complete", "verdict=FAIL", "exit=1")
        self.append("dispatch", "lane=L2", "task=T2", "agent=worker", "run=r2", "base=b")
        self.append("return", "lane=L2", "run=r2", "status=complete")
        digest = run("digest", self.log).stdout
        self.assertIn("- T1: returned status=complete verdict=FAIL lane=R1 run=r1\n", digest)
        self.assertIn("- T2: returned status=complete lane=L2 run=r2\n", digest)
        mod = load_cli()
        for level in (1, 2):
            compact = mod.render_digest(mod.fold(self.log), [], level)
            self.assertIn("- T1 returned:complete:FAIL\n", compact)
            self.assertIn("- T2 returned:complete\n", compact)
        self.append(*review, "lane=R1", "run=r3")
        self.append("return", "lane=R1", "run=r3", "status=complete")
        self.assertIn(
            "- T1: returned status=complete lane=R1 run=r3\n", run("digest", self.log).stdout
        )


class TierSurfaceTests(Base):
    def test_malformed_constituent_does_not_break_tolerant_digest(self):
        self.append(*OPEN)
        with open(self.log, "a", encoding="utf-8") as fh:
            fh.write(
                json.dumps({"ev": "dispatch", "task": "T1", "run": "r1", "tasks": [["T1"]]}) + "\n"
            )
        result = run("digest", self.log, "--json")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["by_tier"]["unknown"]["lanes"], 1)

    def test_tier_surface_audit_and_legacy(self):
        self.append(*OPEN)
        self.append(
            "admit",
            "task=T1",
            "source=first-wave",
            'owned=["src/auth/**"]',
            "accept=ok",
            "tier=guarded",
            'surfaces=["**/auth/**"]',
        )
        self.append(
            "admit", "task=T2", "source=first-wave", "owned=b.ts", "accept=ok", "tier=routine"
        )
        self.append(
            "dispatch",
            "lane=L1",
            "task=T1",
            "agent=worker",
            "run=r1",
            "base=abc",
            "surface=**/auth/**",
        )
        self.append(
            "return",
            "lane=L1",
            "run=r1",
            "status=complete",
            'coderabbit={"ran":true,"major":0,"unreviewed":0}',
        )
        self.append("dispatch", "lane=L2", "task=T2", "agent=worker", "run=r2", "base=abc")
        self.append(
            "dispatch",
            "lane=L3",
            "task=T1,T2",
            'tasks=["T1","T2"]',
            "agent=reviewer",
            "run=r3",
            "base=abc",
            "kind=review",
        )
        self.append("dispatch", "lane=L4", "task=old", "agent=reviewer", "run=r4", "base=abc")
        self.assertEqual(run("check", self.log).returncode, 0)
        summary = json.loads(run("digest", self.log, "--json").stdout)
        self.assertEqual(summary["by_tier"]["guarded"]["lanes"], 2)
        self.assertEqual(summary["by_tier"]["guarded"]["reviews"], 1)
        self.assertNotIn("coderabbit", summary["by_tier"]["guarded"])
        self.assertTrue(all("coderabbit" not in lane for lane in summary["audit_lanes"]))
        self.assertEqual(summary["by_tier"]["routine"]["lanes"], 1)
        self.assertEqual(summary["by_tier"]["unknown"]["lanes"], 1)
        self.assertEqual(summary["by_tier"]["unknown"]["reviews"], 0)
        self.assertEqual(summary["audit_lanes"][2]["tasks"], ["T1", "T2"])
        digest = run("digest", self.log).stdout
        self.assertIn("guarded: lanes 2 reviews 1\n", digest)
        self.assertNotIn("coderabbit", digest)
        self.assertEqual(self.events()[1]["surfaces"], ["**/auth/**"])
        self.assertEqual(self.events()[3]["surface"], "**/auth/**")


class MissingTelemetryWarningTests(Base):
    """Warn mode: a missing admit tier is accepted but named on stderr."""

    def test_admit_without_tier_is_accepted_with_a_warning_naming_the_field(self):
        self.append(*OPEN)
        r = self.append("admit", "task=T1", "source=first-wave", "owned=a.txt", "accept=ok")
        self.assertEqual(self.events()[-1]["task"], "T1")
        self.assertIn("warning", r.stderr)
        self.assertIn("admit T1 has no tier", r.stderr)
        quiet = self.append(
            "admit", "task=T2", "source=first-wave", "owned=b.txt", "accept=ok", "tier=routine"
        )
        self.assertEqual(quiet.stderr, "")

    def test_no_warning_for_a_dispatch_with_or_without_a_surface(self):
        self.append(*OPEN)
        self.append(
            "admit", "task=T1", "source=first-wave", "owned=a.txt", "accept=ok", "tier=guarded"
        )
        quiet = [
            self.append(
                "dispatch",
                "lane=L1",
                "task=T1",
                "agent=senior",
                "run=r1",
                "base=b",
                "surface=deploy:x",
            ),
            self.append("dispatch", "lane=L2", "task=T1", "agent=worker", "run=r2", "base=b"),
            self.append(
                "dispatch",
                "lane=L3",
                "task=T1",
                "agent=reviewer",
                "run=r3",
                "base=b",
                "kind=review",
            ),
        ]
        self.assertEqual([r.stderr for r in quiet], ["", "", ""])
        self.assertEqual(run("check", self.log).returncode, 0)


class ResumeIdentityTests(Base):
    def test_stale_landed_claim_constrains_only_its_original_task(self):
        self.seed()
        self.append("dispatch", "lane=L1", "task=T1", "agent=worker", "run=original", "base=b")
        self.append("return", "lane=L1", "run=original", "status=partial", "landed=false")
        self.append("dispatch", "lane=L1", "task=T1", "agent=worker", "run=revived", "base=b")
        self.append(
            "return", "lane=L1", "run=original", "status=partial", "landed=true", "sha=pushed"
        )
        self.assertIn("T1: dispatched lane=L1 run=revived", run("digest", self.log).stdout)
        self.assertEqual(json.loads(run("digest", self.log, "--json").stdout)["live_lanes"], 1)
        self.append("return", "lane=L1", "run=revived", "status=failed", "landed=false")
        self.assertNotIn("T1", json.loads(run("digest", self.log, "--json").stdout)["admissible"])
        self.append("dispatch", "lane=L1", "task=T2", "agent=worker", "run=other", "base=b")
        self.append(
            "return", "lane=L1", "run=original", "status=failed", "landed=true", "sha=pushed"
        )
        self.append("return", "lane=L1", "run=other", "status=failed", "landed=false")
        self.assertIn("T2", json.loads(run("digest", self.log, "--json").stdout)["admissible"])

    def test_unlinked_overlapping_failure_cannot_be_hidden_in_either_return_order(self):
        for original_first in (False, True):
            with self.subTest(original_first=original_first):
                log = self.log + str(original_first)
                for run_id in ("original", "revived"):
                    self.assertEqual(
                        run(
                            "append",
                            log,
                            "dispatch",
                            "lane=L1",
                            "task=T1",
                            "agent=worker",
                            "run=" + run_id,
                            "base=b",
                        ).returncode,
                        0,
                    )
                returns = [("original", "failed"), ("revived", "complete")]
                if not original_first:
                    returns.reverse()
                for run_id, status in returns:
                    self.assertEqual(
                        run(
                            "append", log, "return", "lane=L1", "run=" + run_id, "status=" + status
                        ).returncode,
                        0,
                    )
                self.assertIn("T1: returned status=failed", run("digest", log).stdout)
                summary = json.loads(run("digest", log, "--json").stdout)
                self.assertEqual(summary["live_lanes"], 0)
                self.assertIn(
                    "T1", summary["admissible"], "failed work must not induce drained closeout"
                )

    def test_linked_recovery_is_live_but_never_replaces_the_work_outcome(self):
        self.seed()
        self.append("dispatch", "lane=L1", "task=T1", "agent=worker", "run=original", "base=b")
        self.append(
            "dispatch",
            "lane=L1",
            "task=T1",
            "agent=worker",
            "run=revived",
            "base=b",
            "recovery_of=original",
        )
        self.assertIn("T1: dispatched lane=L1 run=original", run("digest", self.log).stdout)
        self.append("return", "lane=L1", "run=original", "status=failed")
        summary = json.loads(run("digest", self.log, "--json").stdout)
        self.assertEqual(summary["live_lanes"], 1)
        self.assertNotIn("T1", summary["admissible"], "recovery still owns a live lifecycle")
        self.append("return", "lane=L1", "run=revived", "status=complete", "landed=false")
        self.assertIn(
            "T1: returned status=failed lane=L1 run=original", run("digest", self.log).stdout
        )
        summary = json.loads(run("digest", self.log, "--json").stdout)
        self.assertEqual(summary["live_lanes"], 0)
        self.assertIn("T1", summary["admissible"])
        self.assertEqual(run("check", self.log).returncode, 0)

    def test_earlier_review_return_cannot_overwrite_a_live_resume(self):
        self.seed()
        self.append(
            "dispatch",
            "lane=L1",
            "task=T1",
            "agent=reviewer",
            "run=original",
            "base=b",
            "kind=review",
        )
        self.append("return", "lane=L1", "run=original", "status=complete")
        self.append(
            "dispatch",
            "lane=L1",
            "task=T1",
            "agent=reviewer",
            "run=revived",
            "base=b",
            "kind=review",
        )
        self.append("return", "lane=L1", "run=original", "status=failed")
        digest = run("digest", self.log)
        self.assertEqual(digest.returncode, 0, digest.stderr)
        self.assertIn("## Live lanes (1)", digest.stdout)
        self.assertIn("T1: dispatched lane=L1 run=revived", digest.stdout)
        self.assertNotIn("T1: returned", digest.stdout)
        self.append("return", "lane=L1", "run=revived", "status=partial")
        self.append("return", "lane=L1", "run=original", "status=complete")
        digest = run("digest", self.log)
        self.assertIn("## Live lanes (0)", digest.stdout)
        self.assertIn("T1: returned status=partial", digest.stdout)
        self.assertEqual(run("check", self.log).returncode, 0)

    def test_lane_reuse_does_not_attribute_an_old_return_to_a_new_task(self):
        self.seed()
        self.append("dispatch", "lane=L1", "task=T1", "agent=reviewer", "run=original", "base=b")
        self.append("return", "lane=L1", "run=original", "status=complete")
        self.append("dispatch", "lane=L1", "task=T2", "agent=reviewer", "run=revived", "base=b")
        self.append("return", "lane=L1", "run=original", "status=failed")
        digest = run("digest", self.log)
        self.assertIn("T2: dispatched lane=L1 run=revived", digest.stdout)
        self.assertIn("## Live lanes (1)", digest.stdout)


class ValidationTests(Base):
    def reject(self, *args, needle):
        before = self.events() if os.path.exists(self.log) else []
        r = self.append(*args, ok=False)
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertIn(needle, r.stderr)
        after = self.events() if os.path.exists(self.log) else []
        self.assertEqual(after, before, "a rejected event must not be written")

    def test_valid_event_of_every_type(self):
        self.seed()
        self.append(
            "dispatch", "lane=L1", "task=T1", "agent=worker", "run=r1", "base=abc", "model=m"
        )
        self.append(
            "return",
            "lane=L1",
            "run=r1",
            "status=partial",
            "sha=null",
            "landed=false",
            "exit=null",
            'questions=["why?"]',
        )
        self.append("accept", "task=T1", "accepted=false", "reason=needs work")
        self.append(
            "park", "task=T1", "reason=waiting", "needs=owner", "until=2026-10-04T00:00:00Z"
        )
        self.append("land", "task=T2", "sha=abc", "gate=just check", "mode=after-green", "ci=123")
        self.append("revert", "sha=abc", "reverted_by=def", "reason=ci-red", "task=T2")
        self.append("judgement", "text=fine", "task=T1")
        self.append("close", "reason=nothing-admissible")
        self.assertEqual([e["seq"] for e in self.events()], list(range(1, 12)))
        self.assertEqual(sum(1 for _ in self.events()), 11)

    def test_open_tier_is_optional(self):
        self.append(*OPEN[:2], *OPEN[3:])
        self.assertNotIn("tier", self.events()[0])
        self.assertEqual(run("check", self.log).returncode, 0)
        self.assertIn("charter " + "a" * 64 + ", root llm (m)", run("digest", self.log).stdout)

    def test_retired_names_are_refused(self):
        self.reject(
            "open",
            "goal_sha256=" + "a" * 64,
            "root=llm",
            "root_model=m",
            "first_wave=T1",
            needle="unknown field goal_sha256",
        )
        self.reject(
            "open",
            "charter_sha256=x",
            "root=llm",
            "root_model=m",
            "envelope=T1",
            needle="unknown field envelope",
        )
        self.reject(
            "open",
            "charter_sha256=x",
            "root=dispatcher",
            "root_model=m",
            "first_wave=T1",
            needle="root must be one of llm",
        )
        self.reject("gate", "scope=lane", "sha=a", "cmd=c", "exit=0", needle="ev must be one of")
        self.reject(
            "dispatch",
            "lane=L",
            "task=T",
            "agent=a",
            "run=r",
            "base=b",
            "kind=gate",
            needle="kind must be one of work|review",
        )
        self.reject(
            "close",
            "reason=budget",
            "--by",
            "dispatcher",
            needle="by must be one of root|ext|daemon",
        )

    def test_missing_required_field(self):
        self.reject(
            "admit",
            "task=T1",
            "source=first-wave",
            "owned=x",
            needle="missing required field accept",
        )

    def test_enum_violations(self):
        self.reject(*OPEN[:2], "tier=sloppy", *OPEN[3:], needle="tier must be one of")
        self.reject("park", "task=T", "reason=r", "needs=whenever", needle="needs must be one of")
        self.reject(
            "revert", "sha=a", "reverted_by=b", "reason=because", needle="reason must be one of"
        )
        self.reject("close", "reason=bored", needle="reason must be one of")
        self.reject("return", "lane=L", "run=r", "status=done", needle="status must be one of")

    def test_type_violations(self):
        self.reject(
            "return",
            "lane=L",
            "run=r",
            "status=partial",
            "exit=zero",
            needle="exit must be an integer",
        )
        self.reject(
            "accept",
            "task=T",
            "accepted=maybe",
            "reason=r",
            needle="accepted must be true or false",
        )
        self.reject(*OPEN[:5], "first_wave=[1,2]", needle="first_wave must be a list of strings")

    def test_retired_coderabbit_field_is_tolerated_and_ignored(self):
        # Older roots and logs still carry a CodeRabbit result on `return`; accept any shape, use none.
        self.seed()
        for value in ('{"ran":true,"major":0,"unreviewed":0}', "{}", "null", "skipped"):
            self.append(
                "return", "lane=L", "run=r-" + value[:2], "status=complete", "coderabbit=" + value
            )
        self.assertEqual(run("check", self.log).returncode, 0)
        self.assertNotIn("coderabbit", run("digest", self.log).stdout)

    def test_unknown_field_and_reserved_fields(self):
        self.reject("close", "reason=budget", "colour=red", needle="unknown field colour")
        self.reject("close", "reason=budget", "seq=9", needle="seq is set by loop-state")
        self.reject("close", "reason=budget", "ts=now", needle="ts is set by loop-state")

    def test_numeric_looking_strings_stay_strings(self):
        self.append("dispatch", "lane=1", "task=2", "agent=a", "run=123456", "base=1234567")
        e = self.events()[0]
        self.assertEqual(
            (e["lane"], e["task"], e["run"], e["base"]), ("1", "2", "123456", "1234567")
        )

    def test_judgement_limit(self):
        self.append("judgement", "text=" + "x" * 4096)
        self.reject("judgement", "text=" + "x" * 4097, needle="over 4096 bytes")

    def test_unknown_field_error_lists_the_allowed_fields(self):
        r = self.append("close", "reason=budget", "colour=red", ok=False)
        self.assertIn("allowed fields: reason", r.stderr)
        r = self.append(
            "land", "task=T", "sha=a", "gate=g", "mode=after-green", "colour=red", ok=False
        )
        for field in ("task", "sha", "gate", "mode", "lane", "ci"):
            self.assertIn(field, r.stderr.split("allowed fields:")[1])

    def test_string_list_accepts_a_comma_separated_string(self):
        self.append(*OPEN[:5], "first_wave=T1, T2,T3")
        self.assertEqual(self.events()[0]["first_wave"], ["T1", "T2", "T3"])
        self.append("return", "lane=L", "run=r", "status=partial", "questions=why?")
        self.assertEqual(self.events()[1]["questions"], ["why?"])
        self.append("return", "lane=L2", "run=r2", "status=partial", 'questions=["a,b","c"]')
        self.assertEqual(self.events()[2]["questions"], ["a,b", "c"])

    def test_bad_ev_and_bad_kv(self):
        self.reject("nope", needle="ev must be one of")
        self.reject("close", "reason", needle="expected k=v")

    def test_framing_fields_set_by_tool(self):
        self.append(*OPEN, "--by", "ext")
        e = self.events()[0]
        self.assertEqual((e["v"], e["seq"], e["by"], e["ev"]), (1, 1, "ext", "open"))
        self.assertRegex(e["ts"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$")
        self.append("close", "reason=budget")
        self.assertEqual(self.events()[1]["by"], "root")
        self.reject("close", "reason=budget", "--by", "nobody", needle="by must be one of")

    def test_by_is_not_a_kv_field_but_the_flag_still_works(self):
        r = self.append(*OPEN, "by=ext", ok=False)
        self.assertEqual(r.returncode, 2)
        self.assertIn("use --by", r.stderr)
        self.assertFalse(os.path.exists(self.log))
        self.append(*OPEN, "--by", "ext")
        self.assertEqual(self.events()[0]["by"], "ext")
        self.append("close", "reason=owner-stop", "--by=daemon")
        self.assertEqual(self.events()[1]["by"], "daemon")

    def test_json_on_stdin(self):
        self.append(stdin=json.dumps({"ev": "close", "reason": "owner-stop"}))
        self.assertEqual(self.events()[0]["reason"], "owner-stop")
        r = self.append(stdin='{"ev":"close"}', ok=False)
        self.assertEqual(r.returncode, 2)
        r = self.append(stdin="not json", ok=False)
        self.assertEqual(r.returncode, 2)
        r = self.append(stdin='{"ev":"close","reason":"budget","seq":4}', ok=False)
        self.assertEqual(r.returncode, 2)


class ActivityTests(Base):
    def test_frozen_events_and_legacy_digest_compatibility(self):
        self.seed()
        legacy_json = run("digest", self.log, "--json").stdout
        legacy_text = run("digest", self.log).stdout
        self.append(
            "watch",
            "op=start",
            "what=watch instance: proof",
            "deadline=2026-10-04T00:00:00Z",
            "--by",
            "ext",
        )
        self.append("heartbeat", "at=2026-10-03T00:00:00.000Z", "--by", "ext")
        self.append(
            "watch",
            "op=stop",
            "what=watch instance: proof",
            "deadline=2026-10-04T00:00:00Z",
            "--by",
            "ext",
        )
        self.assertEqual(run("check", self.log).returncode, 0)
        self.assertEqual(run("digest", self.log, "--json").stdout, legacy_json)
        self.assertIn("last heartbeat: 2026-10-03T00:00:00.000Z", run("digest", self.log).stdout)
        self.assertIn("## Root watches (0)", run("digest", self.log).stdout)
        with open(self.log, "w", encoding="utf-8") as fh:
            fh.writelines(json.dumps(event) + "\n" for event in self.events_before_activity)
        self.assertEqual(run("check", self.log).returncode, 0)
        self.assertEqual(run("digest", self.log).stdout, legacy_text)

    def seed(self):
        super().seed()
        self.events_before_activity = self.events()

    def test_watch_replay_and_heartbeat_boundary_across_cli_restarts(self):
        watch = ["watch", "op=start", "what=wake instance: proof", "deadline=2026-10-04T00:00:00Z"]
        first = self.append(*watch, "--by", "ext")
        self.assertEqual(self.append(*watch, "--by", "ext").stdout, first.stdout)
        for at in ["00:00:00.000", "00:04:59.999", "00:05:00.000", "00:05:00.001", "00:01:00.000"]:
            self.append("heartbeat", "at=2026-10-03T" + at + "Z", "--by", "ext")
        self.append("watch", "op=stop", *watch[2:], "--by", "ext")
        self.append("watch", "op=stop", *watch[2:], "--by", "ext")
        events = self.events()
        self.assertEqual([e["ev"] for e in events], ["watch", "heartbeat", "heartbeat", "watch"])
        self.assertEqual([e["seq"] for e in events], [1, 2, 3, 4])
        self.assertEqual(run("check", self.log).returncode, 0)

    def test_whole_instance_replay_after_lost_ack_does_not_reopen_stopped_watch(self):
        watch = ["watch", "op=start", "what=wake replayed: proof", "deadline=2026-10-04T00:00:00Z"]
        start = self.append(*watch, "--by", "ext")
        stop = self.append("watch", "op=stop", *watch[2:], "--by", "ext")
        before = self.events()
        digest = run("digest", self.log).stdout
        # Each call is a new CLI process. Both already-written events can remain in a
        # durable outbox after lost acknowledgements, including start before the stop.
        self.assertEqual(self.append(*watch, "--by", "ext").stdout, start.stdout)
        self.assertEqual(
            self.append("watch", "op=stop", *watch[2:], "--by", "ext").stdout, stop.stdout
        )
        self.assertEqual(self.events(), before)
        self.assertEqual(run("digest", self.log).stdout, digest)
        self.assertIn("## Root watches (0)", digest)
        self.assertEqual(run("check", self.log).returncode, 0)

    def test_concurrent_activity_is_deduplicated_under_the_append_lock(self):
        env = hermetic_env()
        for event in [
            ["heartbeat", "at=2026-10-03T00:00:00.000Z"],
            ["watch", "op=start", "what=watch concurrent: proof", "deadline=2026-10-04T00:00:00Z"],
        ]:
            procs = [
                subprocess.Popen(
                    [sys.executable, SCRIPT, "append", self.log, *event, "--by", "ext"],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    env=env,
                )
                for _ in range(6)
            ]
            for proc in procs:
                out, err = proc.communicate(timeout=60)
                self.assertEqual(proc.returncode, 0, (out, err))
        self.assertEqual([e["ev"] for e in self.events()], ["heartbeat", "watch"])
        self.assertEqual(run("check", self.log).returncode, 0)

    def test_schema_is_not_widened(self):
        for body in [
            {"ev": "watch", "op": "tick", "what": "proof", "deadline": "soon"},
            {"ev": "watch", "op": "start", "what": "proof"},
            {"ev": "watch", "op": "start", "what": "proof", "deadline": "soon", "id": "extra"},
            {"ev": "heartbeat", "at": "not-a-time"},
        ]:
            r = self.append(stdin=json.dumps(body), ok=False)
            self.assertEqual(r.returncode, 2, r.stderr)


class ConcurrencyTests(Base):
    def test_two_processes_append_without_gaps_or_interleaving(self):
        n = 25
        script = (
            "import subprocess,sys\n"
            f"for i in range({n}):\n"
            f"    subprocess.run([sys.executable, {SCRIPT!r}, 'append', {self.log!r}, 'judgement', 'text=' + sys.argv[1] + str(i)], check=True, stdout=subprocess.DEVNULL)\n"
        )
        procs = [subprocess.Popen([sys.executable, "-c", script, tag]) for tag in ("a", "b")]
        for p in procs:
            self.assertEqual(p.wait(timeout=120), 0)
        events = self.events()
        self.assertEqual([e["seq"] for e in events], list(range(1, 2 * n + 1)))
        self.assertEqual(len({e["text"] for e in events}), 2 * n)
        self.assertEqual(run("check", self.log).returncode, 0)


class LandModeTests(Base):
    PRE: ClassVar[list[str]] = ["land", "task=T1", "sha=abc", "gate=just check", "mode=pre-green"]
    LEGACY_LAND: ClassVar[dict[str, int | str]] = {
        "v": 1,
        "seq": 1,
        "ts": "2026-10-03T00:00:00Z",
        "ev": "land",
        "by": "root",
        "task": "T1",
        "sha": "abc",
        "gate": "g",
        "mode": "pre-green",
    }
    LEGACY_REVERT: ClassVar[dict[str, int | str]] = {
        "v": 1,
        "seq": 2,
        "ts": "2026-10-03T00:00:01Z",
        "ev": "revert",
        "by": "daemon",
        "sha": "abc",
        "reverted_by": "def",
        "reason": "ci-red",
    }

    def test_pre_green_is_refused_with_the_exact_message(self):
        r = self.append(*self.PRE, ok=False)
        self.assertEqual(r.returncode, 2)
        self.assertIn("lands-pre-green was removed; land after green", r.stderr)
        self.assertFalse(os.path.exists(self.log))

    def test_pre_green_no_longer_reads_loop_md(self):
        # The old refusal depended on LOOP.md; an eligible LOOP.md must not change the verdict.
        with open(os.path.join(self.repo, "LOOP.md"), "w", encoding="utf-8") as fh:
            fh.write("tier: routine\nrelease-on-push: no\ndeploy-on-push: no\n")
        r = self.append(*self.PRE, ok=False)
        self.assertIn("lands-pre-green was removed", r.stderr)

    def test_after_green_needs_no_loop_md_and_log_may_live_anywhere(self):
        r = run(
            "append",
            os.path.join(self.repo, "state.jsonl"),
            "land",
            "task=T1",
            "sha=abc",
            "gate=g",
            "mode=after-green",
        )
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_legacy_log_with_pre_green_land_and_daemon_revert_still_checks_and_digests(self):
        with open(self.log, "w", encoding="utf-8") as fh:
            fh.write(json.dumps(self.LEGACY_LAND) + "\n" + json.dumps(self.LEGACY_REVERT) + "\n")
        self.assertEqual(run("check", self.log).returncode, 0, run("check", self.log).stderr)
        self.assertEqual(run("digest", self.log).returncode, 0)

    def test_revert_by_root_with_root_decision_is_allowed(self):
        self.append("revert", "sha=abc", "reverted_by=def", "reason=root-decision", "--by", "root")
        e = self.events()[0]
        self.assertEqual((e["by"], e["reason"]), ("root", "root-decision"))
        self.assertEqual(run("check", self.log).returncode, 0)
        # The daemon reasons stay valid for new appends too (reading legacy logs does not depend on it).
        self.append("revert", "sha=abc", "reverted_by=def", "reason=ci-timeout")


class OpenAndParkTests(Base):
    def test_a_second_open_is_refused(self):
        self.append(*OPEN)
        r = self.append(*OPEN, ok=False)
        self.assertEqual(r.returncode, 2)
        self.assertIn("already has an open event", r.stderr)
        self.assertEqual(len(self.events()), 1)

    def test_a_second_open_is_refused_from_stdin_too(self):
        self.append(*OPEN)
        body = {
            "ev": "open",
            "charter_sha256": "b" * 64,
            "tier": "guarded",
            "root": "llm",
            "root_model": "m",
            "first_wave": [],
        }
        r = self.append(stdin=json.dumps(body), ok=False)
        self.assertEqual(r.returncode, 2)
        self.assertEqual(len(self.events()), 1)

    def test_park_needs_budget(self):
        self.append("park", "task=T1", "reason=out of budget", "needs=budget")
        self.assertEqual(self.events()[0]["needs"], "budget")
        self.assertEqual(run("check", self.log).returncode, 0)


class BudgetCloseTests(Base):
    REFUSAL = (
        "close budget refused: the harness compacts automatically. Budget needs a recorded quota or "
        "compaction failure; continue the next admissible task."
    )

    def setUp(self):
        super().setUp()
        self.run_dir = os.path.join(self.repo, "run")
        os.makedirs(self.run_dir)

    def mark_proto(self):
        with open(os.path.join(self.run_dir, "loop-pi-proto"), "w", encoding="utf-8") as fh:
            fh.write("2\n")

    def facts(self, *kinds):
        with open(os.path.join(self.run_dir, "harness-facts.jsonl"), "w", encoding="utf-8") as fh:
            fh.writelines(
                json.dumps(
                    {
                        "v": 1,
                        "ts": "2026-10-04T00:00:00Z",
                        "kind": kind,
                        "session": "s",
                        "detail": "d",
                    }
                )
                + "\n"
                for kind in kinds
            )

    def close_budget(self, *extra, env=None):
        return run("append", self.log, "close", "reason=budget", *extra, env=env)

    def test_refused_under_the_marker_without_a_fact_via_env(self):
        self.mark_proto()
        r = self.close_budget(env={"LOOP_PI_RUN_DIR": self.run_dir})
        self.assertEqual(r.returncode, 2, r.stdout)
        self.assertIn(self.REFUSAL, r.stderr)
        self.assertFalse(os.path.exists(self.log))

    def test_refused_via_the_run_dir_option(self):
        self.mark_proto()
        r = self.close_budget("--run-dir", self.run_dir)
        self.assertEqual(r.returncode, 2)
        self.assertIn(self.REFUSAL, r.stderr)

    def test_a_context_overflow_fact_alone_does_not_license_it(self):
        self.mark_proto()
        self.facts("context-overflow")
        self.assertEqual(self.close_budget("--run-dir", self.run_dir).returncode, 2)

    def test_allowed_with_a_compaction_failed_or_quota_exhausted_fact(self):
        self.mark_proto()
        for kind in ("compaction-failed", "quota-exhausted"):
            if os.path.exists(self.log):
                os.remove(self.log)
            self.facts("context-overflow", kind)
            r = self.close_budget("--run-dir", self.run_dir)
            self.assertEqual(r.returncode, 0, r.stderr)

    def test_a_different_run_dir_argument_cannot_displace_the_marked_environment_dir(self):
        self.mark_proto()
        decoy = os.path.join(self.repo, "decoy")
        os.makedirs(decoy)
        r = self.close_budget("--run-dir", decoy, env={"LOOP_PI_RUN_DIR": self.run_dir})
        self.assertEqual(r.returncode, 2, r.stdout)
        self.assertIn(self.REFUSAL, r.stderr)
        self.assertIn("ignoring --run-dir", r.stderr)
        self.assertFalse(os.path.exists(self.log))
        # The same dir named twice is not a conflict, and a licensed budget close still goes through.
        self.facts("quota-exhausted")
        r = self.close_budget("--run-dir", self.run_dir, env={"LOOP_PI_RUN_DIR": self.run_dir})
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn("ignoring", r.stderr)

    def test_an_unmarked_environment_dir_does_not_override_the_argument(self):
        self.mark_proto()
        unmarked = os.path.join(self.repo, "unmarked")
        os.makedirs(unmarked)
        r = self.close_budget("--run-dir", self.run_dir, env={"LOOP_PI_RUN_DIR": unmarked})
        self.assertEqual(r.returncode, 2)
        self.assertIn(self.REFUSAL, r.stderr)

    def test_without_the_marker_budget_close_is_as_before(self):
        self.assertEqual(self.close_budget("--run-dir", self.run_dir).returncode, 0)
        os.remove(self.log)
        self.assertEqual(self.close_budget().returncode, 0)

    def test_other_close_reasons_are_not_affected(self):
        self.mark_proto()
        r = run("append", self.log, "close", "reason=blocked", "--run-dir", self.run_dir)
        self.assertEqual(r.returncode, 0, r.stderr)


class CheckTests(Base):
    def test_valid_log_passes(self):
        self.seed()
        self.assertEqual(run("check", self.log).returncode, 0)

    def write_lines(self, lines):
        with open(self.log, "w", encoding="utf-8") as fh:
            fh.write("\n".join(lines) + "\n")

    def test_first_error_is_reported_with_line(self):
        self.seed()
        with open(self.log, encoding="utf-8") as fh:
            lines = fh.read().splitlines()
        e = json.loads(lines[1])
        e["seq"] = 5
        lines[1] = json.dumps(e)
        lines[2] = "garbage"
        self.write_lines(lines)
        r = run("check", self.log)
        self.assertEqual(r.returncode, 1)
        self.assertIn("line 2", r.stderr)
        self.assertIn("seq 5 follows 1", r.stderr)
        self.assertNotIn("line 3", r.stderr)

    def test_schema_violation_in_log(self):
        self.write_lines(
            [
                json.dumps(
                    {"v": 1, "seq": 1, "ts": "2026-10-03T00:00:00Z", "ev": "close", "by": "root"}
                )
            ]
        )
        r = run("check", self.log)
        self.assertEqual(r.returncode, 1)
        self.assertIn("missing required field reason", r.stderr)

    def test_bad_ts_and_by(self):
        base = {
            "v": 1,
            "seq": 1,
            "ts": "yesterday",
            "ev": "close",
            "by": "root",
            "reason": "budget",
        }
        self.write_lines([json.dumps(base)])
        self.assertIn("ts must be", run("check", self.log).stderr)
        base.update(ts="2026-10-03T00:00:00Z", by="me")
        self.write_lines([json.dumps(base)])
        self.assertIn("by must be", run("check", self.log).stderr)

    def test_missing_log(self):
        self.assertEqual(run("check", self.log).returncode, 1)

    def test_append_refuses_a_corrupt_tail(self):
        # A tail that is not a torn event (no newline, not even an object start) is foreign; refuse.
        with open(self.log, "w", encoding="utf-8") as fh:
            fh.write("garbage")
        r = self.append("close", "reason=budget", ok=False)
        self.assertEqual(r.returncode, 2)
        self.assertIn("repair", r.stderr)
        # So is a complete last line that is not an event.
        with open(self.log, "w", encoding="utf-8") as fh:
            fh.write("garbage\n")
        self.assertEqual(self.append("close", "reason=budget", ok=False).returncode, 2)

    def test_a_torn_trailing_line_is_skipped_and_the_log_goes_on(self):
        self.seed()
        with open(self.log, "a", encoding="utf-8") as fh:
            fh.write('{"v":1,"seq":4,"ts":"2026-10-03T00:00:00Z","ev":"jud')
        r = self.append("judgement", "text=after the tear")
        self.assertIn("torn", r.stderr)
        self.assertEqual(r.stdout.strip(), "seq=4")
        with open(self.log, encoding="utf-8") as fh:
            lines = fh.read().split("\n")
        self.assertTrue(lines[3].endswith('"ev":"jud'), "the torn bytes stay where they were")
        self.assertEqual(json.loads(lines[4])["text"], "after the tear")
        self.append("close", "reason=budget")
        self.assertEqual(run("check", self.log).returncode, 0, run("check", self.log).stderr)
        self.assertIn("1 unreadable lines", run("digest", self.log).stdout)

    def test_an_unterminated_complete_last_event_is_kept(self):
        self.seed()
        with open(self.log, "rb") as fh:
            data = fh.read()
        with open(self.log, "wb") as fh:
            fh.write(data.rstrip(b"\n"))
        self.assertEqual(self.append("close", "reason=budget").stdout.strip(), "seq=4")
        self.assertEqual([e["seq"] for e in self.events()], [1, 2, 3, 4])
        self.assertEqual(run("check", self.log).returncode, 0)

    def test_check_still_fails_when_a_torn_line_hides_a_lost_event(self):
        self.seed()
        with open(self.log, encoding="utf-8") as fh:
            lines = fh.read().splitlines()
        lines[1] = lines[1][:20]
        self.write_lines(lines)
        r = run("check", self.log)
        self.assertEqual(r.returncode, 1)
        self.assertIn("line 3", r.stderr)


class DigestTests(Base):
    def digest(self, *extra):
        r = run("digest", self.log, *extra)
        self.assertEqual(r.returncode, 0, r.stderr)
        return r.stdout

    def test_folds_task_state(self):
        self.seed()
        self.append("admit", "task=T3", "source=first-wave", "owned=c", "accept=ok")
        self.append("admit", "task=T4", "source=first-wave", "owned=d", "accept=ok")
        self.append("admit", "task=T5", "source=first-wave", "owned=e", "accept=ok")
        self.append(
            "dispatch",
            "lane=L1",
            "task=T1",
            "agent=worker",
            "run=r1",
            "base=b",
            "deadline=2026-10-03T12:00:00Z",
        )
        self.append("dispatch", "lane=L2", "task=T3", "agent=worker", "run=r2", "base=b")
        self.append("return", "lane=L2", "run=r2", "status=complete", "sha=" + "c" * 40)
        self.append("accept", "task=T3", "accepted=true", "reason=ok")
        self.append("park", "task=T4", "reason=needs a human", "needs=owner")
        self.append("land", "task=T5", "sha=" + "d" * 40, "gate=g", "mode=after-green")
        text = self.digest()
        self.assertIn("charter " + "a" * 64, text)
        self.assertIn("tier routine", text)
        self.assertIn("## Live lanes (1)", text)
        self.assertIn("- L1 task T1 run r1 deadline 2026-10-03T12:00:00Z", text)
        self.assertIn("- T1: dispatched lane=L1 run=r1", text)
        self.assertIn("- T3: accepted", text)
        self.assertIn("- T4: parked needs=owner", text)
        self.assertIn("- T5: landed sha=" + "d" * 12, text)

        self.assertIn("## Admissible (1)\nT2", text)
        self.assertEqual(
            json.loads(self.digest("--json")),
            {
                "live_lanes": 1,
                "open_tasks": 2,
                "admissible": ["T2"],
                "parked": ["T4"],
                **legacy_audit([("L1", "r1", ["T1"]), ("L2", "r2", ["T3"])]),
            },
        )

    def test_landed_task_whose_run_failed_shows_its_status(self):
        self.seed()
        self.append("dispatch", "lane=L1", "task=T1", "agent=worker", "run=r1", "base=b")
        self.append(
            "return", "lane=L1", "run=r1", "status=failed", "landed=true", "sha=" + "e" * 40
        )
        text = self.digest()
        self.assertIn("- T1: landed:failed sha=" + "e" * 12, text)
        mod = load_cli()
        st = mod.fold(self.log)
        self.assertIn("- T1 landed:failed", mod.render_digest(st, [], 1))
        self.assertIn(
            "- T1 landed:failed",
            mod.render_digest(st, [], 2),
            "a size-limited digest still shows it",
        )
        self.assertNotIn("T1", self.digest("--json").split('"admissible"')[1].split("]")[0])

    def test_failed_return_and_rejection_make_a_task_admissible_again(self):
        self.seed()
        self.append("dispatch", "lane=L1", "task=T1", "agent=a", "run=r1", "base=b")
        self.append("return", "lane=L1", "run=r1", "status=failed")
        self.append("dispatch", "lane=L2", "task=T2", "agent=a", "run=r2", "base=b")
        self.append("return", "lane=L2", "run=r2", "status=complete")
        j = json.loads(self.digest("--json"))
        self.assertEqual(j["live_lanes"], 0)
        self.assertEqual(j["admissible"], ["T1"])
        self.append("accept", "task=T2", "accepted=false", "reason=wrong")
        self.assertEqual(json.loads(self.digest("--json"))["admissible"], ["T1", "T2"])

    def test_revert_reopens_a_landed_task(self):
        self.seed()
        self.append("land", "task=T1", "sha=" + "e" * 40, "gate=g", "mode=after-green")
        self.append("revert", "sha=" + "e" * 40, "reverted_by=" + "f" * 40, "reason=ci-red")
        text = self.digest()
        self.assertIn("- T1: reverted", text)
        self.assertEqual(json.loads(self.digest("--json"))["admissible"], ["T1", "T2"])

    def test_close_shown(self):
        self.seed()
        self.append("close", "reason=blocked")
        text = self.digest()
        self.assertIn("closed: blocked", text)

    def test_only_last_five_judgements(self):
        self.seed()
        for i in range(7):
            self.append("judgement", f"text=judgement-number-{i}")
        text = self.digest()
        self.assertNotIn("judgement-number-1\n", text)
        for i in range(2, 7):
            self.assertIn("judgement-number-%d" % i, text)  # noqa: UP031 - preserve the original assertion expression.

    def test_truncation_drops_oldest_judgements_before_task_detail(self):
        self.append(*OPEN)
        for i in range(10):
            self.append("admit", f"task=T{i}", "source=first-wave", "owned=x", "accept=ok")
        for i in range(5):
            self.append("judgement", "text=" + f"{i}" * 390)
        full = self.digest()
        self.assertLessEqual(len(full.encode("utf-8")), 4096)
        self.assertIn("- T0: admitted", full)
        self.assertIn("4" * 100, full)
        # Add enough task detail that the judgements alone no longer fit.
        for i in range(10, 70):
            self.append("park", f"task=T{i}", "reason=" + "r" * 200, "needs=defect")
        text = self.digest()
        self.assertLessEqual(len(text.encode("utf-8")), 4096)
        self.assertNotIn("0" * 100, text, "oldest judgement goes first")
        self.assertIn("## Admissible", text)
        self.assertIn("## Live lanes", text)

    def test_truncation_reduces_task_detail_last(self):
        self.append(*OPEN)
        for i in range(300):
            self.append(
                "admit", f"task=Task-number-{i}", "source=first-wave", "owned=x", "accept=ok"
            )
        text = self.digest()
        self.assertLessEqual(len(text.encode("utf-8")), 4096)
        self.assertIn("charter " + "a" * 64, text)
        self.assertIn("## Admissible (300)", text)

    def test_json_digest_on_empty_open_log(self):
        self.append(*OPEN)
        self.assertEqual(
            json.loads(self.digest("--json")),
            {"live_lanes": 0, "open_tasks": 0, "admissible": [], "parked": [], **legacy_audit([])},
        )

    def test_missing_log_exits_1(self):
        r = run("digest", self.log)
        self.assertEqual(r.returncode, 1)

    def test_digest_tolerates_a_bad_line(self):
        self.seed()
        with open(self.log, "a", encoding="utf-8") as fh:
            fh.write("garbage\n")
        text = self.digest()
        self.assertIn("1 unreadable lines", text)


if __name__ == "__main__":
    unittest.main()


class ReturnArtifactTests(Base):
    def test_native_artifact_round_trip_and_invalid_types(self):
        self.seed()
        self.append("dispatch", "lane=L1", "task=T1", "agent=worker", "run=r1", "base=b")
        artifact = os.path.join(self.repo, "full return.md")
        self.append("return", "lane=L1", "run=r1", "status=complete", "artifact=" + artifact)
        self.assertEqual(self.events()[-1]["artifact"], artifact)
        self.assertEqual(run("check", self.log).returncode, 0)
        self.assertEqual(run("digest", self.log).returncode, 0)
        for invalid in (None, "", "relative.md", "/nul" + chr(0), 1, True, [], {}):
            result = self.append(
                "--by",
                "ext",
                ok=False,
                stdin=json.dumps(
                    {
                        "ev": "return",
                        "lane": "L1",
                        "run": "r1",
                        "status": "complete",
                        "artifact": invalid,
                    }
                ),
            )
            self.assertEqual(result.returncode, 2, invalid)
