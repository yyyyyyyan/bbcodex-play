"use strict";

const DEBOUNCE_MS = 250;
const TIMEOUT_MS = 10000;
const COMPRESS_FROM = 300;
const LINK_TEXT_LIMIT = 1000000;
const LINK_HASH_LIMIT = 2 * LINK_TEXT_LIMIT;
const LINK_TEXTS = {
  text: { packed: "z", label: "BBCode" },
  profile_toml: { packed: "profile_z", label: "custom profile" },
  preset_toml: { packed: "preset_z", label: "custom preset" },
};
const CUSTOM = "custom";
const KINDS = ["profile", "preset"];
const NO_DEFAULTS = { name: CUSTOM, stored: null, html_entities: false, preset: null, unknown_tags: null };
const NAME_SHOWN = 40;
const SAFE_URL = /^(?:https?:|mailto:|#)/i;
const IMAGE_URL = /^https?:/i;
const MEDIA_TAGS = ["video", "audio", "picture", "source", "track", "object", "embed", "iframe", "frame", "image"];
const URL_ATTRIBUTES = ["src", "srcset", "poster", "background", "data", "ping", "action", "formaction", "lowsrc", "dynsrc", "longdesc", "xlink:href"];

const SAMPLE = `[b]bbcodex[/b] converts BBCode to [i]Markdown[/i].

[quote=Ann]Is [u]this[/u] a [s]quote[/s]?[/quote]

[list]
[*]See the [url=https://example.com/]example link[/url]
[*]Hide a [spoiler]surprise[/spoiler]
[/list]

[code]print("[b]not bold[/b]")[/code]

[b]This tag is never closed.`;

const $ = (id) => document.getElementById(id);
const ui = {
  runs: $("runs"),
  loading: $("loading"),
  loadProgress: $("load-progress"),
  loadLabel: $("load-label"),
  loadTime: $("load-time"),
  profile: $("profile"),
  preset: $("preset"),
  unknownTags: $("unknown-tags"),
  stored: $("stored"),
  storedLabel: $("stored-label"),
  htmlEntities: $("html-entities"),
  escape: $("escape"),
  copyLink: $("copy-link"),
  linkStatus: $("link-status"),
  hint: $("option-hint"),
  input: $("input"),
  clear: $("clear"),
  issues: $("issues"),
  issuesNote: $("issues-note"),
  issuesCount: $("issues-count"),
  markdown: $("markdown"),
  copyMarkdown: $("copy-markdown"),
  error: $("error"),
  images: $("images"),
  rendered: $("rendered"),
};
const custom = Object.fromEntries(KINDS.map((kind) => [kind, {
  toggle: $(`custom-${kind}-toggle`),
  pane: $(`custom-${kind}-pane`),
  input: $(`custom-${kind}`),
  clear: $(`custom-${kind}-clear`),
  close: $(`custom-${kind}-close`),
  error: $(`custom-${kind}-error`),
  notes: $(`custom-${kind}-changes`),
  listed: false,
  read: null,
}]));

let info = null;
let worker = null;
let pending = null;
let queued = false;
let debounceTimer = null;
let lastMarkdown = "";
let restoringHash = false;
let copyingLink = false;
let stalledRequest = null;
let customProfile = NO_DEFAULTS;
let restoring = null;
let presetSetAside = false;
let entitiesChosen = false;
let linkPreset = null;
const chosen = { preset: "", unknownTags: "" };

function profileInfo(name) {
  if (name === CUSTOM) return customProfile;
  return info.profiles.find((p) => p.name === name) || info.profiles[0];
}

function toBase64Url(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text) {
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

async function pipeBytes(bytes, stream) {
  const piped = new Blob([bytes]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(piped).arrayBuffer());
}

async function compress(text) {
  const bytes = new TextEncoder().encode(text);
  return toBase64Url(await pipeBytes(bytes, new CompressionStream("deflate-raw")));
}

class TooLargeError extends Error {}

async function decompress(text, limit) {
  const stream = new Blob([fromBase64Url(text)]).stream()
    .pipeThrough(new DecompressionStream("deflate-raw"));
  const reader = stream.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      throw new TooLargeError();
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(await new Blob(chunks).arrayBuffer());
}

function utf8Length(text) {
  return new TextEncoder().encode(text).length;
}

function customToml(kind) {
  const toml = custom[kind].input.value;
  return toml.trim() === "" ? null : toml;
}

function usesCustom(kind) {
  const name = kind === "profile"
    ? ui.profile.value
    : chosen.preset || profileInfo(ui.profile.value).preset;
  return name === CUSTOM;
}

function profileUnreadable() {
  return profileInfo(ui.profile.value) === NO_DEFAULTS;
}

function usedToml(kind) {
  if (kind === "preset" && presetSetAside) return null;
  const fromBrokenLink = kind === "preset" && !chosen.preset && profileUnreadable()
    && linkPreset !== null && linkPreset === customToml(kind);
  if (!usesCustom(kind) && !fromBrokenLink) return null;
  return customToml(kind);
}

function customUnread() {
  return KINDS.some((kind) => customToml(kind) !== custom[kind].read);
}

function currentChoices() {
  return {
    profile: ui.profile.value,
    preset: chosen.preset,
    unknown_tags: chosen.unknownTags,
    stored: ui.stored.checked,
    html_entities: ui.htmlEntities.checked,
    escape: ui.escape.checked,
  };
}

async function buildHash() {
  const choices = currentChoices();
  const params = new URLSearchParams();
  params.set("bbcodex", info.version);
  params.set("profile", choices.profile);
  if (choices.preset) params.set("preset", choices.preset);
  if (choices.unknown_tags) params.set("unknown", choices.unknown_tags);
  params.set("stored", choices.stored ? "1" : "0");
  params.set("entities", choices.html_entities ? "1" : "0");
  params.set("escape", choices.escape ? "1" : "0");
  const texts = { text: ui.input.value };
  for (const kind of KINDS) {
    const toml = usedToml(kind);
    if (toml !== null) texts[`${kind}_toml`] = toml;
  }
  if (utf8Length(Object.values(texts).join("")) > LINK_TEXT_LIMIT) return null;
  for (const [name, text] of Object.entries(texts)) params.set(name, text);
  const plain = params.toString();
  let encoded = plain;
  if (plain.length > COMPRESS_FROM && "CompressionStream" in window) {
    try {
      for (const [name, text] of Object.entries(texts)) {
        const packed = await compress(text);
        params.delete(name);
        params.set(LINK_TEXTS[name].packed, packed);
      }
      const compressed = params.toString();
      if (compressed.length < plain.length) encoded = compressed;
    } catch {
      encoded = plain;
    }
  }
  return encoded.length <= LINK_HASH_LIMIT ? "#" + encoded : null;
}

async function readHash() {
  if (location.hash.length < 2) return null;
  if (location.hash.length - 1 > LINK_HASH_LIMIT) {
    return { ...emptyState(), problems: [tooLargeProblem("BBCode")] };
  }
  const params = new URLSearchParams(location.hash.slice(1));
  const state = {
    ...emptyState(),
    version: params.get("bbcodex") ?? "unknown",
    profile: params.get("profile"),
    preset: params.get("preset"),
    unknown_tags: params.get("unknown"),
    stored: flag(params.get("stored")),
    html_entities: flag(params.get("entities")),
    escape: flag(params.get("escape")),
    text: null,
  };
  let room = LINK_TEXT_LIMIT;
  for (const [name, { packed, label }] of Object.entries(LINK_TEXTS)) {
    try {
      const text = params.has(packed)
        ? await decompress(params.get(packed), room)
        : params.get(name);
      if (text === null) continue;
      room -= utf8Length(text);
      if (room < 0) throw new TooLargeError();
      state[name] = text;
    } catch (error) {
      if (name === "text") state.text = "";
      if (error instanceof TooLargeError) {
        state.problems.push(tooLargeProblem(label));
        break;
      }
      state.problems.push(`The link's ${label} is damaged, so the page could not read it.`);
    }
  }
  return state;
}

function tooLargeProblem(label) {
  return `The link holds over ${LINK_TEXT_LIMIT.toLocaleString("en-US")} bytes, so the page did not read its ${label}.`;
}

function clearHash() {
  history.replaceState(null, "", location.pathname + location.search);
}

function emptyState() {
  return {
    profile: null, preset: null, unknown_tags: null, stored: null,
    html_entities: null, escape: null, text: "", profile_toml: null,
    preset_toml: null, problems: [], version: null,
  };
}

function flag(value) {
  if (value === "1") return true;
  if (value === "0") return false;
  return null;
}

function fillSelect(select, defaultName, names) {
  const fallback = document.createElement("option");
  fallback.value = "";
  if (defaultName === null) {
    fallback.textContent = "Default";
  } else {
    fallback.textContent = `Default (${defaultName})`;
    fallback.dataset.name = defaultName;
  }
  select.replaceChildren(
    fallback,
    ...names
      .filter((name) => name !== defaultName)
      .map((name) => {
        const option = document.createElement("option");
        option.value = name;
        option.textContent = name;
        return option;
      }),
  );
}

function setOption(select, value) {
  if (value === null) return true;
  const match = [...select.options].find(
    (o) => o.value === value || o.dataset.name === value,
  );
  if (!match) return false;
  select.value = match.value;
  return true;
}

function fillProfiles(name) {
  const names = info.profiles.map((p) => p.name);
  if (custom.profile.listed) names.push(CUSTOM);
  ui.profile.replaceChildren(...names.map((n) => new Option(n, n)));
  if (!setOption(ui.profile, name)) ui.profile.selectedIndex = 0;
}

function fillChoices() {
  const profile = profileInfo(ui.profile.value);
  const presets = custom.preset.listed ? [...info.presets, CUSTOM] : info.presets;
  fillSelect(ui.preset, profile.preset, presets);
  fillSelect(ui.unknownTags, profile.unknown_tags, [
    "passthrough",
    "strip",
    "error",
  ]);
  setOption(ui.preset, chosen.preset);
  setOption(ui.unknownTags, chosen.unknownTags);
}

function applyProfileDefaults(previous = null) {
  const profile = profileInfo(ui.profile.value);
  const repaired = previous === NO_DEFAULTS;
  fillChoices();
  if (previous === null) {
    entitiesChosen = false;
    linkPreset = null;
  }
  if (repaired ? profile.stored === null : profile.stored !== previous?.stored) {
    ui.stored.checked = false;
  }
  ui.stored.disabled = profile.stored === null;
  ui.storedLabel.title = profile.stored === null
    ? `Profile '${profile.name}' has no stored form.`
    : `Read the post as ${profile.stored} stores it in its database.`;
  if (profile.html_entities !== previous?.html_entities && !(repaired && entitiesChosen)) {
    ui.htmlEntities.checked = profile.html_entities;
  }
  syncStored();
}

function listCustom(kind, select) {
  const listed = customToml(kind) !== null;
  if (listed === custom[kind].listed) return;
  custom[kind].listed = listed;
  if (kind === "profile") {
    const previous = ui.profile.value;
    fillProfiles(listed && select ? CUSTOM : previous);
    if (ui.profile.value !== previous) applyProfileDefaults();
  } else {
    if (listed && select) chosen.preset = CUSTOM;
    if (!listed && chosen.preset === CUSTOM) chosen.preset = "";
    fillChoices();
  }
}

function syncStored() {
  if (ui.stored.checked) {
    ui.htmlEntities.checked = false;
    ui.htmlEntities.disabled = true;
    showHint(`The stored form decodes HTML entities already, so that option is off.`);
  } else {
    ui.htmlEntities.disabled = false;
    showHint("");
  }
}

function showHint(text) {
  ui.hint.textContent = text;
}

function shortName(name) {
  const chars = [...name];
  return chars.length > NAME_SHOWN ? `'${chars.slice(0, NAME_SHOWN).join("")}…'` : `'${name}'`;
}

function lacksToml(state, kind) {
  return state[kind] === CUSTOM && state[`${kind}_toml`] === null;
}

function applyTexts(state) {
  if (state.text !== null) ui.input.value = state.text;
  for (const kind of KINDS) {
    const toml = state[`${kind}_toml`];
    if (toml !== null) custom[kind].input.value = toml;
  }
  presetSetAside = state.preset_toml === null && customToml("preset") !== null;
}

function applyState(state) {
  const missing = [];
  chosen.preset = "";
  chosen.unknownTags = "";
  if (!custom.profile.error.hidden) customProfile = NO_DEFAULTS;
  if (lacksToml(state, "profile") || !setOption(ui.profile, state.profile)) {
    ui.profile.selectedIndex = 0;
    missing.push(`profile ${shortName(state.profile)}`);
  }
  applyProfileDefaults();
  linkPreset = state.preset_toml;
  if (!lacksToml(state, "preset") && setOption(ui.preset, state.preset)) {
    chosen.preset = state.preset ?? "";
  } else {
    chosen.preset = "";
    missing.push(`preset ${shortName(state.preset)}`);
  }
  if (setOption(ui.unknownTags, state.unknown_tags)) {
    chosen.unknownTags = state.unknown_tags ?? "";
  } else {
    chosen.unknownTags = "";
    missing.push(`unknown tags option ${shortName(state.unknown_tags)}`);
  }
  if (state.stored !== null && (!ui.stored.disabled || profileUnreadable())) {
    ui.stored.checked = state.stored;
  }
  syncStored();
  if (state.html_entities !== null && !ui.htmlEntities.disabled) {
    ui.htmlEntities.checked = state.html_entities;
    entitiesChosen = true;
  }
  if (state.escape !== null) ui.escape.checked = state.escape;
  const problems = [...state.problems];
  if (missing.length > 0) {
    problems.push(`bbcodex ${info.version} has no ${missing.join(" or ")}, so the page uses the default.`);
  }
  if (state.version !== null && state.version !== info.version) {
    problems.push(
      `This link is from another bbcodex version. The page runs ${info.version}.`,
      ...KINDS.filter(usedToml).map((kind) => custom[kind].notes.textContent),
      info.changes,
    );
  }
  if (problems.length > 0) showHint(problems.filter(Boolean).join(" "));
}

function startWorker() {
  const started = performance.now();
  const ticker = setInterval(() => {
    ui.loadTime.textContent = `${((performance.now() - started) / 1000).toFixed(0)} s`;
  }, 500);
  worker = new Worker("worker.js", { type: "module" });
  worker.onmessage = (event) => {
    const message = event.data;
    if (message.kind === "progress") {
      ui.loadProgress.value = message.step;
      ui.loadLabel.textContent = message.label;
    } else if (message.kind === "ready") {
      clearInterval(ticker);
      onReady(message.info);
    } else if (message.kind === "failed") {
      clearInterval(ticker);
      ui.loadProgress.hidden = true;
      ui.loadLabel.textContent = `bbcodex could not load: ${message.message}. Reload the page to try again.`;
      ui.loadTime.textContent = "";
    } else if (message.kind === "result") {
      onResult(message.id, message.result);
    }
  };
}

let nextId = 0;

function convert() {
  if (!info) return;
  if (pending) {
    queued = true;
    return;
  }
  const id = ++nextId;
  const request = nextRequest();
  if (JSON.stringify(request) === stalledRequest) return;
  stalledRequest = null;
  const timer = setTimeout(() => onTimeout(id), TIMEOUT_MS);
  pending = { id, timer, request };
  worker.postMessage({ id, request });
}

function nextRequest() {
  if (customUnread()) {
    return { kind: "load", profile_toml: customToml("profile"), preset_toml: customToml("preset") };
  }
  if (restoring) {
    applyState(restoring);
    restoring = null;
  }
  return {
    kind: "run",
    ...currentChoices(),
    text: ui.input.value,
    profile_toml: usedToml("profile"),
    preset_toml: usedToml("preset"),
  };
}

function onTimeout(id) {
  if (!pending || pending.id !== id) return;
  const { request } = pending;
  const usesToml = request.profile_toml !== null || request.preset_toml !== null;
  const advice = usesToml
    ? "Look for a slow pattern in the custom TOML."
    : "Report a minimal, redacted example at https://github.com/yyyyyyyan/bbcodex/issues.";
  stalledRequest = JSON.stringify(request);
  pending = null;
  queued = false;
  worker.terminate();
  info = null;
  setControlsEnabled(false);
  showResult({
    error: {
      type: "Timeout",
      message: `The conversion took more than ${TIMEOUT_MS / 1000} seconds, so the page stopped it. ${advice}`,
    },
  });
  ui.loadProgress.value = 0;
  ui.loading.hidden = false;
  startWorker();
}

function onResult(id, result) {
  if (!pending || pending.id !== id) return;
  clearTimeout(pending.timer);
  const { request } = pending;
  pending = null;
  if (request.kind === "load") {
    onLoaded(request, result);
    queued = false;
    convert();
    return;
  }
  if (result.error && presetSetAside && usesCustom("preset")) {
    result.error.message += "\n\nThe link holds no custom preset, and the page left yours out. Edit yours to use it.";
  }
  showResult(result);
  if (queued) {
    queued = false;
    convert();
  }
}

function onLoaded(request, result) {
  const crash = result.crash ? { type: "Error", message: result.crash } : null;
  for (const kind of KINDS) {
    custom[kind].read = request[`${kind}_toml`];
    writeError(custom[kind].error, crash || result[`${kind}_error`]);
    const { notes } = custom[kind];
    notes.textContent = (result[`${kind}_notes`] ?? []).join(" ");
    notes.hidden = notes.textContent === "";
  }
  if (result.profile) {
    const previous = customProfile;
    customProfile = result.profile;
    if (ui.profile.value === CUSTOM) applyProfileDefaults(previous);
  }
}

function scheduleConvert() {
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(convert, DEBOUNCE_MS);
}

function setControlsEnabled(enabled) {
  for (const control of [ui.profile, ui.preset, ui.unknownTags, ui.escape]) {
    control.disabled = !enabled;
  }
  ui.copyLink.disabled = !enabled || copyingLink;
  if (enabled) {
    ui.stored.disabled = profileInfo(ui.profile.value).stored === null;
    ui.htmlEntities.disabled = ui.stored.checked;
  } else {
    ui.stored.disabled = true;
    ui.htmlEntities.disabled = true;
  }
}

async function onReady(readyInfo) {
  const firstLoad = ui.profile.options.length === 0;
  info = readyInfo;
  ui.loading.hidden = true;
  const link = document.createElement("a");
  link.href = `https://pypi.org/project/bbcodex/${info.version}/`;
  link.textContent = `bbcodex ${info.version}`;
  ui.runs.replaceChildren("Runs ", link, ` in Pyodide ${info.pyodide}`);
  if (firstLoad) {
    fillProfiles(null);
    applyProfileDefaults();
    restoring = await readHash();
    if (restoring) clearHash();
  }
  for (const kind of KINDS) listCustom(kind, restoring === null);
  setControlsEnabled(true);
  convert();
}

function writeError(box, error) {
  if (!error) {
    box.hidden = true;
    box.textContent = "";
    return;
  }
  box.hidden = false;
  let text = `${error.type}: ${error.message}`;
  if (error.traceback) {
    text += "\n\nThis looks like a bug in bbcodex. Report a minimal, redacted example at https://github.com/yyyyyyyan/bbcodex/issues.\n\n" + error.traceback;
  }
  box.textContent = text;
}

function showResult(result) {
  if (result.crash) {
    writeError(ui.error, { type: "Error", message: result.crash });
    return;
  }
  writeError(ui.error, result.error);
  lastMarkdown = result.markdown ?? "";
  ui.markdown.value = lastMarkdown;
  render();
  showIssues(result);
}

function showIssues(result) {
  ui.issues.replaceChildren();
  ui.issuesCount.textContent = "";
  if (result.validate_error) {
    ui.issuesNote.textContent = `validate failed: ${result.validate_error.type}: ${result.validate_error.message}`;
    return;
  }
  if (!result.issues) {
    ui.issuesNote.textContent = "";
    return;
  }
  const { issues } = result;
  if (issues.length === 0) {
    ui.issuesNote.textContent = "validate reports no issues.";
    return;
  }
  ui.issuesNote.textContent = result.positions_in === "decoded"
    ? "Lines and columns count in the BBCode as typed, after the stored form is decoded."
    : "Select an issue to find it in the BBCode.";
  ui.issuesCount.textContent = String(issues.length);
  for (const issue of issues) {
    const item = document.createElement("li");
    const where = document.createElement("span");
    where.className = "issue-where";
    where.textContent = `Line ${issue.line}, column ${issue.column}.`;
    const what = document.createElement("span");
    what.className = "issue-what";
    what.textContent = `[${issue.tag}]: ${issue.message}`;
    if (result.positions_in === "input") {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "issue";
      button.append(where, " ", what);
      button.addEventListener("click", () => selectPosition(issue.line, issue.column));
      item.append(button);
    } else {
      item.append(where, " ", what);
    }
    ui.issues.append(item);
  }
}

function selectPosition(line, column) {
  const lines = ui.input.value.split("\n");
  let offset = 0;
  for (let i = 0; i < line - 1 && i < lines.length; i++) offset += lines[i].length + 1;
  offset += [...(lines[line - 1] || "")].slice(0, column - 1).join("").length;
  ui.input.focus();
  ui.input.setSelectionRange(offset, offset + 1);
}

function keepSafeUrls(node) {
  if (node.nodeType !== Node.ELEMENT_NODE) return;
  const tag = node.localName;
  for (const attribute of [...node.attributes]) {
    const name = attribute.name.toLowerCase();
    const keep = (name === "href" && tag === "a" && SAFE_URL.test(attribute.value.trim()))
      || (name === "src" && tag === "img" && IMAGE_URL.test(attribute.value.trim()))
      || (name !== "href" && name !== "src" && !URL_ATTRIBUTES.includes(name));
    if (!keep) node.removeAttribute(attribute.name);
  }
  if (tag === "a" && node.hasAttribute("href")) {
    node.target = "_blank";
    node.rel = "noopener noreferrer nofollow ugc";
  }
}

function render() {
  if (!window.marked || !window.DOMPurify) {
    ui.rendered.textContent = "The Markdown renderer did not load.";
    return;
  }
  const html = window.marked.parse(lastMarkdown, { gfm: true, async: false });
  const fragment = window.DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ["style", "form", "button", "textarea", "select", "option", ...MEDIA_TAGS],
    FORBID_ATTR: ["style", "class", "id", ...URL_ATTRIBUTES.filter((a) => a !== "src")],
    RETURN_DOM_FRAGMENT: true,
  });
  for (const input of fragment.querySelectorAll("input:not([type=checkbox])")) {
    input.remove();
  }
  if (!ui.images.checked) {
    for (const image of fragment.querySelectorAll("img")) {
      const stand = document.createElement("span");
      stand.className = "image-stand-in";
      const alt = image.getAttribute("alt");
      const src = image.getAttribute("src") || "no address";
      stand.textContent = alt ? `Image "${alt}": ${src}` : `Image: ${src}`;
      image.replaceWith(stand);
    }
  } else {
    for (const image of fragment.querySelectorAll("img")) {
      image.referrerPolicy = "no-referrer";
      image.loading = "lazy";
    }
  }
  ui.rendered.replaceChildren(fragment);
}

