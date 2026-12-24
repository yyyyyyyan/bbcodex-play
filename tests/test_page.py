"""Test the page in Chromium, with the real bbcodex in Pyodide."""

import base64
import functools
import http.server
import re
import threading
import zlib
from collections.abc import Callable
from collections.abc import Iterator
from pathlib import Path
from urllib.parse import parse_qs
from urllib.parse import urlencode

import pytest
from playwright.sync_api import BrowserContext
from playwright.sync_api import Page
from playwright.sync_api import expect
from playwright.sync_api import sync_playwright

SITE = Path(__file__).parent.parent / "site"
LOAD_MS = 90_000
PROFILE = 'layers = ["common"]\n\n[tags.strike]\nrole = "strikethrough"\n'
PRESET = 'layers = ["gfm"]\n\n[roles.spoiler]\ntemplate = "||{content}||"\n'
OLD_LINK = (
    "profile=xenforo&preset=reddit&unknown=strip&stored=0&entities=0&escape=1&text=%5"
    "Bheading%3D2%5DTitle%5B%2Fheading%5D+then+%5Bspoiler%5Dx%5B%2Fspoiler%5D+%5Bfoo%5Dy%5B%2Ffoo%5D"
)
OLD_CUSTOM_LINK = (
    "profile=custom&preset=custom&unknown=strip&stored=0&entities=1&escape=1&z=i85ITUzJycxLtTWM"
    "9c9LjdaH8WO5ootLijKzU2Pzc1Ki9aFshejigvzMnNSi2IpofRiTqyS1okRhlBg0BAA&profile_z=JclRCoAgEEXR"
    "_1mFzAKCFuBKRETyodKQMCpUq4_w854r8YF2Y43jHF-IgD3hPmQmhBHzWgUxSb0QdvZE7vetD60nPGkTGGt49SjaZi"
    "5MHw&preset_z=y0msTC0qVrBViFZKT8tViuXiii7Kz0kt1isuyM_MSS2K5SpJzS3ISSxJVbBVUKqpqU7OzytJzSupralR4gIA"
)
BROKEN = 'layers = ["common"]\n[tags.B]\ntemplate = "{content}"\n'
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


def _open_old_link(page: Page, url: str, **params: str) -> None:
    """Open a link as the page wrote it with bbcodex 0.2.0, without a version."""
    defaults = {"profile": "custom", "stored": "0", "entities": "0", "escape": "1"}
    page.goto(f"{url}#{urlencode(defaults | params)}")


def _options(page: Page, select: str) -> list[str]:
    return page.locator(f"{select} option").evaluate_all("all => all.map((o) => o.value)")


def _copied_link(page: Page) -> str:
    page.click("#copy-link")
    expect(page.locator("#link-status")).to_contain_text("characters long")
    return page.evaluate("navigator.clipboard.readText()")


def test_each_preset_converts(page: Page) -> None:
    expect(page.locator("#runs")).to_contain_text("bbcodex 0.3.0")
    assert _options(page, "#preset") == ["", "commonmark", "github", "reddit", "obsidian"]
    page.select_option("#profile", "xenforo")
    page.fill("#input", "[heading=2]T[/heading][b]x[/b] [spoiler]y[/spoiler]")
    details = "<details><summary>Spoiler</summary>y</details>"
    for preset, spoiler in {
        "": details,
        "commonmark": details,
        "github": details,
        "reddit": ">!y!<",
        "obsidian": details,
    }.items():
        page.select_option("#preset", preset)
        expect(page.locator("#markdown")).to_have_value(f"## T\n\n**x** {spoiler}")


def test_link_from_bbcodex_0_2_0_opens_and_says_what_changed(page: Page, url: str) -> None:
    page.goto(f"{url}#{OLD_LINK}")
    expect(page.locator("#markdown")).to_have_value("## Title\n\nthen >!x!< y")
    expect(page.locator("#profile")).to_have_value("xenforo")
    expect(page.locator("#preset")).to_have_value("reddit")
    expect(page.locator("#unknown-tags")).to_have_value("strip")
    hint = page.locator("#option-hint")
    expect(hint).to_contain_text("is from another bbcodex version. The page runs 0.3.0")
    expect(hint).to_contain_text("Headings")


def test_custom_link_from_bbcodex_0_2_0_names_the_merged_tag(page: Page, url: str) -> None:
    page.goto(f"{url}#{OLD_CUSTOM_LINK}")
    expect(page.locator("#profile")).to_have_value("custom")
    expect(page.locator("#preset")).to_have_value("custom")
    expect(page.locator("#html-entities")).to_be_checked()
    expect(page.locator("#markdown")).to_have_value(re.compile(r"^# One\n\n~~old~~ \|\|x\|\|"))
    hint = page.locator("#option-hint")
    expect(hint).to_contain_text("merged 'headline_1' of 'gazelle' into 'headline'")
    for width, height in [(1280, 800), (390, 844)]:
        page.set_viewport_size({"width": width, "height": height})
        expect(hint).to_be_in_viewport(ratio=1)


