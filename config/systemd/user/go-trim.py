import errno
import fcntl
import os
import re
import stat
import subprocess
import time
from contextlib import ExitStack
from pathlib import Path
from tempfile import NamedTemporaryFile


SHARDS = 16
TARGET = 50_000_000_000 // SHARDS
DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
BATCH = 1024


def output(*cmd):
    return subprocess.check_output(cmd, text=True, timeout=10).strip()


def pressure():
    some = Path("/proc/pressure/io").read_text().splitlines()[0]
    return float(some.split("avg10=")[1].split()[0]) >= 10


def busy():
    if pressure():
        return "io"
    if any(
        path.endswith(("/timed.lock", "/timed.next", "-heavy.lock"))
        for path in output("lslocks", "-nruo", "PATH").splitlines()
    ):
        return "locked"
    units = (
        "list-units",
        "--no-legend",
        "--plain",
        "--state=activating,active,deactivating",
    )
    if output("systemctl", *units, "nix-gc.service", "systemd-tmpfiles-clean.service"):
        return "maintenance"
    if output(
        "systemctl", "--user", *units, "backup-*.service", "trash-expire.service"
    ):
        return "backup"
    slices = output(
        "systemctl", "--user", "show", "--value", "-p", "Slice", "turn-*.scope"
    )
    if set(slices.split()) - {"background.slice"}:
        return "timed"
    drivers = set()
    testing = set()
    other = set()
    for line in output("ps", "-eo", "pid=,ppid=,etimes=,comm=").splitlines():
        pid, parent, age, *names = line.split(maxsplit=3)
        name = names[0] if names else ""
        if name in {"compile", "link", "asm", "cgo", "vet"}:
            return "build"
        if re.fullmatch(r"go([0-9][0-9.a-z-]*)?", name):
            if int(age) >= 3 * 3600:
                return "build"
            drivers.add(pid)
        if name.endswith(".test"):
            testing.add(parent)
        else:
            other.add(parent)
    if drivers - testing or drivers & other:
        return "build"


def wait(deadline):
    reason = "time"
    while time.monotonic() < deadline:
        reason = busy() or ("io" if pressure() else None)
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return reason or "time"
        if not reason:
            return
        time.sleep(min(5, remaining))
    return reason


def entry(bucket, name, remove=None):
    try:
        parent, leaf = bucket, name
        info = file = os.stat(name, dir_fd=bucket, follow_symlinks=False)
        with ExitStack() as stack:
            if stat.S_ISDIR(info.st_mode) and name.endswith("-d"):
                parent = os.open(name, DIRECTORY, dir_fd=bucket)
                stack.callback(os.close, parent)
                children = os.listdir(parent)
                if len(children) != 1:
                    return
                leaf = children[0]
                file = os.stat(leaf, dir_fd=parent, follow_symlinks=False)
            if not stat.S_ISREG(file.st_mode):
                return
            used = max(info.st_mtime_ns, file.st_mtime_ns)
            data = (used, file.st_size, info.st_ino, file.st_ino)
            if remove is not None:
                if data != remove:
                    return
                os.unlink(leaf, dir_fd=parent)
                if parent != bucket:
                    try:
                        os.rmdir(name, dir_fd=bucket)
                    except OSError as exc:
                        if exc.errno != errno.ENOTEMPTY:
                            raise
            return data
    except FileNotFoundError:
        return


def measure(shard, stack, deadline):
    entries = []
    next_check = time.monotonic() + 3
    for index in range(shard, 256, SHARDS):
        prefix = f"{index:02x}"
        try:
            bucket = os.open(prefix, DIRECTORY)
        except FileNotFoundError:
            continue
        stack.callback(os.close, bucket)
        pattern = re.compile(prefix + r"[0-9a-f]{62}-[ad]")
        names = os.listdir(bucket)
        for n in range(0, len(names), 512):
            start = time.monotonic()
            if start >= deadline:
                return None, "scan-limit"
            if start >= next_check or pressure():
                if reason := wait(deadline):
                    return None, reason
                start = time.monotonic()
                next_check = start + 3
            for name in names[n : n + 512]:
                if pattern.fullmatch(name) and (data := entry(bucket, name)):
                    entries.append((data, bucket, name))
            time.sleep(min(3, max(0.05, 15 * (time.monotonic() - start))))
    entries.sort()
    return entries, None


def stamp():
    fd = os.open(
        "trim.txt", os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o644
    )
    with os.fdopen(fd, "w") as f:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError("unexpected Go trim stamp")
        fcntl.flock(fd, fcntl.LOCK_EX)
        f.write(f"{int(time.time())}\n")
        f.truncate()


def run():
    deadline = time.monotonic() + 9 * 60
    result, reason = "error", "failure"
    shard, size, removed, due = 0, -1, 0, -1
    lock = None
    try:
        cache = Path.home() / ".cache/go-build"
        if cache.resolve() != cache:
            raise ValueError("unexpected Go cache path")
        lock = os.open(cache, DIRECTORY)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            result, reason = "busy", "overlap"
            return
        os.fchdir(lock)
        stamp()
        cursor = Path("trim.shard")
        if cursor.exists():
            shard = int(cursor.read_text())
            if not 0 <= shard < SHARDS:
                raise ValueError("invalid Go cache shard")
        if conflict := wait(deadline):
            result, reason = "busy", conflict
            return
        uuid = output("findmnt", "-no", "UUID", "-T", ".")
        stats = Path("/sys/fs/btrfs") / uuid / "commit_stats"

        def committed():
            return int(stats.read_text().split("total_commit_ms ")[1].split()[0])

        cutoff = time.time_ns() - 4 * 3600 * 10**9
        with ExitStack() as stack:
            entries, conflict = measure(shard, stack, deadline)
            with NamedTemporaryFile("w", dir=".", delete_on_close=False) as f:
                f.write(str((shard + 1) % SHARDS))
                f.close()
                os.replace(f.name, cursor)
            if conflict:
                result, reason = "busy", conflict
                return
            size = sum(data[1] for data, _, _ in entries)
            eligible = sum(data[1] for data, _, _ in entries if data[0] < cutoff)
            due = min(eligible, max(size - TARGET, 0))
            for start in range(0, len(entries), BATCH):
                if due == 0:
                    break
                if conflict := wait(deadline):
                    result, reason = "partial", conflict
                    return
                before = committed()
                count = 0
                for data, bucket, name in entries[start : start + BATCH]:
                    if due == 0 or data[0] >= cutoff:
                        break
                    if entry(bucket, name, data):
                        count += 1
                        removed += data[1]
                    eligible -= data[1]
                    due = min(eligible, max(size - removed - TARGET, 0))
                if not count:
                    continue
                while (ms := committed() - before) == 0:
                    if time.monotonic() >= deadline:
                        result, reason = ("partial" if due else "done"), "commit-wait"
                        return
                    time.sleep(1)
                print(f"{count} entries, {ms} ms of commits")
                if ms >= 3000:
                    result, reason = "pressure", "commit"
                    raise SystemExit(1)
                time.sleep(min(1 + ms / 100, max(0, deadline - time.monotonic())))
            result, reason = (
                "done",
                ("protected" if size - removed > TARGET else "target"),
            )
    finally:
        if lock is not None:
            os.close(lock)
        print(
            f"go-trim result={result} shard={shard} bytes={size} removed={removed} due={due} reason={reason}"
        )


if __name__ == "__main__":
    run()
