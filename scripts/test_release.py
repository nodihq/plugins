import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


class ReleaseTest(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.root = Path(work.name)
        scripts = self.root / "scripts"
        scripts.mkdir()
        self.script = shutil.copy(Path(__file__).with_name("release.py"), scripts)
        self.index = self.root / "index.json"
        self.plugin = self.root / "sample"
        self.plugin.mkdir()
        self.manifest = {
            "id": "nodihq.sample", "version": "1.2.3", "icon": "icon.svg",
            "author": "Example", "category": "media",
            "permissions": {
                "systemAccess": "always", "panel": True, "localNetwork": True,
                "devices": True, "microphone": True, "internet": True,
                "capabilities": [
                    {"name": "plugin.example.z"}, {"name": "system.info"},
                    {"name": "plugin.example.a"}, {"name": "plugin.example.z"},
                ],
            },
            "backend": {
                "type": "native", "needs": "Example tool",
                "main": {"linux/amd64": ["tool"], "darwin/arm64": ["tool"]},
            },
        }
        self.original = {
            "id": self.manifest["id"], "version": self.manifest["version"],
            "name": "Sample", "description": "Example plugin.", "size": 123, "hash": "a" * 64,
        }
        self.index.write_text(json.dumps({"plugins": [self.original]}))

    def refresh(self):
        (self.plugin / "manifest.json").write_text(json.dumps(self.manifest))
        return subprocess.run(
            [sys.executable, self.script, "--refresh-index", "--nodi", "unused"],
            cwd=self.root, text=True, capture_output=True,
        )

    def test_refresh(self):
        (self.plugin / "README.md").touch()
        images = self.plugin / ".screenshots"
        images.mkdir()
        for name in ("c.png", "b.webp", "a.jpg", "notes.txt"):
            (images / name).touch()
        result = self.refresh()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, "sample-1.2.3.zip nodihq.sample-v1.2.3 nodihq.sample-1.2.3.zip\n")
        self.assertFalse((self.root / "bin").exists())
        self.assertEqual(json.loads(self.index.read_bytes())["plugins"], [{
            **self.original,
            "author": "Example", "category": "media", "repository": "nodihq/plugins",
            "folder": "sample", "icon": "icon.svg", "readme": True,
            "screenshots": [".screenshots/a.jpg", ".screenshots/b.webp", ".screenshots/c.png"],
            "native": True, "needs": "Example tool", "systems": ["darwin/arm64", "linux/amd64"],
            "permissions": [
                "devices", "internet", "local-network", "microphone", "panel", "system-access-always",
            ],
            "uses": ["example.a", "example.z"],
        }])

    def test_any_overrides_specific_systems(self):
        self.manifest["backend"]["main"]["any"] = ["tool"]
        self.manifest["permissions"]["systemAccess"] = "login"
        result = self.refresh()
        self.assertEqual(result.returncode, 0, result.stderr)
        entry = json.loads(self.index.read_bytes())["plugins"][0]
        self.assertEqual(entry["systems"], [])
        self.assertEqual(entry["permissions"][-1], "system-access")
        self.assertFalse(entry["readme"])
        self.assertEqual(entry["screenshots"], [])

    def test_mismatch_preserves_index(self):
        before = self.index.read_bytes()
        for key, value in (("version", "1.2.4"), ("id", "nodihq.other")):
            with self.subTest(key=key):
                self.manifest[key] = value
                result = self.refresh()
                self.manifest[key] = self.original[key]
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("index.json", result.stderr)
                self.assertEqual(result.stdout, "")
                self.assertEqual(self.index.read_bytes(), before)
