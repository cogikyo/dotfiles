"""Ask Colab's public API for a machine, take over a running one, or set the API up.

Runs in the pinned CLI's environment and registers machines in the CLI's own store.
"""

import contextlib
import fcntl
import json
import os
import pwd
import re
import secrets
import sys
import time
import uuid
from pathlib import Path

import requests
from colab_cli.client import ColabRequestError
from colab_cli.common import state
from colab_cli.state import SessionState
from google.auth.exceptions import TransportError
from google.auth.transport.requests import AuthorizedSession

COLAB = "https://colaboratory.googleapis.com"
PROJECTS = "https://cloudresourcemanager.googleapis.com/v1"
SERVICES = "https://serviceusage.googleapis.com/v1"
SERVICE = "colaboratory.googleapis.com"

UNTOUCHED, REFUSED, BANNED, REJECTED = 69, 75, 77, 78
GRANT = 300
LATE = 600
INTERVAL = 600
MARGIN = 120
SHARED = Path(pwd.getpwuid(os.getuid()).pw_dir) / ".local/state/colab-requests"
DROPPED = (requests.RequestException, TransportError)
UNREAD = (*DROPPED, ColabRequestError, ValueError)
CODES = {
    3: "INVALID_ARGUMENT",
    5: "NOT_FOUND",
    6: "ALREADY_EXISTS",
    7: "PERMISSION_DENIED",
    8: "RESOURCE_EXHAUSTED",
    9: "FAILED_PRECONDITION",
    14: "UNAVAILABLE",
    16: "UNAUTHENTICATED",
}
WRONG = {"INVALID_ARGUMENT", "NOT_FOUND", "PERMISSION_DENIED", "UNAUTHENTICATED"}
BUSY = {"FAILED_PRECONDITION", "RESOURCE_EXHAUSTED", "UNAVAILABLE"}


def say(text):
    print(f"job.sh: {text}", file=sys.stderr, flush=True)


def fail(text, code=1):
    say(text)
    sys.exit(code)


def fields(job):
    lines = (job / "job.env").read_text().splitlines()
    return dict(line.split("=", 1) for line in lines)


def note(job, **values):
    with (job / "job.env").open("a") as f:
        f.writelines(f"{k}={v}\n" for k, v in values.items())
        f.flush()
        os.fsync(f.fileno())


def watch_for_ban(reply, *_, **__):
    """Record a ban found anywhere in any answer, for every later request to see."""
    if re.search(r'DENYLISTED|"outcome"\s*:\s*"?5\b', reply.text):
        SHARED.mkdir(parents=True, exist_ok=True)
        with contextlib.suppress(FileExistsError), (SHARED / "banned").open("x") as f:
            f.write(f"{time.strftime('%F %R')} Colab blocked this account\n")


def stop_if_banned():
    if (SHARED / "banned").exists():
        fail(f"banned: {(SHARED / 'banned').read_text().strip()}", BANNED)


@contextlib.contextmanager
def alone():
    """Hold the only right to ask, or to clear up after asking, on this computer."""
    SHARED.mkdir(parents=True, exist_ok=True)
    with (SHARED / "lock").open("a") as f:
        fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


class Receipt:
    """One request that may still produce a machine, kept until that is ruled out."""

    def __init__(self, runtime):
        self.runtime = runtime
        self.path = SHARED / "receipts" / runtime

    @staticmethod
    def every():
        return [Receipt(p.name) for p in sorted((SHARED / "receipts").glob("r-*"))]

    def write(self, **values):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.path.open("a") as f:
            f.write(json.dumps(values) + "\n")
            f.flush()
            os.fsync(f.fileno())
        folder = os.open(self.path.parent, os.O_DIRECTORY)
        os.fsync(folder)
        os.close(folder)

    def clear(self, project):
        """Delete the machine and say whether it is gone and can no longer appear."""
        settled = True
        if self.path.exists():
            lines = self.path.read_text().splitlines()
            kept = {k: v for line in lines for k, v in json.loads(line).items()}
            if "operation" in kept:
                status, body = send("GET", f"{COLAB}/v1/{kept['operation']}", project)
                settled = status == 404 or (status == 200 and body.get("done", False))
            else:
                settled = time.time() >= kept["requested"] + LATE
        url = f"{COLAB}/v1beta/runtimes/{self.runtime}"
        deleted, _ = send("DELETE", url, project, params={"allowMissing": "true"})
        found, _ = send("GET", url, project)
        gone = deleted in (200, 404) and found == 404
        if gone and settled:
            self.path.unlink(missing_ok=True)
        return gone, settled


