"""Markdown rendering and document exports."""
import io
import os
import re
import shutil
import subprocess
import zipfile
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
    "jpg": "image/jpeg",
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


def markdown_parser(html=False):
    return MarkdownIt("commonmark", {"html": html, "breaks": True}).enable(
        ["table", "strikethrough"]
    )


class _TableGrid(HTMLParser):
    """提取 HTML 表格的行列文本与列宽；单元格内的块级标签按空格折叠。"""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.rows = []
        self.widths = []
        self.row_head = False
        self.col_head = False
        self._row = None
        self._widths = None
        self._cell = None
        self._width = None

    def handle_starttag(self, tag, attrs):
        if tag == "table":
            attrs = dict(attrs)
            self.row_head = attrs.get("ne-table-row-head") == "true"
            self.col_head = attrs.get("ne-table-col-head") == "true"
        elif tag == "tr":
            self._row = []
            self._widths = []
        elif tag in {"td", "th"} and self._row is not None:
            self._cell = []
            self._width = dict(attrs).get("width")
        elif tag in {"p", "br", "div", "li"} and self._cell is not None:
            self._cell.append(" ")

    def handle_endtag(self, tag):
        if tag in {"td", "th"} and self._cell is not None:
            self._row.append(" ".join("".join(self._cell).split()))
            self._widths.append(self._width)
            self._cell = None
        elif tag == "tr" and self._row is not None:
            if self._row:
                self.rows.append(self._row)
                self.widths.append(self._widths)
            self._row = None

    def handle_data(self, data):
        if self._cell is not None:
            self._cell.append(data)


# 语雀表格默认样式：浅灰均匀网格、顶端对齐；首行/首列仅在 ne-table-*-head 标记时才加粗填色。
# LibreOffice 把 border="1" 的内横线渲染成极淡的发丝线（bordercolor 也管不到），横竖不一致。
# 改用 cellspacing 间隙露出表格底色画网格：横竖均匀。底色取 #999999 补偿亚像素混合，
# 渲染后约 #e0e0e0，贴近语雀边框 #d9d9d9 的观感。
TABLE_GRID_COLOR = "#999999"
TABLE_CELL_BG = "#ffffff"
TABLE_HEAD_BG = "#f4f5f5"


def _grid_to_html(grid):
    width = max(len(row) for row in grid.rows)
    rows = [row + [""] * (width - len(row)) for row in grid.rows]
    # 保留原文档列宽比例（如 250/250/250 → 等宽三列）。
    percents = None
    for widths in grid.widths:
        nums = [int(value) for value in widths if value and value.isdigit()]
        if len(nums) == width and sum(nums) > 0:
            total = sum(nums)
            percents = [max(1, round(value * 100 / total)) for value in nums]
            break
    parts = [f'<table bgcolor="{TABLE_GRID_COLOR}" border="0" cellspacing="1" cellpadding="6" width="100%">']
    for r, row in enumerate(rows):
        cells = []
        for c, text in enumerate(row):
            head = (r == 0 and grid.row_head) or (c == 0 and grid.col_head)
            attrs = f' bgcolor="{TABLE_HEAD_BG if head else TABLE_CELL_BG}"'
            if percents:
                attrs += f' width="{percents[c]}%"'
            content = escape(text)
            if head:
                content = f"<b>{content}</b>"
            cells.append(f"<td{attrs}>{content}</td>")
        parts.append("<tr>" + "".join(cells) + "</tr>")
    parts.append("</table>")
    return "\n".join(parts)


_TABLE_BLOCK = re.compile(r"\s*<table\b.*?</table>\s*", re.S | re.I)
_TABLE_PLACEHOLDER = "ZIJING-TABLE-PLACEHOLDER-"


