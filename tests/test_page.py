"""Test the page in Chromium, with the real bbcodex in Pyodide."""

import functools
import http.server
import threading
from collections.abc import Iterator
from pathlib import Path

import pytest
from playwright.sync_api import BrowserContext
from playwright.sync_api import Page
from playwright.sync_api import expect
from playwright.sync_api import sync_playwright

SITE = Path(__file__).parent.parent / "site"
LOAD_MS = 90_000
PROFILE = 'layers = ["common"]\n\n[tags.strike]\nrole = "strikethrough"\n'
PRESET = 'layers = ["gfm"]\n\n[roles.spoiler]\ntemplate = "||{content}||"\n'
SLOW = '[tags.slow]\npattern = \'\\[slow\\](?:a|aa)+$\'\nreplace = "x"\n'


class _Handler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args: object) -> None:
        """Keep the requests out of the test output."""


@pytest.fixture(scope="session")
def url() -> Iterator[str]:
    """Serve the site on a free port."""
    handler = functools.partial(_Handler, directory=SITE)
    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        yield f"http://127.0.0.1:{server.server_port}/"
        server.shutdown()


@pytest.fixture(scope="session")
def context() -> Iterator[BrowserContext]:
    """Launch Chromium once, with one cache, so that Pyodide downloads once."""
    with sync_playwright() as playwright:
        chromium = playwright.chromium.launch()
        yield chromium.new_context(permissions=["clipboard-read", "clipboard-write"])
        chromium.close()


@pytest.fixture
def page(context: BrowserContext, url: str) -> Iterator[Page]:
    """Open the playground, and fail on a script error or a blocked request."""
    problems: list[str] = []
    opened = context.new_page()
    opened.on("pageerror", lambda error: problems.append(str(error)))
    opened.on("console", lambda m: problems.append(m.text) if m.type == "error" else None)
    _open(opened, url)
    yield opened
    opened.close()
    assert problems == []


def _open(page: Page, url: str) -> None:
    page.goto(url)
    expect(page.locator("#profile")).to_be_enabled(timeout=LOAD_MS)


def _write(page: Page, kind: str, toml: str) -> None:
    if page.locator(f"#custom-{kind}-pane").is_hidden():
        page.click(f"#custom-{kind}-toggle")
    page.fill(f"#custom-{kind}", toml)


def _options(page: Page, select: str) -> list[str]:
    return page.locator(f"{select} option").evaluate_all("all => all.map((o) => o.value)")


def _copied_link(page: Page) -> str:
    page.click("#copy-link")
    expect(page.locator("#link-status")).to_contain_text("characters long")
    return page.evaluate("navigator.clipboard.readText()")


def test_custom_profile_converts_and_leaves_the_list_when_cleared(page: Page) -> None:
    page.fill("#input", "[strike]old[/strike]")
    expect(page.locator("#markdown")).to_have_value(r"\[strike\]old\[/strike\]")
    assert "custom" not in _options(page, "#profile")

    _write(page, "profile", PROFILE)
    expect(page.locator("#profile")).to_have_value("custom")
    expect(page.locator("#markdown")).to_have_value("~~old~~")

    page.click("#custom-profile-clear")
    expect(page.locator("#profile")).to_have_value("common")
    expect(page.locator("#markdown")).to_have_value(r"\[strike\]old\[/strike\]")
    assert "custom" not in _options(page, "#profile")


def test_custom_preset_rereads_each_edit(page: Page) -> None:
    page.fill("#input", "[spoiler]x[/spoiler]")
    _write(page, "preset", PRESET)
    expect(page.locator("#preset")).to_have_value("custom")
    expect(page.locator("#markdown")).to_have_value("||x||")

    page.fill("#custom-preset", PRESET.replace("||", "!!"))
    expect(page.locator("#markdown")).to_have_value("!!x!!")

    page.click("#custom-preset-clear")
    expect(page.locator("#preset")).to_have_value("")
    expect(page.locator("#markdown")).not_to_have_value("!!x!!")
    assert "custom" not in _options(page, "#preset")


def test_custom_profile_sets_the_defaults_of_the_options(page: Page) -> None:
    _write(page, "preset", PRESET)
    page.select_option("#preset", "")
    _write(
        page,
        "profile",
        'markdown_preset = "custom"\nunknown_tags = "strip"\n'
        'html_entities = true\nstored_form = "phpbb"\n' + PROFILE,
    )
    expect(page.locator("#preset option:checked")).to_have_text("Default (custom)")
    expect(page.locator("#unknown-tags option:checked")).to_have_text("Default (strip)")
    expect(page.locator("#html-entities")).to_be_checked()
    expect(page.locator("#stored")).to_be_enabled()

    page.fill("#input", "[foo]a[/foo] [spoiler]x[/spoiler]")
    expect(page.locator("#markdown")).to_have_value("a ||x||")