@pytest.mark.parametrize(
    ("key", "box", "advice"),
    [("A", "[box=a]", ""), ("'\"show\"'", '[box="show"]', "write [tags.box.variants.show]")],
)
def test_variant_that_matches_more_is_noted_in_the_link_and_the_pane(
    page: Page, url: str, key: str, box: str, advice: str
) -> None:
    kept, hidden = ("{content}", "") if key == "A" else ("", "{content}")
    toml = (
        f'layers = ["common"]\n[tags.box]\ntemplate = "{kept}"\n'
        f'[tags.box.variants.{key}]\ntemplate = "{hidden}"\n'
    )
    _open_old_link(page, url, profile_toml=toml, text=f"List: {box}Bring water.[/box] Done.")
    expect(page.locator("#markdown")).to_have_value("List:  Done.")
    for notes in (page.locator("#option-hint"), page.locator("#custom-profile-changes")):
        expect(notes).to_contain_text("whatever its case and quotes")
        expect(notes).to_contain_text("variants of 'box' can apply to more tags")
        expect(notes).to_contain_text("a different template can hide text")
        expect(notes).to_contain_text(advice)
    page.click("#custom-profile-toggle")
    expect(page.locator("#custom-profile-changes")).to_be_visible()


def test_preset_variants_are_noted_and_other_presets_are_not(page: Page, url: str) -> None:
    toml = PRESET + "[roles.spoiler.variants.A]\ntemplate = ''\n"
    text = "[spoiler=a]x[/spoiler]"
    _open_old_link(page, url, profile="common", preset="custom", preset_toml=toml, text=text)
    expect(page.locator("#option-hint")).to_contain_text("variants of 'spoiler'")
    page.click("#custom-preset-toggle")
    expect(page.locator("#custom-preset-changes")).to_contain_text("variants of 'spoiler'")
    page.fill("#custom-preset", PRESET)
    expect(page.locator("#custom-preset-changes")).to_be_hidden()


def test_repaired_profile_keeps_the_options_of_the_link(page: Page, url: str) -> None:
    toml = 'layers = ["phpbb"]\n[tags.font-size]\ntemplate = "{content}"\n'
    text = "[b:1abcd2ef]Saved[/b:1abcd2ef] &amp; valid"
    _open_old_link(page, url, stored="1", profile_toml=toml, text=text)
    expect(page.locator("#error")).to_contain_text("font-size")
    assert "stored=1" in _copied_link(page)

    _write(page, "profile", toml.replace("font-size", "font_size"))
    expect(page.locator("#markdown")).to_have_value("**Saved** & valid")
    expect(page.locator("#stored")).to_be_checked()
    expect(page.locator("#stored")).to_be_enabled()
    assert "stored=1" in _copied_link(page)


def test_repaired_profile_without_a_stored_form_turns_it_off(page: Page, url: str) -> None:
    toml = "layers = ['common']\n[tags.B]\ntemplate = 'x'"
    _open_old_link(page, url, stored="1", profile_toml=toml, text="[b]x[/b]")
    expect(page.locator("#stored")).to_be_checked()
    _write(page, "profile", "layers = ['common']")
    expect(page.locator("#markdown")).to_have_value("**x**")
    expect(page.locator("#stored")).not_to_be_checked()
    expect(page.locator("#html-entities")).to_be_enabled()


def test_broken_profile_keeps_the_entities_and_the_preset_of_the_link(
    page: Page, url: str
) -> None:
    toml = (
        "layers = ['common']\nmarkdown_preset = 'custom'\nhtml_entities = true\n"
        "[tags.B]\ntemplate = 'x'"
    )
    text = "[spoiler]&copy;[/spoiler]"
    _open_old_link(page, url, profile_toml=toml, preset_toml=PRESET, text=text)
    expect(page.locator("#error")).to_contain_text("can't be written as [B]")
    link = _copied_link(page)
    assert "entities=0" in link
    assert "preset_toml=" in link or "preset_z=" in link

    _write(page, "profile", toml.replace("[tags.B]", "[tags.b]"))
    expect(page.locator("#markdown")).to_have_value("||&amp;copy;||")
    expect(page.locator("#html-entities")).not_to_be_checked()


def _shared_toml(page: Page) -> dict[str, str]:
    """Copy a link, and return the custom TOML in it, decompressed."""
    fields = parse_qs(_copied_link(page).partition("#")[2])
    shared = {}
    for kind in ("profile", "preset"):
        if f"{kind}_toml" in fields:
            shared[kind] = fields[f"{kind}_toml"][0]
        elif f"{kind}_z" in fields:
            packed = fields[f"{kind}_z"][0]
            data = base64.urlsafe_b64decode(packed + "=" * (-len(packed) % 4))
            shared[kind] = zlib.decompress(data, wbits=-15).decode()
    return shared


