"""Sandbox entrypoint for predicted-perps-week-01.

The make.fun grader runs this file twice in a network-isolated container.
Its only job is to copy the bind-by-receipt file PREDICTED.json from the
repository root (mounted at /bot) to /output/PREDICTED.json, byte for
byte, so the house can verify the signed receipt and read the bound
agent's window snapshot from predicted.gg. The live trading bot lives in
node/bot.mjs and runs on the entrant's own machine; nothing here trades,
reads secrets, or touches the network.
"""

from __future__ import annotations

import json
import os
import sys


def copy_bind_receipt(source_dir: str, output_dir: str) -> int:
    """Copy PREDICTED.json unchanged; return a process exit code."""
    source = os.path.join(source_dir, "PREDICTED.json")
    target = os.path.join(output_dir, "PREDICTED.json")
    try:
        with open(source, "rb") as handle:
            payload = handle.read()
    except OSError as exc:
        print(f"cannot read {source}: {exc}", file=sys.stderr)
        return 1
    if not payload.strip():
        print(f"{source} is empty; refusing to emit an empty bind file", file=sys.stderr)
        return 1
    # Read-only sanity check: the bytes are copied unchanged either way,
    # but a bind file without a handle or signed receipt is worth a loud
    # log line. A parse failure still copies, so the house scorer sees
    # exactly what was committed and can judge it itself.
    try:
        doc = json.loads(payload.decode("utf-8"))
        handle = doc.get("handle")
        signature = (doc.get("receipt") or {}).get("signature")
        print(f"bind file: handle={handle!r} signed={'yes' if signature else 'NO'}")
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        print(f"warning: {source} is not valid UTF-8 JSON ({exc}); copying as-is", file=sys.stderr)
    try:
        os.makedirs(output_dir, exist_ok=True)
        with open(target, "wb") as handle:
            handle.write(payload)
    except OSError as exc:
        print(f"cannot write {target}: {exc}", file=sys.stderr)
        return 1
    print(f"copied {len(payload)} bytes of PREDICTED.json to {target}")
    return 0


def main() -> int:
    repo_dir = os.environ.get("MAKEFUN_BOT_DIR", "/bot")
    output_dir = os.environ.get("MAKEFUN_OUTPUT_DIR", "/output")
    return copy_bind_receipt(repo_dir, output_dir)


if __name__ == "__main__":
    raise SystemExit(main())
