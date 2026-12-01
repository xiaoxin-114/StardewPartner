"""Build the Windows source bundle with its precompiled UI, directly from this checkout."""

import sys
import tomllib
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

ROOT = Path(__file__).resolve().parents[1]


def main() -> None:
    version = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))["project"]["version"]
    if len(sys.argv) > 1 and sys.argv[1].split("-", 1)[0] != "v" + version:
        raise SystemExit("Release tag does not match the project version")
    files = [ROOT / name for name in ("README.md", "setup.cmd", "run.cmd", "requirements.lock",
                                      "pyproject.toml", "config.example.toml", "docs/main/stardew-partner-stage1/plan.md")]
    files.extend(sorted((ROOT / "stardew_partner").glob("*.py")))
    files.extend(sorted((ROOT / "stardew_partner/prompts").glob("*.txt")))
    frontend = ROOT / "frontend/dist"
    if not (frontend / "index.html").is_file() or not any((frontend / "assets").glob("*.js")):
        raise SystemExit("Build the frontend before packaging")
    files.extend(sorted(p for p in frontend.rglob("*") if p.is_file()))
    folder = ROOT / "dist"
    folder.mkdir(exist_ok=True)
    path = folder / f"StardewPartner-windows-text-{version}.zip"
    with ZipFile(path, "w", ZIP_DEFLATED) as archive:
        for file in files:
            archive.write(file, "StardewPartner/" + file.relative_to(ROOT).as_posix())
    print(path)


if __name__ == "__main__":
    main()
