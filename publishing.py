"""Markdown rendering and document exports."""
import io
import os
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


def render_markup(body):
    return MarkdownIt("commonmark", {"html": False, "breaks": True}).enable(
        ["table", "strikethrough"]
    ).disable("image").render(body)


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