def extract_html_tables(body):
    """Lake 编辑器把表格存成原始 HTML，而 MarkdownIt 关闭了 html 会原样输出。
    借助解析器定位独立的 HTML 表格块（代码块不受影响），换成占位符，
    并生成带语雀样式属性的干净 HTML 表格，渲染后回填。
    定位需开启 html（关闭时解析器不识别 HTML 块）；渲染仍走关闭 html 的解析器。"""
    tables = []
    edits = []
    for token in markdown_parser(html=True).parse(body):
        if token.type != "html_block" or not _TABLE_BLOCK.fullmatch(token.content):
            continue
        grid = _TableGrid()
        grid.feed(token.content)
        grid.close()
        if grid.rows:
            edits.append((token.map, f"\n\n{_TABLE_PLACEHOLDER}{len(tables)}\n\n"))
            tables.append(_grid_to_html(grid))
    if not edits:
        return body, tables
    lines = body.split("\n")
    for (start, end), text in reversed(edits):
        lines[start:end] = text.split("\n")
    return "\n".join(lines), tables


def render_markup(body):
    normalized, tables = extract_html_tables(body)
    html = markdown_parser().render(normalized)
    for index, table in enumerate(tables):
        html = html.replace(f"<p>{_TABLE_PLACEHOLDER}{index}</p>", table, 1)
    return html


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


def shorten_english(body):
    """Reflow prose while retaining the Markdown structure."""
    lines = body.splitlines()
    paragraphs = [
        token.map for token in markdown_parser().parse(body)
        if token.type == "paragraph_open" and token.level == 0
    ]
    changed = False
    for start, end in reversed(paragraphs):
        original = lines[start:end]
        if not any(len(line) > ENGLISH_PARAGRAPH_LENGTH for line in original) and len(original) <= 3:
            continue
        parts = [part for line in original for part in short_prose(line)]
        if len(parts) <= 1:
            continue
        for index, part in enumerate(parts[1:], 1):
            parts[index] = re.sub(r"^(>|[#*+-](?=\s)|\d{1,9}([.)])(?=\s))",
                                  lambda match: match[0][:-1] + "\\" + match[0][-1], part)
        lines[start:end] = "\n\n".join(parts).split("\n")
        changed = True
    if not changed:
        return body
    return "\n".join(lines) + ("\n" if body.endswith("\n") else "")


def convert_office(source, filter_name, output):
    root = source.parent
    office = os.getenv("OFFICE_BIN") or shutil.which("soffice") or "libreoffice"
    try:
        subprocess.run(
            [office, f"-env:UserInstallation={(root / 'profile').as_uri()}", "--headless",
             "--convert-to", filter_name, "--outdir", str(root), str(source)],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            timeout=90, check=True,
        )
        return output.read_bytes()
    except (OSError, subprocess.SubprocessError):
        raise ServiceError("文档转换失败，请检查文件是否损坏、加密或 LibreOffice 是否可用。") from None


def import_body(filename, data):
    suffix = Path(filename).suffix.lower()
    if suffix in {".doc", ".docx"}:
        if suffix == ".docx":
            try:
                with zipfile.ZipFile(io.BytesIO(data)) as archive:
                    archive.getinfo("word/document.xml")
                    if sum(entry.file_size for entry in archive.infolist()) > 128 * 1024 ** 2:
                        raise ServiceError("Word 文档解压后过大，请拆分后上传。")
            except (zipfile.BadZipFile, KeyError):
                raise ServiceError("无法识别此 DOCX 文件。") from None
        elif not data.startswith((bytes.fromhex("d0cf11e0a1b11ae1"), b"{\\rtf")):
            raise ServiceError("无法识别此 DOC 文件，请另存为 DOCX 后上传。")
        with TemporaryDirectory(prefix="asr-import-") as temporary:
            source = Path(temporary) / ("document" + suffix)
            source.write_bytes(data)
            data = convert_office(source, "txt:Text (encoded):UTF8", source.with_suffix(".txt"))
    elif suffix not in {".txt", ".md", ".markdown"}:
        raise ServiceError("请选择 Word、Markdown 或 TXT 文件。")
    encoding = "utf-16" if data.startswith((b"\xff\xfe", b"\xfe\xff")) else "utf-8-sig"
    try:
        return data.decode(encoding)
    except UnicodeDecodeError:
        try:
            return data.decode("gb18030")
        except UnicodeDecodeError:
            raise ServiceError("无法识别文件编码，请另存为 UTF-8 后上传。") from None


