"""The overview's model-free answer to "what is this for?"."""

import pytest

from app.semantic.readme import readme_intro


def test_it_skips_the_title_badges_and_code_to_reach_the_description() -> None:
    readme = (
        "# Requests\n\n"
        "[![Version](https://img.shields.io/x.svg)](https://pypi.org/x)\n\n"
        "**Requests** is a simple, yet elegant, HTTP library.\n\n"
        "```python\n>>> import requests\n\n>>> requests.get('x')\n```\n\n"
        "Requests allows you to send [HTTP/1.1](https://x.y) requests `easily`.\n"
    )
    assert readme_intro(readme) == [
        "Requests is a simple, yet elegant, HTTP library.",
        "Requests allows you to send HTTP/1.1 requests easily.",
    ]


def test_it_reads_restructured_text() -> None:
    readme = (
        "Flask\n=====\n\n"
        ".. image:: https://x/logo.png\n   :alt: logo\n\n"
        "Flask is a lightweight `WSGI <https://wsgi.dev>`_ web application framework.\n"
    )
    assert readme_intro(readme) == [
        "Flask is a lightweight WSGI web application framework."
    ]


def test_a_heading_directly_above_its_paragraph_is_not_part_of_it() -> None:
    assert readme_intro("## About\nThis tool ranks what a change is likely to break.") == [
        "This tool ranks what a change is likely to break."
    ]


def test_html_never_survives() -> None:
    intro = readme_intro(
        '<p align="center"><img src=x onerror=alert(1)></p>\n\n'
        "A <b>small</b> library for <script>parsing</script> configuration files."
    )
    assert intro == ["A small library for parsing configuration files."]


def test_a_long_opening_is_cut_at_a_sentence() -> None:
    intro = readme_intro("This sentence is about thirty characters. " * 40)
    assert len(intro) == 1
    assert len(intro[0]) <= 600
    assert intro[0].endswith(".")


def test_identifiers_keep_their_underscores() -> None:
    assert readme_intro("Call parse_config_file before load_settings to read values.") == [
        "Call parse_config_file before load_settings to read values."
    ]


def test_shortcut_links_lose_their_brackets() -> None:
    assert readme_intro("It began as a wrapper around [Werkzeug] and [Jinja] templates.") == [
        "It began as a wrapper around Werkzeug and Jinja templates."
    ]


def test_a_line_that_only_points_at_a_url_is_not_a_description() -> None:
    readme = (
        "Live deployment: https://example.com/a/very/long/address/indeed\n\n"
        "A private workspace for planning personal projects."
    )
    assert readme_intro(readme) == ["A private workspace for planning personal projects."]


@pytest.mark.parametrize("readme", [None, "", "# Title only", "- a list\n- of things only"])
def test_nothing_to_say_is_an_empty_answer(readme: str | None) -> None:
    assert readme_intro(readme) == []
