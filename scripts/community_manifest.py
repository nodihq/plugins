"""Check the fields used in the catalog against Nodi's manifest and state rules."""

import json
import re
import unicodedata


MAX_MANIFEST = 256 << 10
MAX_USES = 32
VERSION = re.compile(r"(?:0|[1-9][0-9]{0,5})(?:\.(?:0|[1-9][0-9]{0,5})){2}")
BUILTINS = {"clock", "notes", "monitor", "terminal", "files", "nodi"}
RESERVED_NAMES = BUILTINS | {"settings", "plugins", "notifications", "devices"}
CATEGORIES = {"productivity", "utilities", "system", "developer-tools", "media", "other", ""}
# Other_Default_Ignorable_Code_Point, variation selectors and blank Braille.
INVISIBLE = re.compile(
    "[\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u2065\u2800\u3164"
    "\ufe00-\ufe0f\uffa0\ufff0-\ufff8\U000e0000-\U000e0fff]"
)
DEVICE = re.compile(r"CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³]")


def unique_object(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("duplicate field")
    return result


def invalid_number(value):
    raise ValueError("invalid number")


def parse(data):
    value = json.loads(data.decode("utf-8"), object_pairs_hook=unique_object,
                       parse_constant=invalid_number)
    if not isinstance(value, dict):
        raise ValueError("expected an object")
    return value


def valid_id(value):
    return (isinstance(value, str) and len(value) <= 64
            and re.fullmatch(r"[a-z0-9][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*", value)
            and value not in BUILTINS and not value.startswith("nodi."))


def valid_text(value, limit):
    return (isinstance(value, str) and len(value) <= limit
            and value.isprintable() and not INVISIBLE.search(value))


def check_path(path, web=False):
    if (not isinstance(path, str) or len(path.encode()) > 180 or path.startswith("__MACOSX/")
            or re.search(r'[\\:<>"|?*\x00-\x1f\x7f-\x9f]', path) or web and "#" in path):
        raise ValueError("invalid file path")
    for part in path.split("/"):
        if (not part or part.startswith(".") or part.endswith((".", " "))
                or len(part.encode()) > 100
                or DEVICE.fullmatch(part.partition(".")[0].rstrip(" ").upper())):
            raise ValueError("invalid file path")


def check_permissions(permissions, plugin_id):
    flags = {"devices", "internet", "localNetwork", "microphone", "panel"}
    if (not isinstance(permissions, dict) or permissions.keys() - flags - {"systemAccess", "capabilities"}
            or not {"devices", "internet"} <= permissions.keys()
            or any(type(permissions[key]) is not bool for key in flags & permissions.keys())
            or permissions["systemAccess"] not in ("none", "login", "always")
            or not isinstance(permissions["capabilities"], list)):
        raise ValueError("invalid permissions")
    targets = set()
    for call in permissions["capabilities"]:
        if not isinstance(call, dict) or call.keys() != {"name", "version", "operations"}:
            raise ValueError("invalid capability")
        name, version, operations = call["name"], call["version"], call["operations"]
        if (type(version) not in (int, float) or not 1 <= version < 2**53 or int(version) != version
                or not isinstance(operations, list) or not operations
                or any(not re.fullmatch("[a-z][a-z0-9-]{0,127}", op) for op in operations)):
            raise ValueError("invalid capability version or operations")
        if name in ("system.info", "system.metrics") and permissions["devices"]:
            continue
        if name in ("system.files", "system.shell") and permissions["systemAccess"] != "none":
            continue
        if not isinstance(name, str) or not name.startswith("plugin."):
            raise ValueError("invalid system capability or missing permission")
        target = name.removeprefix("plugin.")
        targets.add(target)
        if not valid_id(target) or target == plugin_id or len(targets) > MAX_USES:
            raise ValueError("invalid plugin dependency")


def check_backend(backend, system_access):
    if (not isinstance(backend, dict) or type(backend["alwaysRunning"]) is not bool
            or not isinstance(backend["operations"], dict) or not isinstance(backend["events"], list)
            or any(event not in ("start", "data", "devices", "stop") for event in backend["events"])):
        raise ValueError("invalid backend")
    kind, main = backend["type"], backend["main"]
    keys = {"type", "main", "events", "alwaysRunning", "operations"}
    if kind in ("javascript", "wasm"):
        check_path(main)
        if backend.keys() != keys or kind == "javascript" and not main.endswith(".js"):
            raise ValueError("invalid backend entry")
        return
    if (kind != "native" or backend.keys() != keys | {"needs"} or system_access == "none"
            or not valid_text(backend["needs"], 200) or not isinstance(main, dict) or not main):
        raise ValueError("invalid native backend")
    for system, args in main.items():
        if system != "any" and not re.fullmatch("[a-z][a-z0-9]*/[a-z0-9]+", system):
            raise ValueError("invalid native system")
        if not isinstance(args, list) or not args:
            raise ValueError("missing native command")
        for i, arg in enumerate(args):
            if not isinstance(arg, str) or "\0" in arg:
                raise ValueError("invalid native argument")
            if arg.startswith("native/"):
                check_path(arg)
            elif i == 0 and (not arg or re.search(r"[/\\:]", arg)):
                raise ValueError("invalid native command")


def check(manifest):
    if (manifest.keys() - {"$schema", "schema", "id", "version", "name", "description",
                           "author", "category", "icon", "windows", "permissions", "backend",
                           "panel", "themes"}
            or not isinstance(manifest.get("$schema", ""), str)
            or type(manifest["schema"]) is bool or manifest["schema"] != 1):
        raise ValueError("unknown field or invalid schema")
    if not valid_id(manifest["id"]) or not VERSION.fullmatch(manifest["version"]):
        raise ValueError("invalid ID or version")
    for key, reserved in (("name", RESERVED_NAMES), ("author", {"nodi"})):
        value = manifest.get(key, "")
        if (not isinstance(value, str) or not valid_text(value := value.strip(" "), 40)
                or key == "name" and not value
                or unicodedata.normalize("NFKC", value).casefold() in reserved):
            raise ValueError(f"invalid or reserved {key}")
    description = manifest["description"]
    if not description or not valid_text(description, 200) or description.strip() != description:
        raise ValueError("invalid description")
    if manifest.get("category", "") not in CATEGORIES:
        raise ValueError("invalid category")
    check_path(manifest["icon"], web=True)
    check_permissions(manifest["permissions"], manifest["id"])
    windows = manifest["windows"]
    if not isinstance(windows, dict) or windows and "main" not in windows:
        raise ValueError("invalid windows")
    for window in windows.values():
        check_path(window["page"], web=True)
    if "panel" in manifest:
        if not manifest["permissions"].get("panel"):
            raise ValueError("missing panel permission")
        check_path(manifest["panel"]["script"], web=True)
        if "style" in manifest["panel"]:
            check_path(manifest["panel"]["style"], web=True)
    if manifest["backend"] is not None:
        check_backend(manifest["backend"], manifest["permissions"]["systemAccess"])
    elif not (windows or manifest.get("panel") or manifest.get("themes")):
        raise ValueError("missing backend, windows, panel or themes")
