"""Build community.json from public GitHub releases. Run with python3 -m scripts.community."""

import hashlib
import json
import os
import re
import sys
import tempfile
from collections import defaultdict
from http.client import HTTPException
from pathlib import Path
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from scripts import community_manifest as manifest
from scripts import release


INDEX = release.ROOT / "community.json"
MAX_INDEX = 1 << 20
MAX_PLUGINS = 1024
MAX_PACKAGE = 64 << 20
MAX_NATIVE_PACKAGE = 512 << 20
MAX_API_RESPONSE = 64 << 20
QUERY = "topic:nodi-plugin is:public fork:true"


class Incomplete(RuntimeError):
    """The previous catalog must survive any incomplete GitHub response."""


def skip(repository, plugin, reason):
    # Keep filenames and malformed tags on one line and out of Actions commands.
    message = f"Skipping {repository} {plugin!a} ({reason})."
    print(message.replace("\r", " ").replace("\n", " ").replace("##[", "##%5B"), file=sys.stderr)


def request(path, accept="application/vnd.github+json"):
    req = Request("https://api.github.com/" + path, headers={"Accept": accept})
    token = os.environ.get("GITHUB_TOKEN")
    if token:
        req.add_unredirected_header("Authorization", f"Bearer {token}")
    return urlopen(req)


def get_json(path, **params):
    with request(path + "?" + urlencode(params)) as response:
        data = response.read(MAX_API_RESPONSE + 1)
        length = response.headers.get("Content-Length")
        if (len(data) > MAX_API_RESPONSE or response.status != 200
                or length is not None and len(data) != int(length)):
            raise Incomplete(f"invalid or oversized response for {path}")
        return json.loads(data), 'rel="next"' in response.headers.get("Link", "")


def pages(path, **params):
    page = 1
    seen = set()
    total = None
    while True:
        items, more = get_json(path, **params, per_page=100, page=page)
        if path == "search/repositories":
            count = items["total_count"]
            if (items["incomplete_results"] is not False or type(count) is not int
                    or total is not None and count != total):
                raise Incomplete("incomplete repository search")
            total = count
            items = items["items"]
        if not isinstance(items, list) or (more or page > 1) and not items:
            raise Incomplete(f"invalid page for {path}")
        for item in items:
            number = item["id"]
            if type(number) is not int or number in seen:
                raise Incomplete(f"invalid or repeated result for {path}")
            seen.add(number)
            yield item
        if not more:
            break
        page += 1
    if total is not None and len(seen) != total:
        raise Incomplete(f"found {len(seen)} of {total} repositories")


def version_key(version):
    return tuple(map(int, version.split(".")))


def packages(repository):
    candidates = defaultdict(list)
    owner = repository.split("/")[0].lower()
    for item in pages(f"repos/{repository}/releases"):
        tag = item["tag_name"]
        plugin_id, _, version = tag.rpartition("-v")
        if type(item["draft"]) is not bool or type(item["prerelease"]) is not bool:
            raise Incomplete(f"missing release status for {repository}")
        if item["draft"] or item["prerelease"]:
            skip(repository, tag, "draft or prerelease")
        elif not manifest.valid_id(plugin_id) or not manifest.VERSION.fullmatch(version):
            skip(repository, tag, "invalid release tag")
        elif not plugin_id.startswith(owner + "."):
            skip(repository, tag, "ID does not match the repository owner")
        else:
            candidates[plugin_id].append((version_key(version), version, item["id"]))

    for plugin_id, versions in candidates.items():
        for _, version, number in sorted(versions, reverse=True):
            tag, filename = release.release_names({"id": plugin_id, "version": version})
            assets = pages(f"repos/{repository}/releases/{number}/assets")
            matches = [a for a in assets if a["name"] == filename and a["state"] == "uploaded"]
            if len(matches) == 1:
                yield plugin_id, version, tag, matches[0]
                break
            skip(repository, tag, f"missing or ambiguous {filename}")


def tag_files(repository, tag):
    tree, more = get_json(f"repos/{repository}/git/trees/refs/tags/{tag}", recursive=1)
    if more or tree["truncated"] is not False or not isinstance(tree["tree"], list):
        raise Incomplete(f"incomplete file list for {repository} {tag}")
    files = {}
    for item in tree["tree"]:
        path = item["path"]
        if item["type"] != "blob" or item["mode"] not in ("100644", "100755"):
            continue
        if path in files:
            raise Incomplete(f"duplicate file in {repository} {tag}")
        if (not re.fullmatch("[0-9a-f]{40}", item["sha"])
                or type(item["size"]) is not int or item["size"] < 0):
            raise Incomplete(f"invalid file information for {repository} {tag}")
        files[path] = item
    return files


def read_manifest(repository, blob):
    size = blob["size"]
    if size > manifest.MAX_MANIFEST:
        raise ValueError("manifest.json exceeds 256 KiB")
    path = f"repos/{repository}/git/blobs/{blob['sha']}"
    with request(path, "application/vnd.github.raw+json") as response:
        data = response.read(size + 1)
        if response.status != 200 or len(data) != size:
            raise Incomplete(f"incomplete manifest.json for {repository}")
    return manifest.parse(data)


def valid_path(path):
    return (not re.search(r"[\\:\x00]", path)
            and all(part not in ("", ".", "..") for part in path.split("/")))


