#!/usr/bin/env python
"""Print per-directory backend coverage from coverage.py's JSON report.

Usage: python scripts/backend-coverage-summary.py main/app/backend/coverage.json
"""
import json
import pathlib
import sys

path = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else "coverage.json")
if not path.exists():
    print(f"coverage report missing at {path}")
    raise SystemExit(0)

data = json.loads(path.read_text(encoding="utf-8"))
groups = {}
for name, info in data["files"].items():
    top = name.replace("\\", "/").split("/")[0]
    bucket = groups.setdefault(top, [0, 0])
    bucket[0] += info["summary"]["num_statements"]
    bucket[1] += info["summary"]["missing_lines"]

print("### Backend coverage by directory\n")
print("| directory | covered | statements | % |")
print("|---|---|---|---|")
for top, (total, missing) in sorted(groups.items()):
    pct = 100 * (total - missing) / total if total else 100
    print(f"| {top} | {total - missing} | {total} | {pct:.1f}% |")