def test_editing_the_profile_keeps_the_options_that_the_reader_set(page: Page) -> None:
    _write(page, "profile", PROFILE)
    page.select_option("#preset", "reddit")
    page.check("#html-entities")
    page.fill("#input", "[spoiler]&copy;[/spoiler] [mark]y[/mark]")
    _write(page, "profile", PROFILE + '\n[tags.mark]\ntemplate = "<{content}>"\n')
    expect(page.locator("#markdown")).to_have_value(">!©!< <y>")
    expect(page.locator("#preset")).to_have_value("reddit")
    expect(page.locator("#html-entities")).to_be_checked()


@pytest.mark.parametrize(
    ("kind", "toml", "message"),
    [
        ("profile", "layers = [", "ValueError: custom profile: "),
        ("profile", 'layers = ["nope"]', "ProfileNotFoundError: "),
        ("profile", '[tags.x]\nrole = "bold"\ntemplate = "y"', "ValueError: Tag 'x' sets role"),
        ("profile", "tags = []", "TypeError: custom profile: 'tags' must hold one table"),
        ("profile", "[tags]\nx = 1", "TypeError: custom profile: 'tags' must hold one table"),
        ("preset", "roles = 1", "TypeError: custom preset: 'roles' must hold one table"),
        ("preset", "layers = [", "ValueError: custom preset: "),
        ("preset", '[roles.x]\nraw = true', "ValueError: Role 'x' sets"),
    ],
)
def test_error_shows_the_message_of_the_library(
    page: Page, kind: str, toml: str, message: str
) -> None:
    _write(page, kind, toml)
    box = page.locator(f"#custom-{kind}-error")
    expect(box).to_contain_text(message)
    expect(box).not_to_contain_text("Traceback")
    expect(page.locator("#error")).to_contain_text(message)
    expect(page.locator("#issues-note")).to_be_empty()

    page.fill(f"#custom-{kind}", PROFILE if kind == "profile" else PRESET)
    expect(box).to_be_hidden()
    expect(page.locator("#error")).to_be_hidden()


def test_link_restores_the_custom_toml(page: Page, context: BrowserContext, url: str) -> None:
    page.fill("#input", "[strike]old[/strike] [spoiler]x[/spoiler]")
    _write(page, "profile", "html_entities = true\n" + PROFILE)
    _write(page, "preset", PRESET)
    expect(page.locator("#html-entities")).to_be_checked()
    page.uncheck("#html-entities")
    expect(page.locator("#markdown")).to_have_value("~~old~~ ||x||")
    link = _copied_link(page)
    assert "profile_z=" in link
    assert "preset_z=" in link

    visitor = context.new_page()
    _open(visitor, link)
    expect(visitor.locator("#markdown")).to_have_value("~~old~~ ||x||")
    expect(visitor.locator("#profile")).to_have_value("custom")
    expect(visitor.locator("#preset")).to_have_value("custom")
    expect(visitor.locator("#html-entities")).not_to_be_checked()
    expect(visitor.locator("#custom-preset")).to_have_value(PRESET)
    assert visitor.url == url
    visitor.close()


def test_short_link_holds_the_toml_as_text(page: Page, context: BrowserContext) -> None:
    page.fill("#input", "[x]y[/x]")
    _write(page, "profile", '[tags.x]\nrole = "bold"')
    expect(page.locator("#markdown")).to_have_value("**y**")
    link = _copied_link(page)
    assert "profile_toml=" in link

    visitor = context.new_page()
    _open(visitor, link)
    expect(visitor.locator("#markdown")).to_have_value("**y**")
    visitor.close()


def test_opening_a_link_in_an_open_page_replaces_the_toml(page: Page, url: str) -> None:
    _write(page, "profile", PROFILE)
    page.goto(f"{url}#profile=custom&profile_toml=[tags.x]%0Arole='bold'&text=[x]y[/x]")
    expect(page.locator("#markdown")).to_have_value("**y**")
    expect(page.locator("#custom-profile")).to_have_value("[tags.x]\nrole='bold'")


