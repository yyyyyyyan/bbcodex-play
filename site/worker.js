// Runs bbcodex in Pyodide, off the page's main thread, so that a slow
// conversion never freezes the page and the page can stop it.

const BBCODEX_WHEEL = {
  version: "0.2.0",
  url: "https://files.pythonhosted.org/packages/c2/03/914f33c8fa9d9906b8a747e838a27478100416779abd0644930c70ca7969/bbcodex-0.2.0-py3-none-any.whl",
  sha256: "c44c5dc7b741eb11343ffb8755fd46b4aecb1c2799b1505978331ad5b722d1db",
};

const PYODIDE_VERSION = "314.0.8";
const PYODIDE_URL = `https://cdn.jsdelivr.net/pyodide/v${PYODIDE_VERSION}/full/`;
const PYODIDE_MJS_INTEGRITY =
  "sha384-VR+eYp8LZKGhhQ7Nql3TONJIMizM0VRxz87k6V7IyuQHElicjy7ULmkOuB2LFR3b";

const GLUE = `
import json
import tomllib
import traceback
from pathlib import Path

import bbcodex
from bbcodex import BBCode, BBCodexError, Preset, Profile, profiles

CUSTOM = "custom"
CUSTOM_PROFILES = Path("/custom-profiles")
CUSTOM_PROFILES.mkdir(exist_ok=True)
CUSTOM_FILES = {
    "profile": CUSTOM_PROFILES / f"{CUSTOM}.toml",
    "preset": profiles.builtin_presets_path() / f"{CUSTOM}.toml",
}


def _profile_info(name, profile_dirs=()):
    resolved = profiles.load_profile(name, list(profile_dirs))
    return {
        "name": name,
        "stored": resolved.stored_form,
        "html_entities": resolved.html_entities,
        "preset": resolved.default_preset or "gfm",
        "unknown_tags": resolved.unknown_tags,
    }


def describe():
    return json.dumps({
        "version": bbcodex.__version__,
        "profiles": [_profile_info(p.value) for p in Profile],
        "presets": [p.value for p in Preset],
    })


def _write_custom(request):
    """Write the TOML where bbcodex reads it: presets load only from its own directory.

    bbcodex parses a preset file once per process, so the caches are cleared.
    """
    for kind, path in CUSTOM_FILES.items():
        toml = request[f"{kind}_toml"]
        if toml is None:
            path.unlink(missing_ok=True)
        else:
            path.write_text(toml, encoding="utf-8")
    profiles._read_preset.cache_clear()
    profiles._load_builtin_preset.cache_clear()


def _explained(exc, request, kinds):
    """Return a clearer error for a 'tags' or 'roles' that holds no tables."""
    for kind in kinds:
        section, noun = {"profile": ("tags", "tag"), "preset": ("roles", "role")}[kind]
        try:
            tables = tomllib.loads(request[f"{kind}_toml"] or "").get(section, {})
        except tomllib.TOMLDecodeError:
            continue
        if not isinstance(tables, dict) or not all(
            isinstance(table, dict) for table in tables.values()
        ):
            return TypeError(
                f"{CUSTOM} {kind}: '{section}' must hold one table per {noun}, "
                f"such as [{section}.spoiler]"
            )
    return exc


def load(request_json):
    request = json.loads(request_json)
    _write_custom(request)
    result = {"profile": None, "profile_error": None, "preset_error": None}
    if request["profile_toml"] is not None:
        try:
            result["profile"] = _profile_info(CUSTOM, [CUSTOM_PROFILES])
        except Exception as exc:
            result["profile_error"] = _failure(_explained(exc, request, ["profile"]))
    if request["preset_toml"] is not None:
        try:
            profiles.resolve_preset(CUSTOM)
        except Exception as exc:
            result["preset_error"] = _failure(_explained(exc, request, ["preset"]))
    return json.dumps(result)


def _line_col(text, position):
    before = text[:position]
    return before.count("\\n") + 1, position - (before.rfind("\\n") + 1) + 1


def _failure(exc):
    expected = isinstance(exc, (BBCodexError, ValueError, TypeError))
    message = str(exc)
    for kind, path in CUSTOM_FILES.items():
        message = message.replace(str(path), f"{CUSTOM} {kind}")
    return {
        "type": type(exc).__name__,
        "message": message,
        "traceback": None if expected else traceback.format_exc(),
    }


def run(request_json):
    request = json.loads(request_json)
    text = request["text"]
    kwargs = {
        "escape": request["escape"],
        "html_entities": request["html_entities"],
        "stored": request["stored"],
    }
    if request["preset"]:
        kwargs["preset"] = request["preset"]
    if request["unknown_tags"]:
        kwargs["unknown_tags"] = request["unknown_tags"]
    if request["profile"] == CUSTOM:
        kwargs["profile_dirs"] = [CUSTOM_PROFILES]
    result = {"markdown": None, "issues": None, "error": None,
              "validate_error": None, "positions_in": "input"}
    try:
        _write_custom(request)
        converter = BBCode(request["profile"], **kwargs)
    except Exception as exc:
        result["error"] = _failure(_explained(exc, request, CUSTOM_FILES))
        return json.dumps(result)
    try:
        result["markdown"] = converter.convert(text)
    except Exception as exc:
        result["error"] = _failure(exc)
    try:
        issues = converter.validate(text)
        located = text.replace("\\r\\n", "\\n").replace("\\r", "\\n")
        if request["stored"]:
            located = converter.decode_stored(text)
            result["positions_in"] = "decoded"
        result["issues"] = []
        for issue in issues:
            line, column = _line_col(located, issue.position)
            result["issues"].append({
                "tag": issue.tag, "message": issue.message,
                "position": issue.position, "line": line, "column": column,
            })
    except Exception as exc:
        result["validate_error"] = _failure(exc)
    return json.dumps(result)
`;

