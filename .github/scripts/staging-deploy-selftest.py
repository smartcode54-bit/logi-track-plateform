#!/usr/bin/env python3
"""Offline regression checks for staging-deploy.py; no API or VM access."""

import contextlib
import copy
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest import mock


spec = importlib.util.spec_from_file_location(
    "staging_deploy", Path(__file__).with_name("staging-deploy.py")
)
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)

SHA = "a" * 40
TIP = "b" * 40


def run(filename, identifier, **overrides):
    result = {
        "id": identifier,
        "run_attempt": 1,
        "event": "push",
        "head_branch": "mv-go",
        "head_sha": SHA,
        "head_repository": {"full_name": deploy.REPOSITORY},
        "name": deploy.WORKFLOWS[filename],
        "path": f".github/workflows/{filename}",
        "created_at": "2026-12-06T00:00:00Z",
        "updated_at": f"2026-12-06T00:00:{identifier:02}Z",
        "status": "completed",
        "conclusion": "success",
    }
    result.update(overrides)
    return result


class OutputTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="staging-deploy-test-")
        self.addCleanup(temp.cleanup)
        self.directory = Path(temp.name)
        self.output = self.directory / "output"
        patch = mock.patch.dict(os.environ, GITHUB_OUTPUT=str(self.output))
        patch.start()
        self.addCleanup(patch.stop)

    def invoke(self, function, *args, **kwargs):
        self.output.write_text("")
        with contextlib.redirect_stdout(io.StringIO()):
            function(*args, **kwargs)
        return dict(line.split("=", 1) for line in self.output.read_text().splitlines())


class FakeClock:
    def __init__(self):
        self.now = 100.0
        self.sleeps = []
        self.on_sleep = lambda: None

    def monotonic(self):
        return self.now

    def sleep(self, seconds):
        if seconds <= 0:
            raise AssertionError("poll/retry sleep must make progress")
        self.sleeps.append(seconds)
        self.now += seconds
        self.on_sleep()

    def patch(self, test):
        for name in ("monotonic", "sleep"):
            patch = mock.patch.object(deploy.time, name, side_effect=getattr(self, name))
            patch.start()
            test.addCleanup(patch.stop)


