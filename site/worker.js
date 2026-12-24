// Runs bbcodex in Pyodide, off the page's main thread, so that a slow
// conversion never freezes the page and the page can stop it.

const BBCODEX_WHEEL = {
  version: "0.3.0",
  url: "https://files.pythonhosted.org/packages/d7/1f/0c779eff530e26c3f8507a840f90e8206a9335dc2a0a691facc0853b5877/bbcodex-0.3.0-py3-none-any.whl",
  sha256: "e133a96ec4db26137ecbbf401bbf064ee3b0f60561f3849dbd2403ea9ca95b3c",
};

const CHANGES =
  "Headings, media, mentions, [list=\"1\"] and tags such as [foo_bar] may convert differently.";

const PYODIDE_VERSION = "314.0.8";
const PYODIDE_URL = `https://cdn.jsdelivr.net/pyodide/v${PYODIDE_VERSION}/full/`;
const PYODIDE_MJS_INTEGRITY =
  "sha384-VR+eYp8LZKGhhQ7Nql3TONJIMizM0VRxz87k6V7IyuQHElicjy7ULmkOuB2LFR3b";

const GLUE = `
import json
import re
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
MERGED_TAGS = {
    "gazelle": {
        "headline": ("[headline=1] to [headline=4]",
                     ["headline_1", "headline_2", "headline_3", "headline_4"]),
        "img": ("[img=URL]", ["img_attr"]),
    },
    "xenforo": {
        "heading": ("[heading=1] to [heading=3]",
                    ["heading_1", "heading_2", "heading_3"]),
        "media": ("YouTube, Vimeo, Dailymotion and Twitter media",
                  ["media_youtube_start", "media_youtube", "media_vimeo",
                   "media_dailymotion", "media_twitter"]),
    },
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


def _quoted(names):
    return ", ".join(f"'{name}'" for name in names)


def _variant_notes(data, section):
    """Say that the variants of a custom profile or preset match more in 0.3.0.

    0.2.0 compared a variant's key with the whole attribute as written.
    """
    tables = {
        name: table["variants"] for name, table in data.get(section, {}).items()
        if table.get("variants")
    }
    if not tables:
        return []
    notes = [
        "Since bbcodex 0.3.0, a variant matches the first value of the attribute, "
        "whatever its case and quotes. So the variants of "
        f"{_quoted(tables)} can apply to more tags, and a different template can "
        "hide text."
    ]
    for name, variants in tables.items():
        for key in variants:
            plain = key.strip()[1:-1]
            if not re.fullmatch(r"""(["']).+\\1""", key.strip()):
                continue
            advice = f"'{plain}' applies instead."
            if plain not in variants:
                bare = re.fullmatch(r"[A-Za-z0-9_-]+", plain)
                advice = f"write [{section}.{name}.variants.{plain if bare else json.dumps(plain)}]."
            notes.append(f"The key '{key}' of '{name}' no longer matches: {advice}")
    return notes


def _profile_notes(toml):
    """Say what bbcodex 0.3.0 reads in another way in a custom profile.

    0.3.0 merged some tags of two built-in profiles into one tag each. It gives
    no error for a profile that still excludes or redefines an old name.
    """
    data = tomllib.loads(toml)
    tags = data.get("tags", {})
    excluded = data.get("exclude_tags", [])
    notes = _variant_notes(data, "tags")
    merged = {
        old for layer in data.get("layers", [])
        for _, old_names in MERGED_TAGS.get(layer, {}).values() for old in old_names
    }
    named = [
        name for name, table in tags.items()
        if "_" in name and name not in merged and not {"pattern", "open"} & table.keys()
    ]
    if named:
        notes.append(
            f"Since bbcodex 0.3.0, a tag name can hold an underscore, so {_quoted(named)} "
            "now applies. A template without {content} hides the text."
        )
    for layer in data.get("layers", []):
        for name, (reads, old_names) in MERGED_TAGS.get(layer, {}).items():
            gone = [
                old for old in old_names
                if old in excluded
                or (old in tags and not {"pattern", "open"} & tags[old].keys())
            ]
            if name in excluded or (name in tags and "attr_as_text" not in tags[name]):
                notes.append(
                    f"Since bbcodex 0.3.0, the '{name}' tag of '{layer}' also reads "
                    f"{reads}. Your profile replaces or excludes it, so check how "
                    "those convert."
                )
            elif gone:
                notes.append(
                    f"bbcodex 0.3.0 merged {_quoted(gone)} of '{layer}' into '{name}', "
                    f"which reads {reads}. Use '{name}': the old name has no effect."
                )
    return notes


def load(request_json):
    request = json.loads(request_json)
    _write_custom(request)
    result = {"profile": None, "profile_error": None, "preset_error": None,
              "profile_notes": [], "preset_notes": []}
    if request["profile_toml"] is not None:
        try:
            result["profile"] = _profile_info(CUSTOM, [CUSTOM_PROFILES])
            result["profile_notes"] = _profile_notes(request["profile_toml"])
        except Exception as exc:
            result["profile_error"] = _failure(_explained(exc, request, ["profile"]))
    if request["preset_toml"] is not None:
        try:
            profiles.resolve_preset(CUSTOM)
            result["preset_notes"] = _variant_notes(
                tomllib.loads(request["preset_toml"]), "roles"
            )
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
  info.changes = CHANGES;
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
