# bbcodex playground

The bbcodex playground at [play.bbcodex.md](https://play.bbcodex.md/) converts BBCode to Markdown in your browser. Paste a post, choose a profile for the platform it came from and a preset for where it's going, and the page shows the Markdown, the Markdown rendered and the issues that `validate` reports.

[bbcodex](https://github.com/yyyyyyyan/bbcodex) is a Python library and command-line tool. Its documentation is at [bbcodex.md](https://bbcodex.md/).

## How the page works

The page runs bbcodex in [Pyodide](https://pyodide.org/), Python compiled to WebAssembly, in a web worker. On the first visit it downloads Pyodide from the jsDelivr CDN and the bbcodex wheel from PyPI, about 6.5 MB in all, and the browser caches them. The conversion runs in the browser, and the page sends nothing you type anywhere.

The page converts as you type. A conversion that takes more than 10 seconds stops, and the page starts bbcodex again.

## Options

The page offers the `BBCode` options that matter for one pasted post.

| Option | `BBCode` parameter |
|---|---|
| Profile | `profile`, from the names in `bbcodex.Profile`, or `custom` |
| Preset | `preset`, from the names in `bbcodex.Preset`, the profile's default, or `custom` |
| Unknown tags | `unknown_tags`, or the profile's default |
| Stored form | `stored`, for a profile that has a stored form |
| Decode HTML entities | `html_entities`, which starts at the profile's default |
| Escape Markdown | `escape` |

It leaves out `extra_tags`, which takes `TagDef` objects, so it needs Python code. It also leaves out `max_output_ratio`, because the default limit allows any post that a person writes.

## Custom profiles and presets

Under Custom, the Profile and Preset buttons each open a pane for the TOML of a profile file or a preset file. Write the file as the [profiles guide](https://bbcodex.md/guide/profiles/) and the [presets guide](https://bbcodex.md/guide/presets/) describe, or paste one. To build on a built-in profile or preset, name it in `layers`:

```toml
layers = ["common"]

[tags.strike]
role = "strikethrough"
```

Once a pane holds TOML, the Profile or Preset list shows it as `custom` and selects it. bbcodex reads the TOML with its own loader, so the pane shows the error that bbcodex raises for a file. The pane also says when bbcodex 0.3.0 reads the TOML in another way than 0.2.0: for variants, for a tag name with an underscore, and for a `gazelle` or `xenforo` tag that it merged into another. Clear the pane to take `custom` off the list.

The library and the command-line tool load a profile file from a directory of yours, but they load preset files only from the package. To use a custom preset outside the playground, build it as a [`PresetDef` in Python](https://bbcodex.md/guide/presets/#presets-in-python).

## Share a conversion

Choose **Copy link** to copy a share URL. The URL stores a snapshot of the full BBCode, the options and the custom TOML that they use in its fragment, after the `#`. It can compress long inputs, and opening a share link restores its input, options and custom TOML. Edits stay in the current tab until you share them, and opening an older link still restores the version it carried.

The link also names the bbcodex version that made it, but the page always converts with the version that it runs. When a link comes from another version, or names none, the page says so and lists what may convert differently. When the link's custom profile has an error, the page keeps the link's options until you correct the profile.

The playground accepts up to 1,000,000 bytes of BBCode and custom TOML together, and a two-million-character fragment. When a share link would exceed either limit, the playground asks you to shorten the draft. For a public bug report, use a minimal example with any private details removed.

## Safety

The rendered pane shows HTML built from the input, so the page treats it as untrusted.

- [marked](https://marked.js.org/) renders the Markdown, and [DOMPurify](https://github.com/cure53/DOMPurify) sanitizes the HTML before the page shows it.
- Links keep only `http`, `https`, `mailto` and `#` addresses, and open in a new tab without a referrer.
- Images load only when you select Load images, so opening a link doesn't contact the hosts that a post names. The page removes video, audio, embedded frames and every other attribute that loads an address, such as `poster` and `background`.
- The BBCode and Markdown panes are text areas, which never read their content as HTML.

A Content Security Policy in `index.html` covers the page itself, where the rendered HTML is shown. It lets the page run scripts only from its own files and the two pinned files of marked and DOMPurify, and loads no styles, fonts or frames from other sites. It doesn't cover the web worker that runs bbcodex: GitHub Pages sends no Content Security Policy header, and a policy in a `<meta>` element applies only to its own page. The worker runs only the page's own code and Pyodide, and it never handles HTML.

## Pinned files

The page checks some files that it downloads against a hash, and finds the others only by the version in their address.

| File | How the page pins it |
|---|---|
| marked and DOMPurify | Version in the address, and a SHA-384 hash that the browser checks (Subresource Integrity) |
| Pyodide's `pyodide.mjs` | Version in the address, and a SHA-384 hash that the page checks before it runs the file |
| bbcodex wheel | Address on PyPI, and a SHA-256 hash that the page checks before it installs the wheel |
| Pyodide's `pyodide-lock.json`, `pyodide.asm.mjs`, `pyodide.asm.wasm` and `python_stdlib.zip` | Version in the address only |
| micropip | The hash in `pyodide-lock.json`, which is pinned by its address only |

## Run it locally

The page needs an HTTP server, because a browser doesn't start a web worker from a `file:` URL:

```bash
python3 -m http.server --directory site 8000
```

Then open `http://localhost:8000/`.

`make test` checks the syntax of the page's two scripts. It needs Node.js.

`make test-browser` opens the page in Chromium and tests the custom TOML panes with the real bbcodex. It needs [uv](https://docs.astral.sh/uv/) and a network connection, because the page downloads Pyodide and bbcodex. Install the browser once with `uvx playwright@1.66.1 install chromium`.

The Tests workflow runs both on every pull request.

## Update bbcodex or Pyodide

`site/worker.js` pins both at its top:

- `BBCODEX_WHEEL` holds the bbcodex version, the address of its wheel on PyPI and the wheel's SHA-256 hash. Change all three together, and say in `CHANGES`, below it, what converts differently from the version before. The page shows that text for a link from another version.
- `PYODIDE_VERSION` is the Pyodide version, and `PYODIDE_MJS_INTEGRITY` is the hash of its `pyodide.mjs`. Change both together.

PyPI lists the address and hash of each file of a release. This command prints them for bbcodex 0.3.0:

```bash
curl -s https://pypi.org/pypi/bbcodex/0.3.0/json | python3 -c 'import json, sys; [print(f["url"], f["digests"]["sha256"]) for f in json.load(sys.stdin)["urls"] if f["packagetype"] == "bdist_wheel"]'
```

This command prints the hash of `pyodide.mjs` for Pyodide 314.0.8:

```bash
curl -s https://cdn.jsdelivr.net/pyodide/v314.0.8/full/pyodide.mjs | openssl dgst -sha384 -binary | openssl base64 -A
```

`site/index.html` pins marked and DOMPurify, each with its own `integrity` hash, and names the same two addresses in its Content Security Policy. Dependabot updates the GitHub Actions every month.

## Deployment

The Pages workflow publishes the `site` folder to GitHub Pages on every push to `main`. `site/CNAME` holds the domain.

## License

The bbcodex playground is free software under the GNU General Public License, version 3 or later. `COPYING` holds the license.

The page sets its text in IBM Plex Sans and IBM Plex Mono, which it serves from `site/fonts` rather than from a font service. The fonts are under the SIL Open Font License 1.1, and `site/fonts/OFL.txt` holds it.