class GateTests(OutputTest):
    def setUp(self):
        super().setUp()
        self.go = run("go-ci.yml", 1)
        self.web = run("ci.yml", 2)
        self.runs = {"go-ci.yml": [self.go], "ci.yml": [self.web]}
        self.comparison = "ahead"
        self.tip = TIP
        self.clock = FakeClock()
        self.clock.patch(self)
        self.queries = []
        patch = mock.patch.object(deploy, "api", side_effect=self.api_response)
        self.api = patch.start()
        self.addCleanup(patch.stop)

    def api_response(self, path, paginate=False, *, deadline=None):
        self.queries.append((path, self.clock.now, deadline))
        if path == "branches/mv-go":
            return {"commit": {"sha": self.tip}}
        if path == f"compare/{SHA}...{self.tip}":
            return {"status": self.comparison}
        for filename, runs in self.runs.items():
            if path == (
                f"actions/workflows/{filename}/runs?head_sha={SHA}"
                "&event=push&branch=mv-go&per_page=100"
            ):
                self.assertTrue(paginate)
                # Include an empty page so flattening a paginated response is exercised.
                return [{"workflow_runs": []}, {"workflow_runs": copy.deepcopy(runs)}]
        self.fail(f"unexpected API request: {path}")

    def event(self, **fields):
        event = {
            "repository": {"full_name": deploy.REPOSITORY, "fork": False},
            "ref": "refs/heads/mv-go", "after": SHA, "deleted": False,
        }
        event.update(fields)
        return event

    def push(self, event=None, event_name="push", workflow_ref="refs/heads/mv-go",
             sha=SHA, admitted_sha=None, wait=True):
        return self.invoke(deploy.gate, self.event() if event is None else event,
                           event_name, workflow_ref, sha, admitted_sha, wait=wait)

    def refuse(self, exception=ValueError, **kwargs):
        with self.assertRaises(exception):
            self.push(**kwargs)
        self.assertNotIn("deploy=true", self.output.read_text())

    def test_successful_go_with_absent_optional_ci_deploys(self):
        self.runs["ci.yml"] = []
        self.assertEqual(self.push(), {"deploy": "true", "sha": SHA})
        self.assertFalse(self.clock.sleeps)

    def test_both_workflows_successful_deploys_exact_push_sha(self):
        self.assertEqual(self.push(), {"deploy": "true", "sha": SHA})
        self.assertTrue(any(path == f"compare/{SHA}...{TIP}" for path, _, _ in self.queries))
        self.assertFalse(self.clock.sleeps)

    def test_missing_then_running_go_is_polled_until_success(self):
        self.runs["go-ci.yml"] = []
        self.runs["ci.yml"] = []

        def advance():
            self.runs["go-ci.yml"] = [self.go]
            if len(self.clock.sleeps) == 1:
                self.go.update(status="in_progress", conclusion=None)
            else:
                self.go.update(status="completed", conclusion="success")

        self.clock.on_sleep = advance
        self.assertEqual(self.push(), {"deploy": "true", "sha": SHA})
        self.assertEqual(self.clock.sleeps, [deploy.POLL_INTERVAL] * 2)
        web_queries = [timestamp for path, timestamp, _ in self.queries if "/ci.yml/" in path]
        self.assertTrue(web_queries)
        self.assertTrue(all(timestamp == self.clock.now for timestamp in web_queries))

    def test_ci_appearing_before_go_finishes_is_polled_until_success(self):
        self.go.update(status="in_progress", conclusion=None)
        self.runs["ci.yml"] = []

        def advance():
            elapsed_polls = len(self.clock.sleeps)
            if elapsed_polls == 1:
                self.web.update(status="queued", conclusion=None)
                self.runs["ci.yml"] = [self.web]
            elif elapsed_polls == 2:
                self.go.update(status="completed", conclusion="success")
            else:
                self.web.update(status="completed", conclusion="success")

        self.clock.on_sleep = advance
        self.assertEqual(self.push(), {"deploy": "true", "sha": SHA})
        self.assertEqual(self.clock.sleeps, [deploy.POLL_INTERVAL] * 3)
        web_queries = [timestamp for path, timestamp, _ in self.queries if "/ci.yml/" in path]
        self.assertGreaterEqual(min(web_queries), 100 + 2 * deploy.POLL_INTERVAL)
        self.assertEqual(max(web_queries), self.clock.now)

    def test_completed_nonsuccess_on_either_workflow_never_deploys(self):
        for workflow in (self.go, self.web):
            for conclusion in ("failure", "cancelled", "timed_out", "action_required",
                               "neutral", "skipped", "stale", "startup_failure", None):
                with self.subTest(name=workflow["name"], conclusion=conclusion):
                    with mock.patch.dict(workflow, conclusion=conclusion):
                        self.refuse()
        self.assertFalse(self.clock.sleeps)

    def test_ci_failure_after_waiting_never_deploys(self):
        self.web.update(status="in_progress", conclusion=None)
        self.clock.on_sleep = lambda: self.web.update(status="completed", conclusion="failure")
        self.refuse()
        self.assertEqual(self.clock.sleeps, [deploy.POLL_INTERVAL])

    def test_previously_seen_ci_cannot_disappear_and_become_optional(self):
        self.web.update(status="in_progress", conclusion=None)
        self.clock.on_sleep = lambda: self.runs.update({"ci.yml": []})
        with mock.patch.object(deploy, "GATE_TIMEOUT", 65):
            self.refuse(TimeoutError)
        self.assertEqual(self.clock.now, 165)

    def test_required_go_or_pending_ci_times_out_without_admission(self):
        for filename, missing in (("go-ci.yml", True), ("go-ci.yml", False), ("ci.yml", False)):
            with self.subTest(filename=filename, missing=missing):
                self.clock.now = 100
                self.clock.sleeps.clear()
                pending = run(filename, 3, status="in_progress", conclusion=None)
                with mock.patch.dict(self.runs, {filename: [] if missing else [pending]}):
                    with mock.patch.object(deploy, "GATE_TIMEOUT", 65):
                        self.refuse(TimeoutError)
                self.assertEqual(self.clock.now, 165)
                self.assertEqual(sum(self.clock.sleeps), 65)

    def test_every_api_call_uses_the_same_gate_deadline(self):
        self.go.update(status="queued", conclusion=None)
        self.clock.on_sleep = lambda: self.go.update(status="completed", conclusion="success")
        self.push()
        self.assertTrue(self.queries)
        self.assertEqual({deadline for _, _, deadline in self.queries}, {100 + deploy.GATE_TIMEOUT})

    def test_newer_failed_or_running_run_invalidates_older_success(self):
        for status, conclusion in (("completed", "failure"), ("in_progress", None)):
            for filename in deploy.WORKFLOWS:
                with self.subTest(status=status, filename=filename):
                    newer = run(filename, 3, created_at="2026-12-06T00:01:00Z",
                                status=status, conclusion=conclusion)
                    for runs in ([newer, self.runs[filename][0]], [self.runs[filename][0], newer]):
                        with mock.patch.dict(self.runs, {filename: runs}):
                            self.refuse(wait=False)
        self.assertFalse(self.clock.sleeps)

    def test_newer_running_retry_is_polled_instead_of_using_older_success(self):
        for filename in deploy.WORKFLOWS:
            with self.subTest(filename=filename):
                self.clock.sleeps.clear()
                newer = run(filename, 3, created_at="2026-12-06T00:01:00Z",
                            status="in_progress", conclusion=None)
                self.clock.on_sleep = lambda: newer.update(status="completed", conclusion="success")
                with mock.patch.dict(self.runs, {filename: [self.runs[filename][0], newer]}):
                    self.assertEqual(self.push(), {"deploy": "true", "sha": SHA})
                self.assertEqual(self.clock.sleeps, [deploy.POLL_INTERVAL])

    def test_untrusted_runs_cannot_satisfy_required_go_ci(self):
        cases = {
            "head_repository": {"full_name": "someone/fork"},
            "event": "pull_request", "head_branch": "main", "head_sha": TIP,
            "name": "Other CI", "path": ".github/workflows/other.yml",
        }
        for field, value in cases.items():
            with self.subTest(field=field), mock.patch.dict(self.go, {field: value}):
                self.refuse(wait=False)
        self.assertFalse(self.clock.sleeps)

    def test_unrelated_failures_do_not_override_trusted_success(self):
        cases = (
            {"head_repository": {"full_name": "someone/fork"}},
            {"event": "pull_request"}, {"head_branch": "main"}, {"head_sha": TIP},
            {"name": "Other CI"}, {"path": ".github/workflows/other.yml"},
        )
        for filename in deploy.WORKFLOWS:
            for fields in cases:
                with self.subTest(filename=filename, fields=fields):
                    unrelated = run(filename, 3, created_at="2026-12-06T00:01:00Z",
                                    conclusion="failure", **fields)
                    with mock.patch.dict(self.runs, {filename: [unrelated, self.runs[filename][0]]}):
                        self.assertEqual(self.push(), {"deploy": "true", "sha": SHA})

    def test_repository_and_fork_are_rejected_before_api_access(self):
        for repository in (
            {"full_name": "someone/fork", "fork": False},
            {"full_name": deploy.REPOSITORY, "fork": True},
        ):
            with self.subTest(repository=repository):
                self.refuse(event=self.event(repository=repository))
        self.api.assert_not_called()

    def test_only_nondeleted_mv_go_push_is_accepted(self):
        for event_name in ("workflow_run", "workflow_dispatch", "pull_request"):
            with self.subTest(event_name=event_name):
                self.refuse(event_name=event_name)
        for ref in ("refs/heads/main", "refs/heads/mv-go-feature", "refs/tags/mv-go", "mv-go"):
            with self.subTest(ref=ref):
                self.refuse(workflow_ref=ref)
                self.refuse(event=self.event(ref=ref))
        self.refuse(event=self.event(deleted=True))
        self.api.assert_not_called()

    def test_sha_is_full_lowercase_and_matches_push_and_admission(self):
        for sha in ("", SHA[:7], SHA.upper(), "g" * 40, "a" * 41, "mv-go", "$(id)"):
            with self.subTest(sha=sha):
                self.refuse(sha=sha, event=self.event(after=sha))
        self.refuse(event=self.event(after=TIP))
        self.refuse(admitted_sha=TIP)
        self.api.assert_not_called()

    def test_sha_must_remain_reachable_from_mv_go(self):
        for status in ("ahead", "identical"):
            with self.subTest(status=status):
                self.comparison = status
                self.assertEqual(self.push(), {"deploy": "true", "sha": SHA})
        for status in ("behind", "diverged"):
            with self.subTest(status=status):
                self.comparison = status
                self.refuse()

    def test_recheck_keeps_admitted_push_sha_when_branch_tip_advances(self):
        admitted = self.push()["sha"]
        self.tip = "c" * 40
        self.assertEqual(self.push(admitted_sha=admitted, wait=False), {"deploy": "true", "sha": SHA})
        self.assertTrue(any(path == f"compare/{SHA}...{self.tip}" for path, _, _ in self.queries))
        self.assertFalse(self.clock.sleeps)

    def test_no_wait_recheck_rejects_missing_go_and_pending_workflows(self):
        with mock.patch.dict(self.runs, {"go-ci.yml": []}):
            self.refuse(admitted_sha=SHA, wait=False)
        for filename in deploy.WORKFLOWS:
            for status in ("queued", "in_progress", "waiting", "requested", "pending"):
                with self.subTest(filename=filename, status=status):
                    pending = run(filename, 3, status=status, conclusion=None)
                    with mock.patch.dict(self.runs, {filename: [pending]}):
                        self.refuse(admitted_sha=SHA, wait=False)
        self.assertFalse(self.clock.sleeps)

    def test_no_wait_recheck_allows_absent_optional_ci(self):
        self.runs["ci.yml"] = []
        self.assertEqual(self.push(admitted_sha=SHA, wait=False), {"deploy": "true", "sha": SHA})
        self.assertFalse(self.clock.sleeps)
        self.assertEqual({deadline for _, _, deadline in self.queries}, {100 + 5 * 60})

    def test_api_error_never_admits_a_deployment(self):
        self.api.side_effect = subprocess.CalledProcessError(1, ["gh", "api"], stderr="HTTP 503")
        self.refuse(subprocess.CalledProcessError)

    def test_cli_passes_push_sha_and_recheck_admission_without_waiting(self):
        event_path = self.directory / "event.json"
        event_path.write_text(json.dumps(self.event()))
        environment = {
            "GITHUB_EVENT_PATH": str(event_path), "GITHUB_EVENT_NAME": "push",
            "GITHUB_REF": "refs/heads/mv-go", "GITHUB_SHA": SHA, "RELEASE_SHA": SHA,
        }
        with mock.patch.dict(os.environ, environment), mock.patch.object(deploy, "gate") as gate:
            for command in ("gate", "recheck"):
                with self.subTest(command=command), mock.patch.object(deploy.sys, "argv", ["staging-deploy.py", command]):
                    deploy.main()
                    gate.assert_called_with(self.event(), "push", "refs/heads/mv-go", SHA, SHA,
                                            wait=command == "gate")