def tagged_plugin(repository, plugin_id, version, tag, ids):
    files = tag_files(repository, tag)
    matches = []
    for path, blob in files.items():
        folder, _, name = path.rpartition("/")
        if name != "manifest.json" or "/" in folder or not valid_path(path):
            continue
        sha = blob["sha"]
        # Tags in a multi-plugin repository often share many manifests. Cache
        # only the ID by blob, so unrelated manifests do not stay in memory.
        if sha in ids and ids[sha] != plugin_id:
            continue
        try:
            value = read_manifest(repository, blob)
            if not manifest.valid_id(value.get("id")):
                raise ValueError("invalid plugin ID")
            if value["id"].partition(".")[0] != repository.partition("/")[0]:
                raise ValueError("ID does not match the repository owner")
            ids[sha] = value["id"]
            if value["id"] != plugin_id:
                continue
            if value.get("version") != version:
                raise ValueError("manifest version does not match the tag")
            manifest.check(value)
            prefix = folder + "/" if folder else ""
            if prefix + value["icon"] not in files:
                raise ValueError("missing icon or symbolic link")
            names = {key.removeprefix(prefix) for key in files
                     if key.startswith(prefix) and valid_path(key)
                     and (key == prefix + "README.md" or key.startswith(prefix + ".screenshots/"))}
            fields = release.catalog_fields(value, repository, folder, names)
            # Nodi matches screenshot extensions case-sensitively.
            fields["screenshots"] = [p for p in fields["screenshots"] if Path(p).suffix.islower()]
            matches.append((value, fields))
            if len(matches) > 1:
                break
        except (ValueError, KeyError, TypeError, RecursionError) as error:
            ids.setdefault(sha, None)
            skip(repository, f"{tag} {path}", f"invalid manifest.json: {error}")
    if len(matches) != 1:
        skip(repository, tag, "expected one matching manifest in the root or a first-level folder")
        return None
    return matches[0]


def asset_hash(repository, asset):
    digest = asset.get("digest")
    if digest is not None:
        if not isinstance(digest, str) or not re.fullmatch("sha256:[0-9a-f]{64}", digest):
            raise ValueError("invalid ZIP digest")
        return digest.removeprefix("sha256:")

    remaining = asset["size"]
    sha = hashlib.sha256()
    path = f"repos/{repository}/releases/assets/{asset['id']}"
    with request(path, "application/octet-stream") as response:
        while block := response.read(min(remaining + 1, 1 << 20)):
            remaining -= len(block)
            if remaining < 0:
                break
            sha.update(block)
        if response.status != 200 or remaining:
            raise Incomplete(f"incomplete ZIP for {repository} {asset['name']}")
    return sha.hexdigest()


def entries(repository, stars):
    ids = {}
    found = False
    for plugin_id, version, tag, asset in packages(repository):
        found = True
        match = tagged_plugin(repository, plugin_id, version, tag, ids)
        if not match:
            continue
        value, fields = match
        limit = MAX_NATIVE_PACKAGE if fields["native"] else MAX_PACKAGE
        if type(asset["size"]) is not int or not 1 <= asset["size"] <= limit:
            skip(repository, tag, "invalid ZIP size")
            continue
        try:
            digest = asset_hash(repository, asset)
        except ValueError as error:
            skip(repository, tag, error)
            continue
        yield {**release.catalog_entry(value, asset["size"], digest, fields), "stars": stars}
    if not found:
        skip(repository, "*", "no published plugin packages")


def catalog():
    plugins = {}
    sizes = {}
    for repo in pages("search/repositories", q=QUERY):
        name = repo["full_name"]
        stars = repo["stargazers_count"]
        if repo["private"] is not False or type(stars) is not int or stars < 0:
            raise Incomplete("invalid public repository search result")
        if not re.fullmatch("[A-Za-z0-9-]+/[A-Za-z0-9_.-]+", name) or not valid_path(name):
            skip(name, "*", "invalid repository name")
            continue
        owner, project = name.split("/")
        if owner.lower() == "nodihq":
            continue
        for entry in entries(f"{owner.lower()}/{project}", stars):
            plugin_id = entry["id"]
            previous = plugins.get(plugin_id)
            if previous and version_key(previous["version"]) >= version_key(entry["version"]):
                skip(name, plugin_id, "duplicate ID")
                continue
            if previous:
                skip(previous["repository"], plugin_id, "duplicate ID with an older release")
            plugins[plugin_id] = entry
            if len(plugins) > MAX_PLUGINS:
                raise Incomplete(f"community.json exceeds {MAX_PLUGINS} plugins")
            # Bound retained screenshot lists before formatting the whole catalog.
            sizes[plugin_id] = len(json.dumps(entry, ensure_ascii=False).encode())
            if sum(sizes.values()) > MAX_INDEX:
                raise Incomplete("community.json exceeds 1 MiB")
    return {"plugins": [plugins[key] for key in sorted(plugins)]}


def update(path):
    data = (json.dumps(catalog(), ensure_ascii=False, indent=2) + "\n").encode()
    if len(data) > MAX_INDEX:
        raise Incomplete("community.json exceeds 1 MiB")
    if path.exists() and path.read_bytes() == data:
        return
    with tempfile.TemporaryDirectory(dir=path.parent) as staging:
        target = Path(staging) / path.name
        target.write_bytes(data)
        target.replace(path)


if __name__ == "__main__":
    try:
        update(INDEX)
    except (Incomplete, OSError, HTTPException, KeyError, ValueError, TypeError) as error:
        raise SystemExit(f"Cannot update community.json ({error}).")
