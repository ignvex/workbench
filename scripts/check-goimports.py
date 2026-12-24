#!/usr/bin/env python3
"""检查 import 分组顺序：标准库 → 内部包 → 第三方库。"""

from pathlib import Path
import re
import sys

ORDER = {"std": 0, "internal": 1, "third": 2}


def classify(path: str) -> str:
    if "." not in path.split("/")[0]:
        return "std"
    if path.startswith("github.com/ignvex/workbench"):
        return "internal"
    return "third"


def main() -> int:
    bad: list[str] = []
    for p in sorted(Path(".").rglob("*.go")):
        if "node_modules" in p.parts:
            continue
        m = re.search(r"import \(\n(.*?)\n\)", p.read_text(encoding="utf-8"), re.S)
        if not m:
            continue

        seq: list[str] = []
        for raw_line in m.group(1).split("\n"):
            line = raw_line.strip()
            if not line:
                continue
            mm = re.match(r'(?:\w+\s+)?"([^"]+)"', line)
            if mm:
                seq.append(classify(mm.group(1)))

        nums = [ORDER[g] for g in seq]
        if nums != sorted(nums):
            joined = " -> ".join(seq)
            bad.append(f"  {p}: {joined}")

    if bad:
        print("\n".join(bad))
        print(f"共 {len(bad)} 个文件 import 分组顺序不合规")
        return 1
    print("  OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