let calls = null;

function progress(step, label) {
  postMessage({ kind: "progress", step, label });
}

async function importPyodide() {
  const response = await fetch(`${PYODIDE_URL}pyodide.mjs`, {
    integrity: PYODIDE_MJS_INTEGRITY,
  });
  if (!response.ok) {
    throw new Error(`Could not download Pyodide (HTTP ${response.status})`);
  }
  const source = await response.text();
  const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
  try {
    return await import(url);
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function fetchWheel() {
  const response = await fetch(BBCODEX_WHEEL.url);
  if (!response.ok) {
    throw new Error(`Could not download bbcodex (HTTP ${response.status})`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const hex = Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
  if (hex !== BBCODEX_WHEEL.sha256) {
    throw new Error("The bbcodex wheel does not match its pinned SHA-256 hash");
  }
  return bytes;
}

async function start() {
  progress(1, `Loading Pyodide ${PYODIDE_VERSION}`);
  const { loadPyodide } = await importPyodide();
  const pyodide = await loadPyodide({ indexURL: PYODIDE_URL });
  progress(2, "Loading micropip");
  await pyodide.loadPackage("micropip");
  progress(3, `Installing bbcodex ${BBCODEX_WHEEL.version} from PyPI`);
  const wheel = await fetchWheel();
  const path = `/tmp/${BBCODEX_WHEEL.url.split("/").pop()}`;
  pyodide.FS.writeFile(path, wheel);
  const micropip = pyodide.pyimport("micropip");
  await micropip.install(`emfs:${path}`);
  pyodide.runPython(GLUE);
  const info = JSON.parse(pyodide.runPython("describe()"));
  calls = { load: pyodide.globals.get("load"), run: pyodide.globals.get("run") };
  info.pyodide = PYODIDE_VERSION;
  postMessage({ kind: "ready", info });
}

onmessage = (event) => {
  const { id, request } = event.data;
  try {
    const result = JSON.parse(calls[request.kind](JSON.stringify(request)));
    postMessage({ kind: "result", id, result });
  } catch (error) {
    postMessage({ kind: "result", id, result: { crash: String(error) } });
  }
};

start().catch((error) => {
  postMessage({ kind: "failed", message: String(error && error.message ? error.message : error) });
});