# 导出长图上下各保留的呼吸空间（2x 光栅化像素）。
EXPORT_IMAGE_PADDING = 32


def trim_vertical_whitespace(image):
    """裁掉图片首尾的纯白行（页边距与末页留白），左右宽度不变。"""
    from PIL import Image, ImageChops

    background = Image.new(image.mode, image.size, "white")
    bbox = ImageChops.difference(image, background).getbbox()
    if not bbox:
        return image
    top = max(0, bbox[1] - EXPORT_IMAGE_PADDING)
    bottom = min(image.height, bbox[3] + EXPORT_IMAGE_PADDING)
    return image.crop((0, top, image.width, bottom))


def pdf_to_jpg(pdf_bytes):
    """Rasterize a PDF, stitch its pages vertically, and trim top/bottom whitespace."""
    import pymupdf
    from PIL import Image

    with pymupdf.open(stream=pdf_bytes, filetype="pdf") as pdf:
        pages = [
            Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
            for page in pdf
            if (pix := page.get_pixmap(matrix=pymupdf.Matrix(2, 2), alpha=False))
        ]
    if not pages:
        raise ServiceError("文档没有可导出的页面。")
    width = max(page.width for page in pages)
    height = sum(page.height for page in pages)
    canvas = Image.new("RGB", (width, height), "white")
    offset = 0
    for page in pages:
        canvas.paste(page, ((width - page.width) // 2, offset))
        offset += page.height
    canvas = trim_vertical_whitespace(canvas)
    output = io.BytesIO()
    canvas.save(output, format="JPEG", quality=90)
    return output.getvalue()


def export(title, body, fmt):
    if fmt == "md":
        return io.BytesIO(body.encode("utf-8"))
    html = render_markup(body)
    if fmt == "txt":
        parser = PlainText()
        parser.feed(html)
        return io.BytesIO(("".join(parser.parts).strip() + "\n").encode("utf-8"))
    # LibreOffice 忽略 CSS 表格边框/宽度，且 border="1" 内横线极淡：用 cellspacing 间隙 +
    # 表格底色画均匀网格（同 _grid_to_html），单元格填白底，宽度通栏。
    html = html.replace(
        "<table>",
        f'<table bgcolor="{TABLE_GRID_COLOR}" border="0" cellspacing="1" cellpadding="6" width="100%">')
    html = html.replace("<th>", f'<th bgcolor="{TABLE_HEAD_BG}">').replace("<td>", f'<td bgcolor="{TABLE_CELL_BG}">')
    with TemporaryDirectory(prefix="asr-export-") as temporary:
        root = Path(temporary)
        source = root / "document.html"
        source.write_text(
            '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
            '<style>body { font-family: "Noto Sans CJK SC", sans-serif; font-size: 11pt; }'
            'h1, h2, h3, p, li { font-family: "Noto Sans CJK SC", sans-serif; }'
            # 单元格边距与行高对齐语雀（.ne-td-content margin 4px 8px、line-height 1.74）；
            # LibreOffice 认 CSS padding/line-height，文字默认顶端对齐。
            'td, th { padding: 4px 8px; line-height: 1.74; }'
            '</style></head><body>'
            f'<h1>{escape(title)}</h1>{html}</body></html>', encoding="utf-8",
        )
        if fmt == "jpg":
            pdf = convert_office(source, "pdf:writer_pdf_Export", root / "document.pdf")
            return io.BytesIO(pdf_to_jpg(pdf))
        filter_name = "docx:Office Open XML Text" if fmt == "docx" else "pdf:writer_pdf_Export"
        output = root / f"document.{fmt}"
        return io.BytesIO(convert_office(source, filter_name, output))