def test_broken_profile_does_not_share_a_preset_draft(page: Page) -> None:
    _write(page, "preset", "# Draft for another post\n" + PRESET)
    page.select_option("#preset", "")
    page.click("#custom-preset-close")
    _write(page, "profile", BROKEN)
    expect(page.locator("#custom-profile-error")).to_be_visible()
    assert _shared_toml(page) == {"profile": BROKEN}

    page.select_option("#preset", "github")
    page.select_option("#preset", "")
    assert _shared_toml(page) == {"profile": BROKEN}


def test_broken_profile_shares_the_preset_that_the_visitor_selected(page: Page) -> None:
    _write(page, "preset", PRESET)
    _write(page, "profile", BROKEN)
    expect(page.locator("#custom-profile-error")).to_be_visible()
    assert _shared_toml(page) == {"profile": BROKEN, "preset": PRESET}


def _choose_another_preset(page: Page) -> None:
    page.select_option("#preset", "github")
    page.select_option("#preset", "")


def _choose_another_profile(page: Page) -> None:
    page.select_option("#profile", "phpbb")
    page.select_option("#profile", "custom")


def _edit_the_preset(page: Page) -> None:
    _write(page, "preset", PRESET + "[roles.spoiler.variants.A]\ntemplate = 'x'\n")
    expect(page.locator("#custom-preset-changes")).to_be_visible()


@pytest.mark.parametrize(
    "change", [_choose_another_preset, _choose_another_profile, _edit_the_preset]
)
def test_broken_link_shares_its_own_preset_until_the_visitor_changes_it(
    page: Page, url: str, change: Callable[[Page], None]
) -> None:
    broken = "markdown_preset = 'custom'\n" + BROKEN
    _open_old_link(page, url, profile_toml=broken, preset_toml=PRESET, text="x")
    expect(page.locator("#error")).to_be_visible()
    assert _shared_toml(page) == {"profile": broken, "preset": PRESET}

    change(page)
    assert _shared_toml(page) == {"profile": broken}


def test_profile_draft_that_is_not_selected_is_not_shared(page: Page) -> None:
    _write(page, "profile", BROKEN)
    _write(page, "preset", PRESET)
    expect(page.locator("#custom-profile-error")).to_have_text(re.compile("can't be written"))
    page.select_option("#profile", "common")
    assert _shared_toml(page) == {"preset": PRESET}


def test_link_from_this_version_shows_no_notice(page: Page, context: BrowserContext) -> None:
    page.fill("#input", "[b]x[/b]")
    link = _copied_link(page)
    assert "bbcodex=0.3.0" in link

    visitor = context.new_page()
    _open(visitor, link)
    expect(visitor.locator("#markdown")).to_have_value("**x**")
    expect(visitor.locator("#option-hint")).to_be_empty()
    visitor.close()


def test_profile_pane_names_the_tags_that_0_3_0_merged(page: Page) -> None:
    notes = page.locator("#custom-profile-changes")
    for toml, note in {
        'layers = ["gazelle"]\nexclude_tags = ["img_attr"]': "merged 'img_attr' of 'gazelle' into 'img'",
        'layers = ["xenforo"]\n[tags.heading_1]\ntemplate = "x"': "merged 'heading_1' of 'xenforo'",
        '[tags.foo_bar]\ntemplate = ""': "so 'foo_bar' now applies. A template without {content}",
        'layers = ["gazelle"]\nexclude_tags = ["headline_2"]': "reads [headline=1] to [headline=4]",
        'layers = ["xenforo"]\nexclude_tags = ["media"]': "'media' tag of 'xenforo' also reads",
        'layers = ["gazelle"]\n[tags.img]\ntemplate = "x"': "'img' tag of 'gazelle' also reads",
        "layers = ['gazelle']\n[tags.headline]\npattern = 'x'\nreplace = 'y'": "[headline=4]",
    }.items():
        _write(page, "profile", toml)
        expect(notes).to_contain_text(note)
    for toml in (
        PROFILE,
        'layers = ["common"]\nexclude_tags = ["img"]',
        "layers = [\"gazelle\"]\n[tags.headline_1]\npattern = 'x'\nreplace = 'y'",
        "layers = ['gazelle']\n[tags.headline_1]\ntemplate = 'x'\nopen = '%%'\nclose = '%%'",
        "layers = [",
    ):
        _write(page, "profile", 'layers = ["gazelle"]\nexclude_tags = ["headline"]')
        expect(notes).to_be_visible()
        _write(page, "profile", toml)
        expect(notes).to_be_hidden()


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
