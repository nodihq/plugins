import hashlib
import io
import json
import subprocess
import tempfile
import textwrap
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit

from scripts import community as c


REPO = "acme/Tools"
BASE = f"repos/{REPO}"
SEARCH = "search/repositories"
RELEASES = f"{BASE}/releases"
ZIP = b"package"
HASH = hashlib.sha256(ZIP).hexdigest()


def plugin(name="demo", version="1.0.0"):
    return {
        "schema": 1, "id": f"acme.{name}", "version": version, "name": "Example",
        "description": "Example plugin.", "icon": "ui/icon.svg", "windows": {},
        "permissions": {"devices": False, "internet": True, "systemAccess": "none",
                        "capabilities": []},
        "backend": {"type": "javascript", "main": "app.js", "events": [],
                    "alwaysRunning": False, "operations": {}},
    }


def search(*repos, total=None):
    return {
        "total_count": len(repos) if total is None else total, "incomplete_results": False,
        "items": [{"id": i, "full_name": repo, "stargazers_count": 12, "private": False,
                   "default_branch": "main"} for i, repo in repos],
    }


class CommunityTest(unittest.TestCase):
    def setUp(self):
        self.data = {}
        self.more = set()
        self.requests = []
        self.log = io.StringIO()
        self.enterContext(redirect_stderr(self.log))
        self.enterContext(patch.object(c, "urlopen", self.respond))
        self.path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "community.json"
        self.data[SEARCH, 1] = search((1, "AcMe/Tools"))
        self.data[RELEASES, 1] = []

    def respond(self, request):
        url = urlsplit(request.full_url)
        self.assertEqual((url.scheme, url.netloc), ("https", "api.github.com"))
        query = parse_qs(url.query)
        path = url.path.lstrip("/")
        if path == SEARCH:
            self.assertEqual(query["q"], [c.QUERY])
        if "/git/trees/" in path:
            self.assertEqual(query["recursive"], ["1"])
        key = path, int(query.get("page", ["1"])[0])
        self.requests.append(key)
        self.assertIn(key, self.data)
        value = self.data[key]
        if isinstance(value, Exception):
            raise value
        body = value if isinstance(value, bytes) else json.dumps(value).encode()
        response = io.BytesIO(body)
        response.status = 200
        response.headers = {"Link": '<https://api.github.com/next>; rel="next"'} if key in self.more else {}
        return response

    def publish(self, value, number=1, **status):
        tag, filename = c.release.release_names(value)
        item = {"id": number, "tag_name": tag, "draft": False, "prerelease": False, **status}
        self.data[RELEASES, 1].append(item)
        asset = {"id": number, "name": filename, "state": "uploaded",
                 "size": len(ZIP), "digest": "sha256:" + HASH}
        self.data[f"{RELEASES}/{number}/assets", 1] = [asset]
        tree = {"truncated": False, "tree": []}
        self.data[f"{BASE}/git/trees/refs/tags/{tag}", 1] = tree
        return tree, asset

    def file(self, tree, path, data=b"", mode="100644"):
        if not isinstance(data, bytes):
            data = json.dumps(data).encode()
        sha = hashlib.sha1(data).hexdigest()
        item = {"path": path, "mode": mode, "type": "blob", "sha": sha, "size": len(data)}
        tree["tree"].append(item)
        key = f"{BASE}/git/blobs/{sha}", 1
        self.data[key] = data
        return key

    def add(self, tree, value, prefix=""):
        self.file(tree, prefix + value["icon"])
        return self.file(tree, prefix + "manifest.json", value)

    def collect(self):
        c.update(self.path)
        return json.loads(self.path.read_bytes())["plugins"]

    def preserved(self, error=c.Incomplete):
        self.path.write_bytes(b"previous catalog")
        with self.assertRaises(error):
            c.update(self.path)
        self.assertEqual(self.path.read_bytes(), b"previous catalog")

    def test_multiple_plugins_use_their_own_tag_and_regular_files(self):
        root, nested = plugin("z"), plugin("a")
        nested.update(name=" Example  A ", author=" Acme  Inc ", category="media")
        nested["permissions"].update(
            systemAccess="login", localNetwork=True,
            capabilities=[{"name": "plugin.acme.z", "version": 1, "operations": ["show"]}])
        nested["backend"].update(type="native", needs="Tool",
                                 main={"linux/amd64": ["tool"], "darwin/arm64": ["tool"]})
        tree, _ = self.publish(root)
        self.add(tree, root)
        self.add(tree, plugin("a", "0.9.0"), "a/")
        self.file(tree, "README.md")
        tree, _ = self.publish(nested, 2)
        self.add(tree, nested, "app/")
        self.add(tree, plugin("z", "2.0.0"))
        deep = self.add(tree, {**nested, "name": "Deeper"}, "other/deep/")
        self.file(tree, "app/README.md", mode="120000")
        for path in ("z.webp", "a.png", "b.jpg", "bad.JPG", "note.txt", "deeper/file.png"):
            self.file(tree, "app/.screenshots/" + path)
        self.file(tree, "app/.screenshots/linked.jpg", mode="120000")
        self.data[f"{BASE}/git/trees/main", 1] = {"tree": [], "truncated": False}
        self.add(self.data[f"{BASE}/git/trees/main", 1], plugin("a", "3.0.0"))
        a, z = self.collect()
        self.assertNotIn(deep, self.requests)
        self.assertNotIn((f"{BASE}/git/trees/main", 1), self.requests)
        self.assertEqual(a, {
            "id": "acme.a", "version": "1.0.0", "name": "Example  A", "description": "Example plugin.",
            "size": len(ZIP), "hash": HASH, "author": "Acme  Inc", "category": "media",
            "repository": REPO, "folder": "app", "icon": "ui/icon.svg", "readme": False,
            "screenshots": [".screenshots/a.png", ".screenshots/b.jpg",
                            ".screenshots/bad.JPG", ".screenshots/z.webp"],
            "native": True, "needs": "Tool", "systems": ["darwin/arm64", "linux/amd64"],
            "permissions": ["internet", "local-network", "system-access"],
            "uses": ["acme.z"], "stars": 12,
        })
        self.assertEqual((z["id"], z["folder"], z["version"]), ("acme.z", "", "1.0.0"))
        self.assertTrue(z["readme"])
        self.assertEqual((z["author"], z["category"], z["stars"]), ("Unknown", "other", 12))

    def test_no_eligible_releases(self):
        self.data[SEARCH, 1] = search((1, REPO), (2, "NoDiHQ/official"))
        self.publish(plugin(), draft=True)
        self.assertEqual(self.collect(), [])
        self.publish(plugin("pre"), 2, prerelease=True)
        self.publish({**plugin(), "id": "someone.demo"}, 3)
        self.publish(plugin("missing"), 4)[1]["name"] = "wrong.zip"
        self.publish(plugin("partial"), 5)[1]["state"] = "starter"
        self.assertEqual(self.collect(), [])
        self.assertIn("repository owner", self.log.getvalue())
        self.assertIn("acme.missing-1.0.0.zip", self.log.getvalue())

    def test_only_the_owner_segment_can_start_with_digits(self):
        repos = []
        for i, owner in enumerate(("1Password", "123"), 1):
            repo = owner.lower() + "/Tools"
            repos.append((i, owner + "/Tools"))
            value = {**plugin(), "id": owner.lower() + ".suite.demo"}
            tree, _ = self.publish(value, i)
            self.add(tree, value)
            self.publish({**value, "id": owner.lower() + ".1demo"}, i + 10)
            self.publish({**value, "id": owner.lower() + ".suite.123"}, i + 20)
            for (path, page), response in list(self.data.items()):
                if path.startswith(BASE + "/"):
                    self.data[path.replace(BASE, "repos/" + repo), page] = response
                    del self.data[path, page]
            self.data[RELEASES, 1] = []
        self.data[SEARCH, 1] = search(*repos)
        self.assertEqual([p["id"] for p in self.collect()], ["123.suite.demo", "1password.suite.demo"])
        self.assertIn("1password.1demo", self.log.getvalue())
        self.assertIn("123.suite.123", self.log.getvalue())

    def test_all_pages_highest_numeric_version_with_asset_and_hash_fallback(self):
        self.data[SEARCH, 1] = search((2, "nodihq/plugins"), total=2)
        self.data[SEARCH, 2] = search((1, REPO), total=2)
        self.more.add((SEARCH, 1))
        self.publish(plugin(version="1.9.0"))
        self.publish(plugin(version="2.0.0"), 2)
        self.data[f"{RELEASES}/2/assets", 1] = []
        latest = plugin(version="1.10.0")
        tree, asset = self.publish(latest, 3)
        self.add(tree, latest)
        self.data[RELEASES, 2] = [self.data[RELEASES, 1].pop()]
        self.more.add((RELEASES, 1))
        assets = f"{RELEASES}/3/assets"
        self.data[assets, 1] = [{"name": "other", "id": 10}]
        self.more.add((assets, 1))
        self.data[assets, 2] = [asset]
        asset["digest"] = None
        self.data[f"{RELEASES}/assets/3", 1] = ZIP
        entry, = self.collect()
        self.assertEqual((entry["version"], entry["hash"]), (latest["version"], HASH))

    def test_bad_plugin_does_not_hide_another(self):
        tree, _ = self.publish(plugin())
        self.add(tree, plugin())
        bad, _ = self.publish(plugin("broken"), 2)
        self.file(bad, "broken/manifest.json", b'{"invalid":')
        self.file(bad, "manifest.json", b'{"id":"acme.broken","id":"acme.broken"}')
        self.add(bad, plugin("broken", "2.0.0"), "wrong/")
        self.add(bad, {**plugin("broken"), "id": "other.demo"}, "owner/")
        key = self.file(bad, "large/manifest.json", b" " * (c.manifest.MAX_MANIFEST + 1))
        result, = self.collect()
        self.assertEqual(result["id"], "acme.demo")
        self.assertNotIn(key, self.requests)
        for text in (REPO, "acme.broken", "broken/manifest.json", "duplicate field", "version"):
            self.assertIn(text, self.log.getvalue())

    def test_invalid_catalog_values(self):
        value = plugin()
        tree, asset = self.publish(value)
        permissions = value["permissions"]
        backend = value["backend"]
        for changes in (
            {"name": "a" * 41}, {"name": "PluGins"}, {"description": "a\nb"},
            {"description": "a\u2800"}, {"author": " Nodi "}, {"author": None},
            {"name": "  "}, {"category": "unknown"},
            {"permissions": {**permissions, "devices": 1}},
            {"permissions": {**permissions, "systemAccess": "bad"}},
            {"permissions": {**permissions, "capabilities": [
                {"name": "plugin.acme.demo", "version": 1, "operations": ["read"]}]}},
            {"permissions": {**permissions, "capabilities": [
                {"name": f"plugin.p{i}", "version": 1, "operations": ["read"]}
                for i in range(c.manifest.MAX_USES + 1)]}},
            {"backend": {**backend, "type": "native", "needs": "ok", "main": {"any": ["tool"]}}},
            {"backend": {**backend, "main": "../app.js"}},
            {"icon": "../icon.svg"}, {"icon": "/icon.svg"}, {"icon": "a\\icon.svg"},
            {"icon": ".private/a"}, {"icon": "icon.svg#other"}, {"icon": "NUL.png"},
        ):
            with self.subTest(changes=changes):
                tree["tree"].clear()
                self.add(tree, {**value, **changes}, "app/")
                self.assertEqual(self.collect(), [])
        tree["tree"].clear()
        self.add(tree, value)
        tree["tree"][0]["mode"] = "120000"
        self.assertEqual(self.collect(), [])
        tree["tree"][0]["mode"] = "100644"
        asset["digest"] = "sha256:invalid"
        self.assertEqual(self.collect(), [])
        asset.update(size=c.MAX_PACKAGE + 1, digest=None)
        self.assertEqual(self.collect(), [])

    def test_http_451_skips_only_the_blocked_repository(self):
        self.data[SEARCH, 1] = search((2, "blocked/plugins"), (1, REPO))
        path = "repos/blocked/plugins/releases"
        self.data[path, 1] = HTTPError(path, 451, "Unavailable For Legal Reasons", {}, None)
        tree, _ = self.publish(plugin())
        self.add(tree, plugin())
        entry, = self.collect()
        self.assertEqual(entry["id"], "acme.demo")
        self.assertIn("blocked/plugins", self.log.getvalue())
        self.assertIn("HTTP 451", self.log.getvalue())

    def test_repository_errors_do_not_hide_other_repositories(self):
        self.data[SEARCH, 1] = search((2, "gone/plugins"), (1, REPO))
        tree, _ = self.publish(plugin())
        self.add(tree, plugin())
        missing = "repos/gone/plugins/releases"
        for status in (404, 409):
            with self.subTest(status=status):
                self.data[missing, 1] = HTTPError(missing, status, "gone", {}, None)
                entry, = self.collect()
                self.assertEqual(entry["id"], "acme.demo")
                self.assertIn(f"HTTP {status}", self.log.getvalue())
                self.assertIn("gone/plugins", self.log.getvalue())
        self.data[missing, 1] = [{"id": 2, "tag_name": "gone.app-v1.0.0",
                                  "draft": False, "prerelease": False}]
        self.data[missing + "/2/assets", 1] = [
            {"id": 3, "name": "gone.app-1.0.0.zip", "state": "uploaded"}]
        path = "repos/gone/plugins/git/trees/refs/tags/gone.app-v1.0.0"
        self.data[path, 1] = {"tree": [], "truncated": True}
        entry, = self.collect()
        self.assertEqual(entry["id"], "acme.demo")
        self.assertIn("truncated", self.log.getvalue())
        self.assertIn("gone.app-v1.0.0", self.log.getvalue())

    def test_missing_tag_or_oversized_response_skips_only_that_plugin(self):
        self.publish(plugin("gone"))
        tree, _ = self.publish(plugin(), 2)
        self.add(tree, plugin())
        path = f"{BASE}/git/trees/refs/tags/acme.gone-v1.0.0"
        self.data[path, 1] = HTTPError(path, 404, "gone", {}, None)
        entry, = self.collect()
        self.assertEqual(entry["id"], "acme.demo")
        self.assertIn("acme.gone-v1.0.0", self.log.getvalue())
        with patch.object(c, "MAX_API_RESPONSE", 1024):
            self.data[path, 1] = b"x" * (c.MAX_API_RESPONSE + 1)
            entry, = self.collect()
            self.assertEqual(entry["id"], "acme.demo")
            self.assertIn("response exceeds", self.log.getvalue())

    def test_partial_search_rate_limit_and_incomplete_responses_preserve_previous(self):
        tree, _ = self.publish(plugin())
        key = self.add(tree, plugin())
        self.data[SEARCH, 1]["incomplete_results"] = True
        self.preserved()
        self.data[SEARCH, 1] = search((1, REPO), total=2)
        self.preserved()
        self.more.add((SEARCH, 1))
        self.data[SEARCH, 2] = HTTPError("search", 429, "rate limit", {}, None)
        self.preserved(HTTPError)
        self.assertIn(key, self.requests)
        self.data[SEARCH, 2] = search((1, REPO), total=2)
        self.preserved()
        self.more.clear()
        self.data[SEARCH, 1] = search((1, REPO))
        self.data[key] = b"{}"
        self.preserved()
        for status in (403, 429, 503):
            self.data[key] = HTTPError(key[0], status, "API failure", {}, None)
            self.preserved(HTTPError)
        self.data[key] = ConnectionError("disconnected")
        self.preserved(ConnectionError)
        self.data[SEARCH, 1] = HTTPError(SEARCH, 404, "missing", {}, None)
        self.preserved(HTTPError)

    def test_partial_or_oversized_download_and_oversized_search_preserve_previous(self):
        tree, asset = self.publish(plugin())
        self.add(tree, plugin())
        del asset["digest"]
        for data in (ZIP[:-1], ZIP + b"!"):
            self.data[f"{RELEASES}/assets/1", 1] = data
            self.preserved()
        self.data[f"{RELEASES}/assets/1", 1] = ZIP
        with patch.object(c, "MAX_API_RESPONSE", 0):
            self.preserved()

    def test_plugin_limit_prefers_stars_then_id_and_writes_in_id_order(self):
        def candidate(name, stars):
            return {"id": name, "repository": name + "/plugins", "version": "1.0.0", "stars": stars}

        entries = [candidate("b.test", 2), candidate("a.test", 2), candidate("z.test", 9)]
        with patch.object(c, "candidates", return_value=entries), patch.object(c, "MAX_PLUGINS", 2):
            self.assertEqual(self.collect(), [entries[1], entries[2]])
        self.assertIn("b.test", self.log.getvalue())
        self.assertIn("plugin limit", self.log.getvalue())

    def test_size_limit_counts_utf8_and_formatting_and_skips_to_next_fit(self):
        base = {"repository": REPO, "version": "1.0.0", "name": "測試", "screenshots": []}
        small = {**base, "id": "acme.a", "stars": 1}
        large = {**base, "id": "acme.b", "stars": 2, "screenshots": [".screenshots/one.jpg"]}
        popular = {**base, "id": "acme.z", "stars": 3}
        huge = {**base, "id": "acme.big", "stars": 4, "screenshots": [".screenshots/x.jpg"] * 20}
        expected = (json.dumps({"plugins": [small, popular]}, ensure_ascii=False, indent=2) + "\n").encode()
        with patch.object(c, "candidates", return_value=[small, large, popular, huge]):
            with patch.object(c, "MAX_INDEX", len(expected)):
                self.assertEqual(self.collect(), [small, popular])
                self.assertEqual(self.path.read_bytes(), expected)
            with patch.object(c, "MAX_INDEX", len(expected) - 1):
                self.assertEqual(self.collect(), [popular])
        self.assertIn("acme.b", self.log.getvalue())
        self.assertIn("acme.big", self.log.getvalue())
        self.assertIn("size limit", self.log.getvalue())

    def test_unchanged_catalog_is_neither_rewritten_nor_committed(self):
        self.data[SEARCH, 1] = search()
        self.assertEqual(self.collect(), [])
        with patch.object(Path, "replace", side_effect=AssertionError):
            self.assertEqual(self.collect(), [])
        workflow = c.release.ROOT / ".github/workflows/community.yml"
        command = textwrap.dedent(workflow.read_text().split("run: |\n", 1)[1])
        for status in (0, 1):
            fake_git = f'git() {{ echo "$*"; if [ "$1" = diff ]; then return {status}; fi; }}\n'
            result = subprocess.run(["sh", "-ec", fake_git + command], check=True,
                                    text=True, capture_output=True, cwd=self.path.parent)
            self.assertIn("diff --cached --quiet -- community.json", result.stdout)
            self.assertEqual("commit -m" in result.stdout, bool(status))
            self.assertEqual("push" in result.stdout, bool(status))
