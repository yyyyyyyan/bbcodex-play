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
import traceback

import bbcodex
from bbcodex import BBCode, BBCodexError, Preset, Profile

try:
    from bbcodex.profiles import load_profile
except ImportError:
    load_profile = None


def _profile_info(name):
    info = {"name": name, "stored": None, "html_entities": False,
            "preset": None, "unknown_tags": None}
    if load_profile is None:
        return info
    try:
        resolved = load_profile(name, [])
    except Exception:
        return info
    preset = resolved.default_preset
    if preset is None:
        preset = "gfm"
    info.update(
        stored=resolved.stored_form,
        html_entities=bool(resolved.html_entities),
        preset=str(preset) if isinstance(preset, str) else None,
        unknown_tags=str(resolved.unknown_tags),
    )
    return info


def describe():
    return json.dumps({
        "version": bbcodex.__version__,
        "profiles": [_profile_info(p.value) for p in Profile],
        "presets": [p.value for p in Preset],
    })


def _line_col(text, position):
    before = text[:position]
    return before.count("\\n") + 1, position - (before.rfind("\\n") + 1) + 1


def _failure(exc):
    expected = isinstance(exc, (BBCodexError, ValueError, TypeError))
    return {
        "type": type(exc).__name__,
        "message": str(exc),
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
    result = {"markdown": None, "issues": None, "error": None,
              "validate_error": None, "positions_in": "input"}
    try:
        converter = BBCode(request["profile"], **kwargs)
    except Exception as exc:
        result["error"] = _failure(exc)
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

let run = null;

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
  run = pyodide.globals.get("run");
  info.pyodide = PYODIDE_VERSION;
  postMessage({ kind: "ready", info });
}

onmessage = (event) => {
  const { id, request } = event.data;
  try {
    const result = JSON.parse(run(JSON.stringify(request)));
    postMessage({ kind: "result", id, result });
  } catch (error) {
    postMessage({ kind: "result", id, result: { crash: String(error) } });
  }
};

start().catch((error) => {
  postMessage({ kind: "failed", message: String(error && error.message ? error.message : error) });
});
