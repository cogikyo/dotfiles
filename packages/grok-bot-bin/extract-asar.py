#!/usr/bin/env python3
"""Extract, pack, or patch an Electron asar archive."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import struct
import sys
import tempfile
from collections.abc import Callable
from pathlib import Path

_BLOCK_SIZE = 4 * 1024 * 1024


def _read_header(blob: bytes) -> tuple[dict, int]:
    pickle_size = struct.unpack_from("<I", blob, 4)[0]
    header_buf = blob[8 : 8 + pickle_size]
    json_len = struct.unpack_from("<I", header_buf, 4)[0]
    header = json.loads(header_buf[8 : 8 + json_len])
    return header, 8 + pickle_size


def _walk_extract(
    node: dict, prefix: str, dest: Path, blob: bytes, data_offset: int
) -> None:
    files = node.get("files")
    if files is not None:
        target = dest / prefix if prefix else dest
        target.mkdir(parents=True, exist_ok=True)
        for name, child in files.items():
            child_prefix = f"{prefix}/{name}" if prefix else name
            _walk_extract(child, child_prefix, dest, blob, data_offset)
        return

    path = dest / prefix
    path.parent.mkdir(parents=True, exist_ok=True)
    if node.get("unpacked"):
        return
    offset = int(node["offset"])
    size = int(node["size"])
    start = data_offset + offset
    path.write_bytes(blob[start : start + size])
    if node.get("executable"):
        os.chmod(path, 0o755)


def extract(asar_path: Path, dest: Path) -> None:
    blob = asar_path.read_bytes()
    header, data_offset = _read_header(blob)
    dest.mkdir(parents=True, exist_ok=True)
    _walk_extract(header, "", dest, blob, data_offset)


def unpacked_paths(asar_path: Path) -> set[str]:
    blob = asar_path.read_bytes()
    header, _ = _read_header(blob)
    found: set[str] = set()

    def walk(node: dict, prefix: str) -> None:
        files = node.get("files")
        if files is not None:
            for name, child in files.items():
                walk(child, f"{prefix}/{name}" if prefix else name)
            return
        if node.get("unpacked"):
            found.add(prefix)

    walk(header, "")
    return found


def _integrity(data: bytes) -> dict:
    blocks = [
        hashlib.sha256(data[i : i + _BLOCK_SIZE]).hexdigest()
        for i in range(0, max(len(data), 1), _BLOCK_SIZE)
    ]
    if not data:
        blocks = [hashlib.sha256(b"").hexdigest()]
    return {
        "algorithm": "SHA256",
        "hash": hashlib.sha256(data).hexdigest(),
        "blockSize": _BLOCK_SIZE,
        "blocks": blocks,
    }


def _pickle_string(payload: bytes) -> bytes:
    body = struct.pack("<I", len(payload)) + payload
    body += b"\x00" * ((4 - (len(body) % 4)) % 4)
    return struct.pack("<I", len(body)) + body


def pack(src: Path, asar_path: Path, unpacked: set[str]) -> None:
    files_header: dict = {"files": {}}
    blobs: list[bytes] = []
    offset = 0

    def ensure_dir(parts: list[str]) -> dict:
        node = files_header
        for part in parts:
            node = node["files"].setdefault(part, {"files": {}})
        return node

    for path in sorted(src.rglob("*")):
        if not path.is_file() or path.is_symlink():
            continue
        rel = path.relative_to(src).as_posix()
        data = path.read_bytes()
        entry: dict = {"size": len(data), "integrity": _integrity(data)}
        parent = ensure_dir(rel.split("/")[:-1]) if "/" in rel else files_header
        if rel in unpacked:
            entry["unpacked"] = True
        else:
            entry["offset"] = str(offset)
            blobs.append(data)
            offset += len(data)
        parent["files"][path.name] = entry

    header_json = json.dumps(files_header, separators=(",", ":")).encode()
    header_pickle = _pickle_string(header_json)
    prefix = struct.pack("<II", 4, len(header_pickle))
    asar_path.write_bytes(prefix + header_pickle + b"".join(blobs))


def _rewrite(
    asar_path: Path, unpacked_dir: Path, edit: Callable[[Path, set[str]], None]
) -> None:
    keep_unpacked = unpacked_paths(asar_path)
    with tempfile.TemporaryDirectory(prefix="asar-rewrite-") as tmp:
        dest = Path(tmp) / "app"
        extract(asar_path, dest)
        if unpacked_dir.is_dir():
            shutil.copytree(unpacked_dir, dest, dirs_exist_ok=True)
        edit(dest, keep_unpacked)
        pack(dest, asar_path, keep_unpacked)


def inject_tray(asar_path: Path, unpacked_dir: Path, tray_path: Path) -> None:
    """Keep the asar packed. Add a main-process wrapper and rewrite package.json."""

    def edit(dest: Path, _unpacked: set[str]) -> None:
        tray_dest = dest / "dist" / "electron-main" / "linux-tray.cjs"
        shutil.copyfile(tray_path, tray_dest)
        pkg_path = dest / "package.json"
        data = json.loads(pkg_path.read_text())
        data["main"] = "dist/electron-main/linux-tray.cjs"
        pkg_path.write_text(json.dumps(data, indent=2) + "\n")

    _rewrite(asar_path, unpacked_dir, edit)


_AWAY_PARK_GATE = "sand_desktop_away_park"
_GATE_CHECK = re.compile(rb"checkFeatureGate\(([\w$]+),[\w$]+\)\{")
_GATE_CONST = re.compile(rb'[\w$]+="' + _AWAY_PARK_GATE.encode() + rb'"')
_AWAY_RULE = re.compile(
    rb"(([\w$]+)\.isSuspended\|\|\2\.isScreenLocked)"
    rb"\|\|\2\.unfocusedSinceMs!==null&&[\w$]+-\2\.unfocusedSinceMs>=[\w$]+"
)


def _gate_off(text: bytes) -> bytes:
    sites = list(_GATE_CHECK.finditer(text))
    consts = list(_GATE_CONST.finditer(text))
    if len(sites) != 1 or len(consts) != 1:
        raise SystemExit(
            "disable-away-park: expected one checkFeatureGate(a,b){ definition "
            f"and one {_AWAY_PARK_GATE!r} constant in main-app.cjs; found "
            f"{len(sites)} and {len(consts)}. Re-check the app's away-park code."
        )
    match = sites[0]
    guard = b'if(%s==="%s")return!1;' % (match[1], _AWAY_PARK_GATE.encode())
    return text[: match.end()] + guard + text[match.end() :]


def _presence_rule(text: bytes) -> bytes:
    text, count = _AWAY_RULE.subn(rb"\1", text)
    if count != 1:
        raise SystemExit(
            "disable-away-park: expected one isSuspended||isScreenLocked||"
            f"unfocusedSinceMs away rule in main-app.cjs; found {count}. "
            "Re-check the app's presence code."
        )
    return text


def disable_away_park(asar_path: Path, unpacked_dir: Path) -> None:
    def edit(dest: Path, unpacked: set[str]) -> None:
        rel = "dist/electron-main/main-app.cjs"
        if rel in unpacked:
            raise SystemExit(
                f"disable-away-park: {rel} is unpacked; patch would be lost"
            )
        path = dest / rel
        path.write_bytes(_presence_rule(_gate_off(path.read_bytes())))

    _rewrite(asar_path, unpacked_dir, edit)


def main() -> int:
    if len(sys.argv) == 3:
        extract(Path(sys.argv[1]), Path(sys.argv[2]))
        return 0
    if len(sys.argv) == 5 and sys.argv[1] == "inject-tray":
        inject_tray(Path(sys.argv[2]), Path(sys.argv[3]), Path(sys.argv[4]))
        return 0
    if len(sys.argv) == 4 and sys.argv[1] == "disable-away-park":
        disable_away_park(Path(sys.argv[2]), Path(sys.argv[3]))
        return 0
    print(
        "usage:\n"
        f"  {sys.argv[0]} <archive.asar> <dest-dir>\n"
        f"  {sys.argv[0]} inject-tray <archive.asar> <asar.unpacked> <linux-tray.cjs>\n"
        f"  {sys.argv[0]} disable-away-park <archive.asar> <asar.unpacked>",
        file=sys.stderr,
    )
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
