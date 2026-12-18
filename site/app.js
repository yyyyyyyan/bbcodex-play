"use strict";

const DEBOUNCE_MS = 250;
const TIMEOUT_MS = 10000;
const COMPRESS_FROM = 300;
const LINK_TEXT_LIMIT = 1000000;
const LINK_HASH_LIMIT = 2 * LINK_TEXT_LIMIT;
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

let info = null;
let worker = null;
let pending = null;
let queued = false;
let debounceTimer = null;
let lastMarkdown = "";
let restoringHash = false;
let copyingLink = false;
let stalledRequest = null;
const chosen = { preset: "", unknownTags: "" };

function profileInfo(name) {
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

async function decompress(text) {
  const stream = new Blob([fromBase64Url(text)]).stream()
    .pipeThrough(new DecompressionStream("deflate-raw"));
  const reader = stream.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > LINK_TEXT_LIMIT) {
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
  params.set("profile", choices.profile);
  if (choices.preset) params.set("preset", choices.preset);
  if (choices.unknown_tags) params.set("unknown", choices.unknown_tags);
  params.set("stored", choices.stored ? "1" : "0");
  params.set("entities", choices.html_entities ? "1" : "0");
  params.set("escape", choices.escape ? "1" : "0");
  const text = ui.input.value;
  if (utf8Length(text) > LINK_TEXT_LIMIT) return null;
  params.set("text", text);
  const plain = params.toString();
  let encoded = plain;
  if (plain.length > COMPRESS_FROM && "CompressionStream" in window) {
    try {
      const packed = await compress(text);
      params.delete("text");
      params.set("z", packed);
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
    return { ...emptyState(), tooLarge: true };
  }
  const params = new URLSearchParams(location.hash.slice(1));
  const state = {
    profile: params.get("profile"),
    preset: params.get("preset"),
    unknown_tags: params.get("unknown"),
    stored: flag(params.get("stored")),
    html_entities: flag(params.get("entities")),
    escape: flag(params.get("escape")),
    text: params.get("text"),
    damaged: false,
    tooLarge: false,
  };
  if (params.has("z")) {
    try {
      state.text = await decompress(params.get("z"));
    } catch (error) {
      state.text = "";
      state.tooLarge = error instanceof TooLargeError;
      state.damaged = !state.tooLarge;
    }
  } else if (state.text !== null && utf8Length(state.text) > LINK_TEXT_LIMIT) {
    state.text = "";
    state.tooLarge = true;
  }
  return state;
}

function clearHash() {
  history.replaceState(null, "", location.pathname + location.search);
}

function emptyState() {
  return {
    profile: null, preset: null, unknown_tags: null, stored: null,
    html_entities: null, escape: null, text: "", damaged: false, tooLarge: false,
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

function applyProfileDefaults() {
  const profile = profileInfo(ui.profile.value);
  fillSelect(ui.preset, profile.preset, info.presets);
  fillSelect(ui.unknownTags, profile.unknown_tags, [
    "passthrough",
    "strip",
    "error",
  ]);
  ui.stored.checked = false;
  ui.stored.disabled = profile.stored === null;
  ui.storedLabel.title = profile.stored === null
    ? `Profile '${profile.name}' has no stored form.`
    : `Read the post as ${profile.stored} stores it in its database.`;
  ui.htmlEntities.checked = profile.html_entities;
  syncStored();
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

function applyState(state) {
  const missing = [];
  if (!setOption(ui.profile, state.profile)) {
    ui.profile.selectedIndex = 0;
    missing.push(`profile ${shortName(state.profile)}`);
  }
  applyProfileDefaults();
  if (setOption(ui.preset, state.preset)) {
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
  if (state.stored !== null && !ui.stored.disabled) ui.stored.checked = state.stored;
  syncStored();
  if (state.html_entities !== null && !ui.htmlEntities.disabled) {
    ui.htmlEntities.checked = state.html_entities;
  }
  if (state.escape !== null) ui.escape.checked = state.escape;
  if (state.text !== null) ui.input.value = state.text;
  const problems = [];
  if (state.damaged) problems.push("The link's BBCode is damaged, so the page could not read it.");
  if (state.tooLarge) {
    problems.push(`The link's BBCode is over ${LINK_TEXT_LIMIT.toLocaleString("en-US")} bytes, so the page did not read it.`);
  }
  if (missing.length > 0) {
    problems.push(`bbcodex ${info.version} has no ${missing.join(" or ")}, so the page uses the default.`);
  }
  if (problems.length > 0) showHint(problems.join(" "));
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
  const request = { ...currentChoices(), text: ui.input.value };
  if (JSON.stringify(request) === stalledRequest) return;
  stalledRequest = null;
  const timer = setTimeout(() => onTimeout(id), TIMEOUT_MS);
  pending = { id, timer, request };
  worker.postMessage({ id, request });
}

function onTimeout(id) {
  if (!pending || pending.id !== id) return;
  stalledRequest = JSON.stringify(pending.request);
  pending = null;
  queued = false;
  worker.terminate();
  info = null;
  setControlsEnabled(false);
  showResult({
    error: {
      type: "Timeout",
      message: `The conversion took more than ${TIMEOUT_MS / 1000} seconds, so the page stopped it. Report a minimal, redacted example at https://github.com/yyyyyyyan/bbcodex/issues.`,
    },
  });
  ui.loadProgress.value = 0;
  ui.loading.hidden = false;
  startWorker();
}

function onResult(id, result) {
  if (!pending || pending.id !== id) return;
  clearTimeout(pending.timer);
  pending = null;
  showResult(result);
  if (queued) {
    queued = false;
    convert();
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
    ui.profile.replaceChildren(...info.profiles.map((p) => new Option(p.name, p.name)));
    applyProfileDefaults();
    const state = await readHash();
    if (state) {
      const typed = ui.input.value;
      applyState(state);
      ui.input.value = typed;
      clearHash();
    }
  }
  setControlsEnabled(true);
  convert();
}

function showError(error) {
  if (!error) {
    ui.error.hidden = true;
    ui.error.textContent = "";
    return;
  }
  ui.error.hidden = false;
  let text = `${error.type}: ${error.message}`;
  if (error.traceback) {
    text += "\n\nThis looks like a bug in bbcodex. Report a minimal, redacted example at https://github.com/yyyyyyyan/bbcodex/issues.\n\n" + error.traceback;
  }
  ui.error.textContent = text;
}

function showResult(result) {
  if (result.crash) {
    showError({ type: "Error", message: result.crash });
    return;
  }
  showError(result.error);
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
  const issues = result.issues || [];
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
  setOption(ui.preset, chosen.preset);
  setOption(ui.unknownTags, chosen.unknownTags);
  scheduleConvert();
});
ui.preset.addEventListener("change", () => {
  chosen.preset = ui.preset.value;
});
ui.unknownTags.addEventListener("change", () => {
  chosen.unknownTags = ui.unknownTags.value;
});
for (const control of [ui.preset, ui.unknownTags, ui.htmlEntities, ui.escape]) {
  control.addEventListener("change", scheduleConvert);
}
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
      applyState(state);
      clearHash();
      convert();
    }
  } finally {
    restoringHash = false;
  }
});

readHash().then((state) => {
  if (!info) ui.input.value = state && state.text !== null ? state.text : SAMPLE;
});
startWorker();
