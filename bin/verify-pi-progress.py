"""Print only field names, counts and times from the newest request checkpoint."""

import json
import sys
import time
from pathlib import Path


def show(prefix: str, value: object) -> None:
    if isinstance(value, dict):
        for key, child in value.items():
            show(f"{prefix}{key}.", child)
        return
    name = prefix[:-1]
    if value is None:
        print(f"{name}: null")
    elif isinstance(value, bool) or not isinstance(value, (int, float)):
        print(f"{name}: <{type(value).__name__}>")
    else:
        print(f"{name}: {value}")


def main(home: Path) -> int:
    directory = home / "progress"
    files = (
        sorted(directory.glob("*.json"), key=lambda p: p.stat().st_mtime)
        if directory.is_dir()
        else []
    )
    if not files:
        print(f"no checkpoint found under {directory}")
        return 1
    record = json.loads(files[-1].read_text())
    show("", record)
    written = record.get("writtenAt")
    if isinstance(written, (int, float)) and not isinstance(written, bool):
        print(f"freshness_ms: {int(time.time() * 1000 - written)}")
    return 0


if __name__ == "__main__":
    sys.exit(main(Path(sys.argv[1])))