def send(method, url, project=None, timeout=60, session=None, **kwargs):
    """Return the HTTP status and the JSON body, which is empty when there is none."""
    headers = {"Accept": "application/json", "X-Colab-Client-Agent": "colab-cli"}
    if project:
        headers["X-Goog-User-Project"] = project
    reply = (session or state.client.session).request(
        method, url, headers=headers, timeout=timeout, **kwargs
    )
    try:
        body = reply.json()
    except ValueError:
        body = {}
    return reply.status_code, body if isinstance(body, dict) else {}


def explain(error):
    """Return the error's canonical name and Colab's own words for it."""
    name = error.get("status") or CODES.get(error.get("code"), str(error.get("code")))
    reasons = [d["reason"] for d in error.get("details") or [] if d.get("reason")]
    text = " ".join(str(error.get("message") or "no message").split())
    return name, f"{'/'.join(reasons) or name}: {text}"


def answer(project, runtime, error):
    """Exit with what a final error means, once nothing is confirmed to exist."""
    name, words = explain(error)
    status, _ = send("GET", f"{COLAB}/v1beta/runtimes/{runtime}", project)
    stop_if_banned()
    if status != 404:
        fail(f"unclear: {words}, but the machine check returned HTTP {status}")
    if name in WRONG:
        fail(f"rejected: {words}", REJECTED)
    fail(f"refused: {words}", REFUSED)


def spec(project, gpu, high):
    status, body = send("GET", f"{COLAB}/v1beta/runtimespecs", project)
    stop_if_banned()
    if status != 200:
        error = body.get("error", {"code": status})
        _, words = explain(error)
        if status >= 500 or status == 429:
            fail(f"refused: nothing was asked, {words}", REFUSED)
        fail(f"rejected: {words}", REJECTED)
    model = "NONE" if gpu == "CPU" else gpu
    keys = {
        s["key"]["shape"]: s["key"]
        for s in body.get("runtimeSpecs", [])
        if s.get("eligible") and s["key"]["accelerator"] == model
    }
    if not keys:
        fail(f"rejected: this account is not eligible for {gpu}", REJECTED)
    if len(keys) == 1:
        return next(iter(keys.values()))
    shape = "SHAPE_HIGHMEM" if high else "SHAPE_STANDARD"
    return keys[shape]


def settle(project, operation):
    """Wait until Colab answers the request, or exit when it takes too long."""
    until = time.monotonic() + GRANT
    while not operation.get("done"):
        left = int(until - time.monotonic())
        if left <= 0:
            fail(f"unclear: Colab gave no answer within {GRANT} s")
        say(f"waiting up to {left} s for Colab's answer")
        began = time.monotonic()
        try:
            status, body = send(
                "GET",
                f"{COLAB}/v1/{operation['name']}:wait",
                project,
                timeout=min(left, 200) + 30,
                params={"timeout": f"{min(left, 200)}s"},
            )
        except DROPPED:
            status = None
        stop_if_banned()
        if status == 200:
            operation = body
        elif status is not None and status < 500 and status != 429:
            fail(f"unclear: waiting for the answer returned HTTP {status}")
        if not operation.get("done"):
            time.sleep(max(0, 5 - (time.monotonic() - began)))
    return operation


def register(job, machine):
    proxy = machine.runtime_proxy_info
    note(job, endpoint=machine.endpoint)
    state.store.add(
        SessionState(
            name=job.name,
            endpoint=machine.endpoint,
            url=proxy.url,
            token=proxy.token,
            token_expires_at=proxy.expires_at(),
            variant=machine.variant.name,
            accelerator=machine.accelerator.value,
            machine_shape=machine.machine_shape.name,
        )
    )


def model(machine):
    return machine.accelerator.value.replace("NONE", "CPU")


def running():
    """Every machine on the account that has a GPU or TPU."""
    return [m for m in state.client.list_assignments() if model(m) != "CPU"]


def names(machines):
    return ", ".join(f"{m.endpoint} ({model(m)})" for m in machines) or "none"