if (window.DOMPurify) window.DOMPurify.addHook("afterSanitizeAttributes", keepSafeUrls);
ui.input.addEventListener("input", scheduleConvert);
ui.profile.addEventListener("change", () => {
  applyProfileDefaults();
  scheduleConvert();
});
ui.preset.addEventListener("change", () => {
  chosen.preset = ui.preset.value;
  linkPreset = null;
  if (chosen.preset === CUSTOM) presetSetAside = false;
});
ui.unknownTags.addEventListener("change", () => {
  chosen.unknownTags = ui.unknownTags.value;
});
for (const control of [ui.preset, ui.unknownTags, ui.htmlEntities, ui.escape]) {
  control.addEventListener("change", scheduleConvert);
}
ui.htmlEntities.addEventListener("change", () => {
  entitiesChosen = true;
});
ui.stored.addEventListener("change", () => {
  syncStored();
  scheduleConvert();
});
ui.images.addEventListener("change", render);
ui.clear.addEventListener("click", () => {
  ui.input.value = "";
  ui.input.focus();
  scheduleConvert();
});

function openCustom(kind) {
  for (const other of KINDS) {
    custom[other].pane.hidden = other !== kind;
    custom[other].toggle.setAttribute("aria-expanded", String(other === kind));
  }
}

