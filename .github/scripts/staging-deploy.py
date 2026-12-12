#!/usr/bin/env python3
"""Admission and live-release checks for staging-deploy.yml (no deployment credentials)."""

import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time


REPOSITORY = "smartcode54-bit/logi-track-plateform"
WORKFLOWS = {"go-ci.yml": "go-ci", "ci.yml": "CI"}
POLL_INTERVAL = 30
GATE_TIMEOUT = 45 * 60
API_ATTEMPTS = 4


def remaining(deadline):
    seconds = deadline - time.monotonic()
    if seconds <= 0:
        raise TimeoutError("timed out waiting for staging CI admission")
    return seconds


def api(path, paginate=False, *, deadline=None):
    args = ["gh", "api", f"repos/{REPOSITORY}/{path}"]
    if paginate:
        args += ["--paginate", "--slurp"]
    if deadline is None:
        deadline = time.monotonic() + GATE_TIMEOUT
    for attempt in range(API_ATTEMPTS):
        try:
            response = subprocess.check_output(
                args, text=True, stderr=subprocess.PIPE, timeout=min(60, remaining(deadline))
            )
            remaining(deadline)
            return json.loads(response)
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
            if isinstance(error, subprocess.CalledProcessError):
                message = error.stderr or ""
                status = re.search(r"\bHTTP ([0-9]{3})\b", message)
                if status and not (
                    int(status[1]) in (408, 429)
                    or 500 <= int(status[1]) < 600
                    or "rate limit" in message.lower()
                ):
                    raise
            if attempt == API_ATTEMPTS - 1:
                raise
            print(f"GitHub API request failed; retry {attempt + 1}/{API_ATTEMPTS - 1}", flush=True)
            time.sleep(min(5 * 2**attempt, remaining(deadline)))


def output(**values):
    with open(os.environ["GITHUB_OUTPUT"], "a") as stream:
        for name, value in values.items():
            stream.write(f"{name}={value}\n")


def skip(reason):
    print(f"Staging skipped: {reason}")
    output(deploy="false")


def latest_run(pages, filename, sha):
    runs = [
        run
        for page in pages
        for run in page["workflow_runs"]
        if run["event"] == "push"
        and run["head_branch"] == "mv-go"
        and run["head_sha"] == sha
        and (run.get("head_repository") or {}).get("full_name") == REPOSITORY
        and run["name"] == WORKFLOWS[filename]
        and run["path"].split("@")[0] == f".github/workflows/{filename}"
    ]
    # Do not filter by success: a newer failed/in-progress rerun invalidates older success.
    return max(runs, key=lambda run: (run["created_at"], run["id"]), default=None)


def wait_for_ci(sha, deadline, wait=True):
    ci_seen = False
    while True:
        remaining(deadline)
        for filename, name in WORKFLOWS.items():
            pages = api(
                f"actions/workflows/{filename}/runs?head_sha={sha}&event=push&branch=mv-go&per_page=100",
                paginate=True, deadline=deadline,
            )
            remaining(deadline)
            run = latest_run(pages, filename, sha)
            if filename == "ci.yml":
                if run is None and not ci_seen:
                    print("CI has no push run after go-ci succeeded; path-filtered CI is not required.")
                    return
                ci_seen = True
            if run is not None and run["status"] == "completed":
                if run["conclusion"] != "success":
                    raise ValueError(f"{name} concluded {run['conclusion']} for {sha}")
                continue
            reason = f"{name} push run for {sha} is {run['status'] if run else 'not yet visible'}"
            break
        else:
            return
        if not wait:
            raise ValueError(f"{reason}; re-run all jobs after CI completes")
        print(f"Waiting: {reason}", flush=True)
        time.sleep(min(POLL_INTERVAL, remaining(deadline)))


def gate(event, event_name, workflow_ref, sha, admitted_sha=None, wait=True):
    repository = event["repository"]
    if repository["full_name"] != REPOSITORY or repository["fork"]:
        raise ValueError("only the upstream repository may deploy staging")
    if (
        event_name != "push"
        or workflow_ref != "refs/heads/mv-go"
        or event["ref"] != workflow_ref
        or event.get("deleted")
    ):
        raise ValueError("only pushes to mv-go may deploy staging")
    if not re.fullmatch(r"[0-9a-f]{40}", sha) or event["after"] != sha:
        raise ValueError("GITHUB_SHA must match the full pushed commit SHA")
    if admitted_sha and admitted_sha != sha:
        raise ValueError("candidate changed after admission")
    # The deploy recheck must not hold the deployment lock while waiting for a CI rerun.
    deadline = time.monotonic() + (GATE_TIMEOUT if wait else 5 * 60)
    tip = api("branches/mv-go", deadline=deadline)["commit"]["sha"]
    if api(f"compare/{sha}...{tip}", deadline=deadline)["status"] not in ("ahead", "identical"):
        raise ValueError("requested commit is not reachable from mv-go")
    wait_for_ci(sha, deadline, wait=wait)

    print(f"Staging candidate: {sha}")
    output(deploy="true", sha=sha)


def git(*args):
    return subprocess.check_output(["git", *args], text=True).strip()


def ancestor(older, newer):
    result = subprocess.run(["git", "merge-base", "--is-ancestor", older, newer], check=False)
    if result.returncode not in (0, 1):
        raise ValueError("cannot compare release ancestry")
    return result.returncode == 0


def live(status, sha):
    if not re.fullmatch(r"[0-9a-f]{40}", sha) or git("rev-parse", "HEAD") != sha:
        raise ValueError("checkout does not match the admitted SHA")
    if not ancestor(sha, "origin/mv-go"):
        raise ValueError("candidate is no longer reachable from mv-go")
    current = re.findall(r"^rollout: current: ([0-9a-f]{7,40})$", status, re.MULTILINE)
    history = re.findall(r"^rollout: history: \S+ ([0-9a-f]{7,40})$", status, re.MULTILINE)
    if (
        len(current) != 1
        or not history
        or history[-1] != current[0]
        or "not recorded as live" in status
        or "rollout: first deploy done:" not in status
    ):
        raise ValueError("VM must have a clean, confirmed live release and first-deploy marker; inspect --status")
    current_sha = git("rev-parse", "--verify", f"{current[0]}^{{commit}}")
    if current_sha == sha:
        return skip("this SHA is already live; use the operator pm2 reload for runtime env changes")
    if ancestor(sha, current_sha):
        return skip("a newer commit is already live")
    if not ancestor(current_sha, sha):
        raise ValueError("live release and candidate have diverged; operator reconciliation required")
    output(deploy="true")


def main():
    if sys.argv[1] in ("gate", "recheck"):
        gate(
            json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text()),
            os.environ["GITHUB_EVENT_NAME"],
            os.environ["GITHUB_REF"],
            os.environ["GITHUB_SHA"],
            os.environ.get("RELEASE_SHA"),
            wait=sys.argv[1] == "gate",
        )
    elif sys.argv[1] == "live":
        live(Path(sys.argv[2]).read_text(), os.environ["RELEASE_SHA"])
    else:
        raise ValueError("expected gate, recheck or live")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, OSError, subprocess.SubprocessError) as error:
        sys.exit(f"Staging refused: {error}")
