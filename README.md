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
| Profile | `profile`, from the names in `bbcodex.Profile` |
| Preset | `preset`, from the names in `bbcodex.Preset`, or the profile's default |
| Unknown tags | `unknown_tags`, or the profile's default |
| Stored form | `stored`, for a profile that has a stored form |
| Decode HTML entities | `html_entities`, which starts at the profile's default |
| Escape Markdown | `escape` |

It leaves out the options that need files or Python code: `profile_dirs` reads profiles from directories, and `extra_tags` takes `TagDef` objects. It also leaves out `max_output_ratio`, because the default limit allows any post that a person writes.

## Share a conversion

The page keeps the BBCode and the options in the link, after the `#`, and updates the link as you type. Copy link copies it. A long input is compressed. Opening the link restores the input and the options, so a link in a bug report shows the same conversion.

## Safety

The rendered pane shows HTML built from the input, so the page treats it as untrusted.

- [marked](https://marked.js.org/) renders the Markdown, and [DOMPurify](https://github.com/cure53/DOMPurify) sanitizes the HTML before the page shows it.
- Links keep only `http`, `https` and `mailto` addresses, and open in a new tab without a referrer.
- Images load only when you select Load images, so opening a link doesn't contact the hosts that a post names.
- The BBCode and Markdown panes are text areas, which never read their content as HTML.
- A Content Security Policy lets the page load scripts only from itself and jsDelivr.

The page loads marked, DOMPurify and Pyodide's entry module at pinned versions with Subresource Integrity. Pyodide loads its other files from the same pinned directory on jsDelivr, and micropip checks the bbcodex wheel against the hash that PyPI publishes.

## Run it locally

The page needs an HTTP server, because a browser doesn't start a web worker from a `file:` URL:

```bash
python3 -m http.server --directory site 8000
```

Then open `http://localhost:8000/`.

## Update bbcodex or Pyodide

`site/worker.js` sets the version of each one at its top:

- `BBCODEX_VERSION` is the bbcodex version that micropip installs from PyPI.
- `PYODIDE_VERSION` is the Pyodide version, and `PYODIDE_MJS_INTEGRITY` is the hash of its `pyodide.mjs`. Change both together.

Get the hash of a Pyodide version with this command:

```bash
curl -s https://cdn.jsdelivr.net/pyodide/v314.0.8/full/pyodide.mjs | openssl dgst -sha384 -binary | openssl base64 -A
```

`site/index.html` pins marked and DOMPurify, each with its own `integrity` hash. Dependabot updates the GitHub Actions every month.

## Deployment

The Pages workflow publishes the `site` folder to GitHub Pages on every push to `main`. `site/CNAME` holds the domain.

## License

The bbcodex playground is free software under the GNU General Public License, version 3 or later. `COPYING` holds the license.
