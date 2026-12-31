import argparse
import hashlib
import json
import subprocess
import tempfile
import zipfile
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
INDEX = ROOT / "index.json"


def read_index():
    if not INDEX.exists():
        return {}
    try:
        entries = json.loads(INDEX.read_text(encoding="utf-8"))["plugins"]
        if not isinstance(entries, list):
            raise ValueError
        plugins = {entry["id"]: entry for entry in entries}
        if len(plugins) != len(entries) or not all(isinstance(key, str) for key in plugins):
            raise ValueError
        return plugins
    except (ValueError, KeyError, TypeError) as error:
        raise SystemExit("cannot read index.json. Check the list of plugins.") from error


def pack(nodi, directory, archive):
    # pack checks every file named in backend.main, including native programs.
    try:
        subprocess.run(
            [nodi, "plugin", "pack", directory, "-o", archive],
            stdout=subprocess.DEVNULL, check=True,
        )
    except FileNotFoundError:
        raise SystemExit(f"cannot find {nodi}. Give the path to nodi with --nodi PATH.")
    with zipfile.ZipFile(archive) as package:
        manifest = json.loads(package.read("manifest.json"))
    if manifest["id"] != f"nodihq.{directory.name}":
        raise SystemExit(f"the plugin ID in {directory} must be nodihq.{directory.name}.")

    entry = {key: manifest[key] for key in ("id", "name", "version", "description")}
    entry["size"] = archive.stat().st_size
    digest = hashlib.sha256()
    with archive.open("rb") as source:
        while block := source.read(1024 * 1024):
            digest.update(block)
    entry["hash"] = digest.hexdigest()
    return entry


def main():
    parser = argparse.ArgumentParser(description="Pack plugins and update index.json.")
    parser.add_argument("directories", nargs="+", type=Path, metavar="DIRECTORY")
    parser.add_argument("--nodi", default="nodi", metavar="PATH")
    parser.add_argument("--output", type=Path, default=ROOT / "bin", metavar="DIR")
    args = parser.parse_args()

    plugins = read_index()
    args.output.mkdir(parents=True, exist_ok=True)
    releases = []
    # pack requires a new file. Keep existing packages until all plugins pass.
    with tempfile.TemporaryDirectory(dir=args.output) as staging:
        for directory in args.directories:
            name = directory.name
            if not name or "." in name:
                raise SystemExit(f"{directory} is not a valid plugin directory name.")
            archive = Path(staging) / f"{name}.zip"
            entry = pack(args.nodi, directory, archive)
            plugins[entry["id"]] = entry
            version = entry["version"]
            releases.append((archive, f"{name}-v{version}", args.output / f"{name}-{version}.zip"))

        data = {"plugins": [plugins[key] for key in sorted(plugins)]}
        with tempfile.TemporaryDirectory(dir=ROOT) as temp:
            index = Path(temp) / INDEX.name
            index.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            for archive, _, target in releases:
                archive.replace(target)
            index.replace(INDEX)

    for _, tag, target in releases:
        print(tag, target)


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as error:
        raise SystemExit(error.returncode)
    except (OSError, zipfile.BadZipFile) as error:
        raise SystemExit(str(error))