class ApiTests(unittest.TestCase):
    def setUp(self):
        self.clock = FakeClock()
        self.clock.patch(self)
        patch = mock.patch.object(deploy.subprocess, "check_output")
        self.command = patch.start()
        self.addCleanup(patch.stop)

    def error(self, message):
        return subprocess.CalledProcessError(1, ["gh", "api"], stderr=message)

    def call_api(self, *args, **kwargs):
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            return deploy.api(*args, **kwargs)

    def test_paginated_api_preserves_pages_and_bounds_command_time(self):
        pages = [{"workflow_runs": []}, {"workflow_runs": [run("go-ci.yml", 1)]}]
        self.command.return_value = json.dumps(pages)
        self.assertEqual(self.call_api("actions/workflows/go-ci.yml/runs", True, deadline=112), pages)
        args, kwargs = self.command.call_args
        self.assertEqual(args[0], ["gh", "api", f"repos/{deploy.REPOSITORY}/actions/workflows/go-ci.yml/runs",
                                   "--paginate", "--slurp"])
        self.assertEqual(kwargs["stderr"], subprocess.PIPE)
        self.assertTrue(kwargs["text"])
        self.assertGreater(kwargs["timeout"], 0)
        self.assertLessEqual(kwargs["timeout"], 12)

    def test_transient_api_failures_are_retried(self):
        errors = [
            self.error("gh: Request Timeout (HTTP 408)"),
            self.error("gh: Too Many Requests (HTTP 429)"),
            self.error("gh: Internal Server Error (HTTP 500)"),
            self.error("gh: Bad Gateway (HTTP 502)"),
            self.error("gh: Service Unavailable (HTTP 503)"),
            self.error("gh: Gateway Timeout (HTTP 504)"),
            self.error("gh: Unknown Server Error (HTTP 520)"),
            self.error("gh: API rate limit exceeded (HTTP 403)"),
            self.error("error connecting to api.github.com: connection reset by peer"),
            subprocess.TimeoutExpired(["gh", "api"], 60),
        ]
        for error in errors:
            with self.subTest(error=getattr(error, "stderr", None) or str(error)):
                self.clock.sleeps.clear()
                self.command.reset_mock(side_effect=True)
                self.command.side_effect = [error, '{"ok": true}']
                self.assertEqual(self.call_api("branches/mv-go", deadline=self.clock.now + 300), {"ok": True})
                self.assertEqual(self.command.call_count, 2)
                self.assertEqual(self.clock.sleeps, [5])

    def test_permanent_api_failures_are_not_retried(self):
        for status in (401, 403, 404):
            with self.subTest(status=status):
                self.command.reset_mock(side_effect=True)
                error = self.error(f"gh: request denied (HTTP {status})")
                self.command.side_effect = error
                with self.assertRaises(subprocess.CalledProcessError) as raised:
                    self.call_api("branches/mv-go", deadline=self.clock.now + 300)
                self.assertIs(raised.exception, error)
                self.assertEqual(self.command.call_count, 1)
        self.assertFalse(self.clock.sleeps)

    def test_transient_failures_exhaust_four_attempts_and_keep_original_error(self):
        error = self.error("gh: Service Unavailable (HTTP 503)")
        self.command.side_effect = error
        with self.assertRaises(subprocess.CalledProcessError) as raised:
            self.call_api("branches/mv-go", deadline=400)
        self.assertIs(raised.exception, error)
        self.assertEqual(self.command.call_count, 4)
        self.assertEqual(self.clock.sleeps, [5, 10, 20])
        self.assertTrue(all(0 < call.kwargs["timeout"] <= 60 for call in self.command.call_args_list))

    def test_api_timeouts_cannot_extend_shared_deadline(self):
        def time_out(*args, **kwargs):
            self.clock.now += kwargs["timeout"]
            raise subprocess.TimeoutExpired(args[0], kwargs["timeout"])

        self.command.side_effect = time_out
        with self.assertRaises((TimeoutError, subprocess.TimeoutExpired)):
            self.call_api("branches/mv-go", deadline=175)
        self.assertLessEqual(self.clock.now, 175)
        self.assertGreaterEqual(self.command.call_count, 1)
        self.assertLessEqual(self.command.call_count, 4)
        self.assertTrue(all(0 < call.kwargs["timeout"] <= 60 for call in self.command.call_args_list))

    def test_expired_deadline_does_not_start_an_api_request(self):
        with self.assertRaises(TimeoutError):
            self.call_api("branches/mv-go", deadline=100)
        self.command.assert_not_called()
        self.assertFalse(self.clock.sleeps)

    def test_response_arriving_after_deadline_cannot_satisfy_api_request(self):
        def late_response(*args, **kwargs):
            self.clock.now = 113
            return '{"ok": true}'

        self.command.side_effect = late_response
        with self.assertRaises(TimeoutError):
            self.call_api("branches/mv-go", deadline=112)
        self.assertEqual(self.command.call_count, 1)
        self.assertFalse(self.clock.sleeps)


