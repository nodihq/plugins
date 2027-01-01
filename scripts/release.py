import argparse
import hashlib
import json
import subprocess
import tempfile
import zipfile
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
INDEX = ROOT / "index.json"
REPOSITORY = "nodihq/plugins"


def read_index(*, required=False):
    if not required and not INDEX.exists():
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


def local_fields(manifest, directory):
    paths = [directory / "README.md", *(directory / ".screenshots").glob("*")]
    files = {path.relative_to(directory).as_posix() for path in paths if path.is_file()}
    return catalog_fields(manifest, REPOSITORY, directory.name, files)


def catalog_fields(manifest, repository, folder, files):
    # Keep the names and order in sync with pluginPermissions and pluginUses in nodi.
    requested = manifest["permissions"]
    permissions = []
    for key in ("devices", "internet", "localNetwork", "microphone", "panel"):
        if requested.get(key):
            permissions.append("local-network" if key == "localNetwork" else key)
    if requested["systemAccess"] == "login":
        permissions.append("system-access")
    elif requested["systemAccess"] == "always":
        permissions.append("system-access-always")
    uses = {
        call["name"].removeprefix("plugin.")
        for call in requested["capabilities"]
        if call["name"].startswith("plugin.")
    }

    backend = manifest["backend"] or {}
    native = backend.get("type") == "native"
    commands = backend["main"] if native else {}
    screenshots = sorted(
        path for path in files
        if path.rpartition("/")[0] == ".screenshots"
        and Path(path).suffix.lower() in (".png", ".jpg", ".webp")
    )
    return {
        "author": manifest.get("author", "").strip(" ") or "Unknown",
        "category": manifest.get("category") or "other",
        "repository": repository,
        "folder": folder,
        "icon": manifest["icon"],
        "readme": "README.md" in files,
        "screenshots": screenshots,
        "native": native,
        "permissions": permissions,
        "uses": sorted(uses),
        "needs": backend.get("needs", ""),
        "systems": [] if "any" in commands else sorted(commands),
    }


def release_names(entry):
    plugin_id, version = entry["id"], entry["version"]
    return f"{plugin_id}-v{version}", f"{plugin_id}-{version}.zip"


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

    digest = hashlib.sha256()
    with archive.open("rb") as source:
        while block := source.read(1024 * 1024):
            digest.update(block)
    return catalog_entry(manifest, archive.stat().st_size, digest.hexdigest(),
                         local_fields(manifest, directory))


def catalog_entry(manifest, size, digest, fields):
    entry = {key: manifest[key] for key in ("id", "name", "version", "description")}
    entry["name"] = entry["name"].strip(" ")
    return {**entry, "size": size, "hash": digest, **fields}


def write_index(plugins, releases=()):
    data = {"plugins": [plugins[key] for key in sorted(plugins)]}
    with tempfile.TemporaryDirectory(dir=ROOT) as temp:
        index = Path(temp) / INDEX.name
        index.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        for archive, _, target in releases:
            archive.replace(target)
        index.replace(INDEX)


def refresh_index(plugins):
    releases = []
    for plugin_id in sorted(plugins):
        entry = plugins[plugin_id]
        name = plugin_id.removeprefix("nodihq.")
        directory = ROOT / name
        source = directory / "manifest.json"
        try:
            manifest = json.loads(source.read_bytes())
            if manifest["id"] != plugin_id or manifest["version"] != entry["version"]:
                raise SystemExit(f"{source} must match {plugin_id} {entry['version']} in index.json.")
            entry.update(local_fields(manifest, directory))
        except (ValueError, KeyError, TypeError) as error:
            raise SystemExit(f"cannot read {source}. Check the plugin manifest.") from error
        releases.append((f"{name}-{entry['version']}.zip", *release_names(entry)))

    write_index(plugins)
    for old, tag, filename in releases:
        print(old, tag, filename)


def main():
    parser = argparse.ArgumentParser(description="Pack plugins and update index.json.")
    parser.add_argument("directories", nargs="*", type=Path, metavar="DIRECTORY")
    parser.add_argument(
        "--refresh-index", action="store_true",
        help="Update existing catalog entries without packing plugins.",
    )
    parser.add_argument("--nodi", default="nodi", metavar="PATH")
    parser.add_argument("--output", type=Path, default=ROOT / "bin", metavar="DIR")
    args = parser.parse_args()
    if args.refresh_index == bool(args.directories):
        parser.error("give plugin directories or --refresh-index.")

    if args.refresh_index:
        refresh_index(read_index(required=True))
        return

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
            tag, filename = release_names(entry)
            releases.append((archive, tag, args.output / filename))

        write_index(plugins, releases)

    for _, tag, target in releases:
        print(tag, target)


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as error:
        raise SystemExit(error.returncode)
    except (OSError, zipfile.BadZipFile) as error:
        raise SystemExit(str(error))