function onTomlInput(kind) {
  if (kind === "preset") {
    presetSetAside = false;
    linkPreset = null;
  }
  if (info) listCustom(kind, true);
  scheduleConvert();
}

for (const kind of KINDS) {
  const { toggle, pane, input, clear, close } = custom[kind];
  toggle.addEventListener("click", () => {
    openCustom(pane.hidden ? kind : null);
    if (!pane.hidden) input.focus();
  });
  close.addEventListener("click", () => {
    openCustom(null);
    toggle.focus();
  });
  clear.addEventListener("click", () => {
    input.value = "";
    input.focus();
    onTomlInput(kind);
  });
  input.addEventListener("input", () => onTomlInput(kind));
}

async function copy(text, button, done) {
  try {
    await navigator.clipboard.writeText(text);
    flash(button, done);
    return true;
  } catch (error) {
    flash(button, "Copy failed");
    return false;
  }
}

function flash(button, text) {
  const original = button.dataset.label || button.textContent;
  button.dataset.label = original;
  button.textContent = text;
  setTimeout(() => {
    button.textContent = original;
  }, 1500);
}

ui.copyLink.addEventListener("click", async () => {
  if (copyingLink) return;
  if (restoring || (ui.profile.value === CUSTOM && customUnread())) {
    ui.linkStatus.textContent = "bbcodex is still reading the custom TOML. Try again in a moment.";
    return;
  }
  copyingLink = true;
  ui.copyLink.disabled = true;
  ui.linkStatus.textContent = "";
  try {
    const hash = await buildHash();
    if (hash === null) {
      ui.linkStatus.textContent = "This draft is too large to share as a link. Shorten it and try again.";
      return;
    }
    const shareURL = new URL(location.href);
    shareURL.hash = hash;
    const length = shareURL.href.length.toLocaleString("en-US");
    ui.linkStatus.textContent = (await copy(shareURL.href, ui.copyLink, "Copied"))
      ? `The link is ${length} characters long.`
      : `The browser did not allow copying the ${length}-character link.`;
  } catch {
    ui.linkStatus.textContent = "Could not create the share link.";
  } finally {
    copyingLink = false;
    ui.copyLink.disabled = !info;
  }
});
ui.copyMarkdown.addEventListener("click", () => copy(lastMarkdown, ui.copyMarkdown, "Copied"));

window.addEventListener("hashchange", async () => {
  if (!info || restoringHash) return;
  restoringHash = true;
  try {
    const state = await readHash();
    if (state) {
      applyTexts(state);
      restoring = state;
      for (const kind of KINDS) listCustom(kind, false);
      clearHash();
      convert();
    }
  } finally {
    restoringHash = false;
  }
});

readHash().then((state) => {
  if (info) return;
  ui.input.value = SAMPLE;
  if (state) applyTexts(state);
});
startWorker();