class LiveTests(OutputTest):
    def setUp(self):
        super().setUp()
        self.repo = self.directory / "repo"
        self.repo.mkdir()
        patch = mock.patch.dict(os.environ, {
            "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_AUTHOR_NAME": "Test", "GIT_AUTHOR_EMAIL": "test@example.invalid",
            "GIT_COMMITTER_NAME": "Test", "GIT_COMMITTER_EMAIL": "test@example.invalid",
        })
        patch.start()
        self.addCleanup(patch.stop)
        self.command("init", "-q")
        self.base = self.commit("base")
        self.middle = self.commit("middle")
        self.tip = self.commit("tip")
        self.command("update-ref", "refs/remotes/origin/mv-go", self.tip)
        self.command("checkout", "-q", "--detach", self.base)
        self.diverged = self.commit("diverged")
        previous = Path.cwd()
        os.chdir(self.repo)
        self.addCleanup(os.chdir, previous)

    def command(self, *args):
        return subprocess.check_output(["git", "-C", str(self.repo), *args], text=True).strip()

    def commit(self, name):
        (self.repo / "file").write_text(name)
        self.command("add", "file")
        self.command("commit", "-q", "-m", name)
        return self.command("rev-parse", "HEAD")

    def status(self, current):
        return (f"rollout: current: {current}\n"
                "rollout: first deploy done: 2026-12-06T00:00:00Z\n"
                f"rollout: history: 2026-12-06T00:00:00Z {current}\n")

    def live(self, current, candidate):
        self.command("checkout", "-q", "--detach", candidate)
        return self.invoke(deploy.live, self.status(current), candidate)

    def test_current_commit_is_skipped(self):
        self.assertEqual(self.live(self.middle, self.middle), {"deploy": "false"})

    def test_candidate_older_than_live_is_skipped(self):
        self.assertEqual(self.live(self.tip, self.middle), {"deploy": "false"})

    def test_newer_candidate_and_abbreviated_live_sha_are_allowed(self):
        self.assertEqual(self.live(self.middle, self.tip), {"deploy": "true"})
        self.assertEqual(self.live(self.middle[:12], self.tip), {"deploy": "true"})

    def test_diverged_live_release_is_refused(self):
        with self.assertRaisesRegex(ValueError, "diverged"):
            self.live(self.diverged, self.tip)

    def test_missing_unconfirmed_or_dirty_live_state_is_refused(self):
        self.command("checkout", "-q", "--detach", self.tip)
        valid = self.status(self.middle)
        statuses = (
            "", "rollout: current: \nrollout: first deploy pending\n",
            valid + "rollout: current release is not recorded as live\n",
            valid.replace("first deploy done:", "first deploy pending:"),
            valid.replace(f"00:00:00Z {self.middle}", f"00:00:00Z {self.base}"),
            self.status(f"{self.middle}-dirty-20261206000000"),
        )
        for status in statuses:
            with self.subTest(status=status), self.assertRaisesRegex(ValueError, "confirmed live"):
                self.invoke(deploy.live, status, self.tip)

    def test_checkout_mismatch_and_candidate_removed_from_mv_go_are_refused(self):
        with self.assertRaisesRegex(ValueError, "checkout"):
            self.invoke(deploy.live, self.status(self.middle), self.tip)
        self.command("checkout", "-q", "--detach", self.tip)
        self.command("update-ref", "refs/remotes/origin/mv-go", self.middle)
        with self.assertRaisesRegex(ValueError, "no longer reachable"):
            self.invoke(deploy.live, self.status(self.middle), self.tip)


if __name__ == "__main__":
    unittest.main()