def ready(project, gpu, high):
    """Return the machine to ask for, or exit when it is not safe to ask now."""
    key = spec(project, gpu, high)
    for receipt in Receipt.every():
        left = left_of(receipt, project)
        if left:
            fail(f"refused: nothing was asked, {left}", REFUSED)
    if gpu == "CPU":
        return key
    asked = SHARED / "requested"
    since = time.time() - asked.stat().st_mtime if asked.exists() else INTERVAL
    if since < INTERVAL:
        fail(
            f"refused: nothing was asked, the last request was {since:.0f} s ago",
            REFUSED,
        )
    held = running()
    if held:
        fail(f"refused: nothing was asked, already running: {names(held)}", REFUSED)
    return key


def request(job, project, gpu, high):
    stop_if_banned()
    try:
        key = ready(project, gpu, high)
    except UNREAD as e:
        stop_if_banned()
        fail(f"refused: nothing was asked, no reply ({type(e).__name__})", REFUSED)
    stop_if_banned()
    request_id = str(uuid.uuid4())
    runtime = f"r-{request_id}"
    receipt = Receipt(runtime)
    receipt.write(requested=time.time())
    note(job, runtime=runtime)
    if gpu != "CPU":
        (SHARED / "requested").touch()
    try:
        status, body = send(
            "POST",
            f"{COLAB}/v1beta/runtimes",
            project,
            timeout=240,
            session=once(),
            params={"runtimeId": runtime, "requestId": request_id},
            json={"runtimeSpec": key},
        )
    except DROPPED as e:
        fail(f"unclear: no reply to the request ({type(e).__name__})")
    stop_if_banned()
    if status != 200:
        error = body.get("error", {})
        name, words = explain(error or {"code": status})
        if name in WRONG | BUSY:
            answer(project, runtime, error)
        fail(f"unclear: HTTP {status}, {words}")
    if body.get("name"):
        receipt.write(operation=body["name"])
    result = settle(project, body)
    stop_if_banned()
    if result.get("error"):
        answer(project, runtime, result["error"])
    url = result["response"]["connectionInfo"]["url"].rstrip("/")
    for _ in range(6):
        try:
            machines = state.client.list_assignments()
        except UNREAD:
            machines = []
        for machine in machines:
            if machine.runtime_proxy_info.url.rstrip("/") == url:
                if model(machine) != gpu:
                    fail(f"unclear: asked for {gpu} and got {model(machine)}")
                register(job, machine)
                receipt.path.unlink()
                return
        time.sleep(5)
    fail("unclear: Colab granted a machine that its session list does not show")


def once():
    """A session that never repeats a request by itself, even after a 401."""
    session = AuthorizedSession(
        state.client.session.credentials, max_refresh_attempts=0
    )
    session.hooks["response"].append(watch_for_ban)
    return session


def adopt(job, endpoint, gpu):
    def leave(why):
        fail(f"not adopted: {why}; nothing was changed", UNTOUCHED)

    stop_if_banned()
    try:
        machines = {m.endpoint: m for m in state.client.list_assignments()}
    except UNREAD as e:
        leave(f"cannot list the running machines ({type(e).__name__})")
    machine = machines.get(endpoint)
    if not machine:
        leave(f"{endpoint} is not running; running now: {names(machines.values())}")
    if model(machine) != gpu:
        leave(f"{endpoint} has {model(machine)}, not {gpu}")
    for held in state.store.list().values():
        if held.endpoint == endpoint:
            leave(f"{endpoint} is already registered here as {held.name}")
    proxy = machine.runtime_proxy_info
    try:
        reply = requests.get(
            f"{proxy.url.rstrip('/')}/api/contents/content/job",
            params={"content": "0", "authuser": "0"},
            headers={
                "X-Colab-Client-Agent": "colab-cli",
                "X-Colab-Runtime-Proxy-Token": proxy.token,
            },
            timeout=60,
        )
    except requests.RequestException as e:
        leave(f"{endpoint} does not answer ({type(e).__name__})")
    if reply.status_code == 200:
        leave(f"{endpoint} already holds a job in /content/job")
    if reply.status_code != 404:
        leave(f"{endpoint} does not answer (HTTP {reply.status_code})")
    register(job, machine)


def track(job):
    """Name the job's machine in the CLI again after the CLI dropped it."""
    endpoint = fields(job)["endpoint"]
    for machine in state.client.list_assignments():
        if machine.endpoint == endpoint:
            register(job, machine)