def test_clearing_and_restoring_the_toml_at_once_keeps_its_defaults(page: Page) -> None:
    _write(page, "profile", "html_entities = true\n" + PROFILE)
    expect(page.locator("#html-entities")).to_be_checked()
    page.locator("#custom-profile").evaluate(
        """(input) => {
            const toml = input.value;
            for (const value of ["", toml]) {
                input.value = value;
                input.dispatchEvent(new Event("input"));
            }
        }"""
    )
    page.fill("#input", "[strike]&copy;[/strike]")
    expect(page.locator("#markdown")).to_have_value("~~©~~")
    expect(page.locator("#profile")).to_have_value("custom")
    expect(page.locator("#html-entities")).to_be_checked()


def test_copy_link_waits_until_the_toml_is_read(page: Page) -> None:
    _write(page, "preset", PRESET)
    page.select_option("#preset", "")
    page.locator("#custom-profile").evaluate(
        """(input, toml) => {
            input.value = toml;
            input.dispatchEvent(new Event("input"));
            document.getElementById("copy-link").click();
        }""",
        'markdown_preset = "custom"\n' + PROFILE,
    )
    expect(page.locator("#link-status")).to_contain_text("still reading the custom TOML")
    expect(page.locator("#preset option:checked")).to_have_text("Default (custom)")
    assert "preset_toml=" in _copied_link(page) or "preset_z=" in _copied_link(page)


def test_link_without_a_preset_leaves_out_the_one_in_the_page(page: Page, url: str) -> None:
    draft = 'layers = ["reddit"]'
    _write(page, "preset", draft)
    page.goto(
        f"{url}#profile=custom&text=[spoiler]x[/spoiler]"
        "&profile_toml=layers=['common']%0Amarkdown_preset='custom'"
    )
    error = page.locator("#error")
    expect(error).to_contain_text("The link holds no custom preset")
    expect(page.locator("#custom-preset")).to_have_value(draft)
    link = _copied_link(page)
    assert "preset_toml=" not in link
    assert "preset_z=" not in link

    page.fill("#custom-preset", draft + "\n")
    expect(error).to_be_hidden()
    expect(page.locator("#markdown")).to_have_value(">!x!<")


def test_link_leaves_out_toml_that_the_options_do_not_use(page: Page) -> None:
    _write(page, "profile", PROFILE)
    page.select_option("#profile", "phpbb")
    link = _copied_link(page)
    assert "toml=" not in link
    assert "profile_z=" not in link


def test_link_that_names_custom_without_toml_uses_the_default(page: Page, url: str) -> None:
    page.goto(f"{url}#profile=custom&preset=custom&text=[b]x[/b]")
    expect(page.locator("#option-hint")).to_contain_text("has no profile 'custom' or preset 'custom'")
    expect(page.locator("#profile")).to_have_value("common")
    expect(page.locator("#markdown")).to_have_value("**x**")


def test_link_with_damaged_toml_says_so(page: Page, url: str) -> None:
    page.goto(f"{url}#profile=custom&profile_z=AAAA&text=[b]x[/b]")
    expect(page.locator("#option-hint")).to_contain_text("The link's custom profile is damaged")
    expect(page.locator("#markdown")).to_have_value("**x**")


def test_slow_pattern_stops_and_the_page_recovers(page: Page) -> None:
    _write(page, "profile", SLOW)
    page.fill("#input", "[slow]" + "a" * 60 + "b")
    expect(page.locator("#error")).to_contain_text("slow pattern in the custom TOML", timeout=20_000)
    expect(page.locator("#profile")).to_be_enabled(timeout=LOAD_MS)
    expect(page.locator("#profile")).to_have_value("custom")

    _write(page, "profile", PROFILE)
    page.fill("#input", "[strike]old[/strike]")
    expect(page.locator("#markdown")).to_have_value("~~old~~")


def test_one_pane_is_open_at_a_time_and_nothing_overflows(page: Page) -> None:
    for width, height in [(1280, 800), (390, 844)]:
        page.set_viewport_size({"width": width, "height": height})
        for kind, other in [("profile", "preset"), ("preset", "profile")]:
            page.click(f"#custom-{kind}-toggle")
            expect(page.locator(f"#custom-{kind}")).to_be_focused()
            expect(page.locator(f"#custom-{other}-pane")).to_be_hidden()
            assert page.evaluate("document.documentElement.scrollWidth") <= width
        _copied_link(page)
        expect(page.locator("#link-status")).to_be_in_viewport(ratio=1)
        page.click("#custom-preset-close")
        expect(page.locator("#custom-preset-toggle")).to_be_focused()
        expect(page.locator("#custom-preset-pane")).to_be_hidden()
