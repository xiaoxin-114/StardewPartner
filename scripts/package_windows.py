"""Build the Windows distribution archive directly from this checkout."""

import sys
import tomllib
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

ROOT = Path(__file__).resolve().parents[1]


def main() -> None:
    version = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))["project"]["version"]
    if len(sys.argv) > 1 and sys.argv[1].split("-", 1)[0] != "v" + version:
        raise SystemExit("Release tag does not match the project version")
    files = [
        ROOT / name
        for name in (
            "README.md",
            "setup.cmd",
            "run.cmd",
            "requirements.lock",
            "pyproject.toml",
            "config.example.toml",
            "docs/architecture-and-roadmap.md",
            "scripts/run_dsh_companion.py",
        )
    ]
    files.extend(sorted((ROOT / "stardew_partner").glob("*.py")))
    files.extend(sorted((ROOT / "stardew_partner/prompts").glob("*.txt")))
    files.extend(sorted((ROOT / "dsh").glob("*")))
    folder = ROOT / "dist"
    folder.mkdir(exist_ok=True)
    path = folder / f"StardewPartner-windows-text-{version}.zip"
    with ZipFile(path, "w", ZIP_DEFLATED) as archive:
        for file in files:
            if file.is_file():
                archive.write(file, "StardewPartner/" + file.relative_to(ROOT).as_posix())
    print(path)


if __name__ == "__main__":
    main()
