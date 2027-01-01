"""What a project says it is for, in its own words and without a model.

The overview page exists for the one question the graph cannot answer: what
is this repository *for*? Narration answers it by reading the README against
the graph, but narration is off unless an operator switches it on. Without
it the page used to answer the question with an apology, although the answer
was sitting in the stored README the whole time.

This lifts the opening prose out of that README. It does not summarise or
rewrite: every sentence it returns is the project's own, so the page can say
where it came from.
"""

import re

_MAX_CHARS = 600
_MAX_PARAGRAPHS = 2

#: Shorter than this is a tagline fragment, a nav row or a stray badge label.
_MIN_CHARS = 30

_FENCE = re.compile(r"^(```|~~~).*?^\1[^\n]*$", re.MULTILINE | re.DOTALL)
_COMMENT = re.compile(r"<!--.*?-->", re.DOTALL)
_MD_IMAGE = re.compile(r"!\[[^\]]*\](?:\([^)]*\)|\[[^\]]*\])")
_MD_LINK = re.compile(r"\[([^\]]*)\](?:\([^)]*\)|\[[^\]]*\])")
#: `[Werkzeug]`, resolved by a definition elsewhere in the file. A task box,
#: `[x]` or `[ ]`, is not one.
_MD_SHORTCUT = re.compile(r"\[([^\[\]]{2,})\](?!:)")
_BARE_URL = re.compile(r"https?://\S+")
_RST_LINK = re.compile(r"`([^`<]+?)\s*<[^>]+>`__?")
_TAG = re.compile(r"</?[a-zA-Z][^>]*>")
_HEADING = re.compile(r"^\s{0,3}#{1,6}\s")
_UNDERLINE = re.compile(r"^\s*([=\-~^\"'*+#])\1{2,}\s*$")
#: Lists, tables, indented code, directives, link definitions, shell prompts.
_NOT_PROSE = re.compile(r"^(\s{4,}|\t|\s*([-*+]\s|\d+[.)]\s|\||\.\.\s|\[[^\]]+\]:|\$\s|>>>))")
_SENTENCE_END = re.compile(r"[.!?](?=\s|$)")


def _inline(text: str) -> str:
    """Markup out, words kept."""
    text = _MD_IMAGE.sub("", text)
    text = _MD_LINK.sub(r"\1", text)
    text = _MD_SHORTCUT.sub(r"\1", text)
    text = _RST_LINK.sub(r"\1", text)
    text = _TAG.sub("", text)
    text = re.sub(r"(\*\*|__)(.+?)\1", r"\2", text)
    text = re.sub(r"(?<![\w*])([*_])([^*_]+?)\1(?![\w*])", r"\2", text)
    text = text.replace("`", "")
    return re.sub(r"\s+", " ", text).strip()


def _prose(block: str) -> str:
    """The prose in one blank-line-separated block, or nothing."""
    lines = block.split("\n")
    kept: list[str] = []
    for position, line in enumerate(lines):
        following = lines[position + 1] if position + 1 < len(lines) else ""
        if _HEADING.match(line) or _UNDERLINE.match(line) or _UNDERLINE.match(following):
            continue
        if _NOT_PROSE.match(line):
            # A list or a table that follows its introduction ends the
            # paragraph; what came before it is still prose.
            break
        kept.append(re.sub(r"^\s*>\s?", "", line))
    return _inline(" ".join(kept))


def _clip(text: str, limit: int) -> str:
    """Cut at a sentence when there is one, at a word when there is not."""
    if len(text) <= limit:
        return text
    window = text[:limit]
    ends = [match.end() for match in _SENTENCE_END.finditer(window)]
    if ends and ends[-1] >= _MIN_CHARS:
        return window[: ends[-1]]
    return window.rsplit(" ", 1)[0].rstrip(",;:") + "…"


def readme_intro(readme: str | None) -> list[str]:
    """The README's opening paragraphs as plain text, or `[]`.

    Plain text on purpose: the README belongs to whoever wrote the analysed
    repository, and nothing from it should reach the page as markup.
    """
    if not readme:
        return []
    text = readme.replace("\r\n", "\n")
    text = _COMMENT.sub("", _FENCE.sub("", text))

    intro: list[str] = []
    budget = _MAX_CHARS
    for block in re.split(r"\n\s*\n", text):
        prose = _prose(block)
        # Measured without URLs: "Live demo: https://…" is a signpost, not a
        # description, however long the address makes it.
        if len(_BARE_URL.sub("", prose).strip()) < _MIN_CHARS or " " not in prose:
            continue
        clipped = _clip(prose, budget)
        intro.append(clipped)
        budget -= len(clipped)
        if len(intro) == _MAX_PARAGRAPHS or budget < _MIN_CHARS * 2:
            break
    return intro