def until_clear(clear):
    """Repeat a clean-up until it says nothing is left, or exit with what is."""
    until = time.time() + LATE + MARGIN
    while True:
        try:
            left = clear()
        except (*UNREAD, BlockingIOError) as e:
            left = f"no reply ({type(e).__name__})"
        if not left:
            return
        if time.time() >= until:
            fail(f"cannot confirm the clean-up: {left}")
        time.sleep(10)


def left_of(receipt, project):
    gone, settled = receipt.clear(project)
    if not gone:
        return f"{receipt.runtime} is still there"
    return None if settled else f"{receipt.runtime} could still appear"


def release(job, project):
    """Delete the machine by ID, including one Colab is still creating."""
    receipt = Receipt(fields(job)["runtime"])
    until_clear(lambda: left_of(receipt, project))
    state.store.remove(job.name)


def clear_up(project):
    """Rule out a late machine from every past request, then say what is running."""

    def clear():
        with alone():
            left = [left_of(r, project) for r in Receipt.every()]
        return "; ".join(x for x in left if x)

    until_clear(clear)
    held = []

    def look():
        held[:] = running()

    until_clear(look)
    print(f"GPU machines running: {names(held)}")


def finish(base, operation):
    """Wait for a Google Cloud operation and exit with Google's words if it failed."""
    until = time.monotonic() + 180
    while not operation.get("done"):
        if time.monotonic() > until:
            fail("Google Cloud did not finish within 3 minutes; run setup again")
        time.sleep(3)
        operation = cloud("GET", f"{base}/{operation['name']}")
    if operation.get("error"):
        fail(explain(operation["error"])[1])


def cloud(method, url, **kwargs):
    status, body = send(method, url, **kwargs)
    if status != 200:
        fail(explain(body.get("error", {"code": status}))[1])
    return body


def setup(path, project):
    account = cloud("GET", "https://openidconnect.googleapis.com/v1/userinfo")
    create = not project
    project = project or f"colab-jobs-{secrets.token_hex(4)}"
    made = "creates the Google Cloud project" if create else "uses your project"
    print(
        f"Signed in as {account.get('email')}.\n"
        f"This {made} {project} and turns on the Colab API in it.\n"
        "It costs nothing and needs no billing account or new sign-in.\n"
        "Colab machines still use your compute units."
    )
    if input("Continue? [y/N] ").strip().lower() not in ("y", "yes"):
        fail("nothing was changed")
    if create:
        body = {"projectId": project, "name": "Colab jobs"}
        finish(PROJECTS, cloud("POST", f"{PROJECTS}/projects", json=body))
        print(f"Created {project}.")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(project + "\n")
    service = f"{SERVICES}/projects/{project}/services/{SERVICE}"
    for _ in range(12):
        status, body = send("POST", f"{service}:enable", json={})
        if status == 200:
            break
        time.sleep(5)
    else:
        fail(explain(body.get("error", {"code": status}))[1])
    finish(SERVICES, body)
    print("Turned on the Colab API; waiting until it answers.")
    until = time.monotonic() + 600
    while True:
        status, body = send("GET", f"{COLAB}/v1beta/runtimespecs", project)
        if status == 200:
            break
        if time.monotonic() > until:
            fail(explain(body.get("error", {"code": status}))[1])
        time.sleep(10)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(project + "\n")
    models = sorted(
        {s["key"]["accelerator"] for s in body["runtimeSpecs"] if s.get("eligible")}
        - {"NONE"}
    )
    print(f"Ready. Colab says you can ask for: {', '.join(models)}")


def main(command, *args):
    state.client.session.hooks["response"].append(watch_for_ban)
    if command == "setup":
        path, *project = args
        path = Path(path)
        saved = path.read_text().strip() if path.is_file() else ""
        setup(path, project[0] if project else saved)
    elif command == "request":
        job, project, gpu, high = args
        try:
            with alone():
                request(Path(job), project, gpu, high == "high")
        except BlockingIOError:
            fail("refused: nothing was asked, another request is under way", REFUSED)
        print("[colab] Session READY.", flush=True)
    elif command == "adopt":
        job, endpoint, gpu = args
        adopt(Path(job), endpoint, gpu)
        print("[colab] Session READY.", flush=True)
    elif command == "track":
        track(Path(*args))
    elif command == "settle":
        clear_up(*args)
    elif command == "release":
        job, project = args
        release(Path(job), project)


if __name__ == "__main__":
    main(*sys.argv[1:])
