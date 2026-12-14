#!/usr/bin/env python3
"""Reproduce/verify the vendored engine against its pinned upstream commit.

Usage: python scripts/prepare_bundle.py --upstream <PaperBanana checkout> [--verify]
Only baseline files are updated. Client-owned config, skill and packaging assets stay.
"""
import argparse
import json
import subprocess
import tempfile
from pathlib import Path

COMMIT = "9ceea039be86dd40294361856a4b7bf097d9e2b7"
BUNDLE = Path(__file__).resolve().parent.parent
DIRECTORIES = ("agents/", "utils/", "prompts/", "style_guides/", "skill/")
FILES = ("scripts/prepare_bench.py", "requirements.txt", "LICENSE", "NOTICE", "README.md")
EXCLUDED = ("skill/SKILL.md", "skill/clawhub.json")
# Removed from README.md at the project owner's request: the disclaimer and acknowledgments.
README_SECTIONS = (("\n## Community Supports\n", "\n## License\n"), ("\n## Disclaimer\n", "\n## Star History\n"))
README_TEXT = (
    " Many thanks to the Hugging Face team for their support.",
    "- **2026-03-11**: Added Contributors section with all-contributors bot support.\n",
)


def owner_readme(content):
    for heading, following in README_SECTIONS:
        start = content.index(heading.encode()) + 1
        end = content.index(following.encode(), start) + 1
        content = content[:start] + content[end:]
    for text in README_TEXT:
        if text.encode() not in content:
            raise SystemExit(f"README text not found: {text.strip()}")
        content = content.replace(text.encode(), b"")
    return content


def prepare(upstream, verify):
    manifest = json.loads((BUNDLE / "skill/bundle.json").read_text(encoding="utf-8"))
    if manifest["commit"] != COMMIT or manifest["upstream"] != "https://github.com/dwzhu-pku/PaperBanana":
        raise SystemExit("PaperBanana provenance mismatch")
    paths = subprocess.check_output(
        ["git", "-C", str(upstream), "ls-tree", "-r", "--name-only", COMMIT], text=True
    ).splitlines()
    with tempfile.TemporaryDirectory(prefix="paperbanana-baseline-") as temporary:
        stage = Path(temporary)
        selected = [p for p in paths if (p in FILES or p.startswith(DIRECTORIES)) and p not in EXCLUDED]
        for name in selected:
            content = subprocess.check_output(["git", "-C", str(upstream), "show", f"{COMMIT}:{name}"])
            if name == "README.md":
                content = owner_readme(content)
            target = stage / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(content)
        subprocess.run(["git", "apply", "--check", str(BUNDLE / "scripts/paperbanana-engine.patch")], cwd=stage, check=True)
        subprocess.run(["git", "apply", str(BUNDLE / "scripts/paperbanana-engine.patch")], cwd=stage, check=True)
        for name in selected:
            content = (stage / name).read_bytes()
            if verify:
                # Git may check out text as CRLF on Windows; compare logical lines.
                if (BUNDLE / name).read_bytes().replace(b"\r\n", b"\n") != content.replace(b"\r\n", b"\n"):
                    raise SystemExit(f"Vendored file differs from pinned source + patch: {name}")
            else:
                (BUNDLE / name).parent.mkdir(parents=True, exist_ok=True)
                (BUNDLE / name).write_bytes(content)
        allowed_python = set(selected) | {"skill/list_models.py", "skill/cloud.py", "scripts/prepare_bundle.py"}
        unexpected = [str(p.relative_to(BUNDLE)) for p in BUNDLE.rglob("*.py")
                      if p.relative_to(BUNDLE).as_posix() not in allowed_python]
        if unexpected:
            raise SystemExit(f"Unreviewed Python files in bundle: {unexpected}")
        print(f"{'Verified' if verify else 'Prepared'} {len(selected)} files at {COMMIT}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--upstream", type=Path, required=True)
    parser.add_argument("--verify", action="store_true")
    args = parser.parse_args()
    prepare(args.upstream, args.verify)
