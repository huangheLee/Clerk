"""Markdown rendering and document exports."""
import io
import os
import re
import subprocess
from html import escape
from html.parser import HTMLParser
from pathlib import Path
from tempfile import TemporaryDirectory

from markdown_it import MarkdownIt

from asr import ServiceError

EXPORTS = {
    "txt": "text/plain; charset=utf-8",
    "md": "text/markdown; charset=utf-8",
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "pdf": "application/pdf",
}

ENGLISH_PARAGRAPH_LENGTH = 72
INLINE_WORDS = re.compile(
    r"`+[^`\n]+`+|!?\[[^\]\n]+\](?:\([^\n]+?\)|\[[^\]\n]*\])"
    r"|(?:\*\*|__|~~|\*|_)(?=\S)[^\n]+?(?:\*\*|__|~~|\*|_)(?!\w)|\S+"
)


class PlainText(HTMLParser):
    def __init__(self):
        super().__init__()
        self.parts = []

    def handle_starttag(self, tag, attrs):
        if tag in {"br", "hr"}:
            self.parts.append("\n")
        elif tag == "li":
            self.parts.append("• ")

    def handle_endtag(self, tag):
        if tag in {"p", "li", "pre", "blockquote", "h1", "h2", "h3", "h4", "h5", "h6"}:
            self.parts.append("\n")

    def handle_data(self, data):
        self.parts.append(data)


def markdown_parser():
    return MarkdownIt("commonmark", {"html": False, "breaks": True}).enable(
        ["table", "strikethrough"]
    ).disable("image")


def render_markup(body):
    return markdown_parser().render(body)


def short_prose(line):
    parts = []
    start = end = None
    for word in INLINE_WORDS.finditer(line):
        if start is not None and word.start() > end and word.end() - start > ENGLISH_PARAGRAPH_LENGTH:
            parts.append(line[start:end])
            start = None
        if start is None:
            start = word.start()
        end = word.end()
        if end - start >= 42 and line[end - 1] in ".!?":
            parts.append(line[start:end])
            start = None
    if start is not None:
        parts.append(line[start:end])
    return parts


def shorten_english(body, bilingual=False):
    """Reflow prose while retaining the Markdown structure and bilingual pairs."""
    lines = body.splitlines()
    paragraphs = [
        token.map for token in markdown_parser().parse(body)
        if token.type == "paragraph_open" and token.level == int(bilingual)
    ]
    changed = False
    for start, end in reversed(paragraphs):
        original = lines[start:end]
        if bilingual:
            if not all(line.lstrip().startswith(">") for line in original):
                continue
            original = [line.lstrip()[1:].lstrip() for line in original]
            text = " ".join(original)
            if len(re.findall(r"[a-zA-Z]+", text)) < len(re.findall(r"[\u3400-\u9fff]", text)):
                continue
        if not any(len(line) > ENGLISH_PARAGRAPH_LENGTH for line in original) and len(original) <= 3:
            continue
        parts = [part for line in original for part in short_prose(line)]
        if len(parts) <= 1:
            continue
        for index, part in enumerate(parts[1:], 1):
            parts[index] = re.sub(r"^(>|[#*+-](?=\s)|\d{1,9}([.)])(?=\s))",
                                  lambda match: match[0][:-1] + "\\" + match[0][-1], part)
        separator = "\n>\n" if bilingual else "\n\n"
        replacement = separator.join(f"> {part}" if bilingual else part for part in parts)
        lines[start:end] = replacement.split("\n")
        changed = True
    if not changed:
        return body
    return "\n".join(lines) + ("\n" if body.endswith("\n") else "")


def export(title, body, fmt):
    if fmt == "md":
        return io.BytesIO(body.encode("utf-8"))
    html = render_markup(body)
    if fmt == "txt":
        parser = PlainText()
        parser.feed(html)
        return io.BytesIO(("".join(parser.parts).strip() + "\n").encode("utf-8"))
    with TemporaryDirectory(prefix="asr-export-") as temporary:
        root = Path(temporary)
        source = root / "document.html"
        source.write_text(
            '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
            '<style>body { font-family: "Noto Sans CJK SC", sans-serif; font-size: 11pt; }'
            'h1, h2, h3, p, li { font-family: "Noto Sans CJK SC", sans-serif; }'
            '</style></head><body>'
            f'<h1>{escape(title)}</h1>{html}</body></html>', encoding="utf-8",
        )
        filter_name = "docx:Office Open XML Text" if fmt == "docx" else "pdf:writer_pdf_Export"
        office = os.getenv("OFFICE_BIN", "soffice")
        output = root / f"document.{fmt}"
        try:
            subprocess.run(
                [office, f"-env:UserInstallation={(root / 'profile').as_uri()}", "--headless",
                 "--convert-to", filter_name, "--outdir", str(root), str(source)],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                timeout=90, check=True,
            )
            return io.BytesIO(output.read_bytes())
        except (OSError, subprocess.SubprocessError):
            raise ServiceError("文档转换失败，请检查 LibreOffice 和字体配置。") from None

