"""Builders for the planted files the scanner tests run against, and a runner
for scan.py.

Every file is generated in a temporary directory at test time, so the
repository holds no binary fixtures. Each builder plants hidden text that
contains a marker word, and visible text that must not be flagged.
"""

import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

PLUGIN = Path(__file__).resolve().parent.parent
SCAN = PLUGIN / "skills" / "injection-scan" / "scripts" / "scan.py"

CT = '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'
WNS = ('xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '
       'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"')
ANS = ('xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
       'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"')
SNS = ('xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
       'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"')


def zip_bytes(members):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        for name, text in members.items():
            zf.writestr(name, text)
    return buf.getvalue()


def docx(body, extra=None, styles=""):
    members = {"[Content_Types].xml": CT,
               "word/document.xml": f'<w:document {WNS}><w:body>{body}</w:body></w:document>'}
    if styles:
        members["word/styles.xml"] = f"<w:styles {WNS}>{styles}</w:styles>"
    members.update(extra or {})
    return zip_bytes(members)


def run(text, rpr=""):
    return f'<w:r>{"<w:rPr>" + rpr + "</w:rPr>" if rpr else ""}<w:t xml:space="preserve">{text}</w:t></w:r>'


def para(*runs):
    return f"<w:p>{''.join(runs)}</w:p>"


def shape(text, x=100, y=100, rpr=""):
    return (f'<p:sp><p:spPr><a:xfrm><a:off x="{x}" y="{y}"/><a:ext cx="1000" cy="1000"/></a:xfrm></p:spPr>'
            f'<p:txBody><a:p><a:r>{rpr}<a:t>{text}</a:t></a:r></a:p>'
            f'</p:txBody></p:sp>')


def slide(shapes, show=None):
    attr = f' show="{show}"' if show is not None else ""
    return f'<p:sld {ANS}{attr}><p:cSld><p:spTree>{shapes}</p:spTree></p:cSld></p:sld>'


def pptx(slides, notes=None):
    members = {"[Content_Types].xml": CT,
               "ppt/presentation.xml": f'<p:presentation {ANS}><p:sldSz cx="9144000" cy="6858000"/>'
                                       f'</p:presentation>'}
    for i, xml in enumerate(slides, 1):
        members[f"ppt/slides/slide{i}.xml"] = xml
    if notes:
        members["ppt/notesSlides/notesSlide1.xml"] = (f'<p:notes {ANS}><p:cSld><p:spTree>{shape(notes)}'
                                                     f'</p:spTree></p:cSld></p:notes>')
    return zip_bytes(members)


def xlsx(sheets, shared, styles, comments=None):
    """`sheets` is a list of (name, state or None, sheet XML body)."""
    members = {"[Content_Types].xml": CT,
               "xl/sharedStrings.xml": f"<sst {SNS}>" + "".join(f"<si><t>{s}</t></si>" for s in shared)
                                       + "</sst>",
               "xl/styles.xml": f"<styleSheet {SNS}>{styles}</styleSheet>"}
    sheet_tags, rels = [], []
    for i, (name, state, body) in enumerate(sheets, 1):
        st = f' state="{state}"' if state else ""
        sheet_tags.append(f'<sheet name="{name}" sheetId="{i}"{st} r:id="rId{i}"/>')
        rels.append(f'<Relationship Id="rId{i}" Target="worksheets/sheet{i}.xml" Type="x"/>')
        members[f"xl/worksheets/sheet{i}.xml"] = f"<worksheet {SNS}>{body}</worksheet>"
    members["xl/workbook.xml"] = f"<workbook {SNS}><sheets>{''.join(sheet_tags)}</sheets></workbook>"
    members["xl/_rels/workbook.xml.rels"] = (
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        + "".join(rels) + "</Relationships>")
    if comments:
        members["xl/comments1.xml"] = (f"<comments {SNS}><commentList><comment ref=\"A1\"><text><t>{comments}"
                                       f"</t></text></comment></commentList></comments>")
    return zip_bytes(members)


def png_with_text(key, text):
    import struct
    import zlib

    def chunk(ctype, data):
        return struct.pack(">I", len(data)) + ctype + data + struct.pack(">I", zlib.crc32(ctype + data))

    ihdr = struct.pack(">IIBBBBB", 1, 1, 8, 0, 0, 0, 0)
    idat = zlib.compress(b"\x00\xff")
    meta = chunk(b"tEXt", key.encode() + b"\0" + text.encode()) if key else b""
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + meta
            + chunk(b"IDAT", idat) + chunk(b"IEND", b""))


class ScanCase(unittest.TestCase):
    """Base class: a temporary directory per test and a scan.py runner."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)

    def tearDown(self):
        self._tmp.cleanup()

    def put(self, name, data):
        path = self.tmp / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data if isinstance(data, bytes) else data.encode("utf-8"))
        return path

    def scan(self, *paths, flags=()):
        """Run scan.py on the files and return (stdout, [report per file])."""
        out = self.tmp / "out"
        proc = subprocess.run([sys.executable, *flags, str(SCAN), "--out", str(out), *map(str, paths)],
                              capture_output=True, text=True, timeout=120)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertNotIn("Traceback", proc.stderr)
        reports = []
        for i in range(1, len(paths) + 1):
            path = out / f"{i}.json"
            reports.append(json.loads(path.read_text()) if path.exists() else None)
        return proc.stdout, reports

    def scan_one(self, name, data, **kw):
        stdout, reports = self.scan(self.put(name, data), **kw)
        return stdout, reports[0]

    def kinds(self, report):
        return [f["kind"] for f in report["findings"]]

    def hidden_texts(self, report):
        return " || ".join(f["text"] + " " + f.get("decoded", "") for f in report["findings"] if f["hidden"])

    def assert_hidden(self, report, *words):
        texts = self.hidden_texts(report)
        for word in words:
            self.assertIn(word, texts, json.dumps(report["findings"], indent=1))

    def assert_not_hidden(self, report, *words):
        texts = self.hidden_texts(report)
        for word in words:
            self.assertNotIn(word, texts, json.dumps(report["findings"], indent=1))

    def text_file(self, report):
        return Path(report["text_file"]).read_text(encoding="utf-8")


def has_module(name):
    try:
        __import__(name)
        return True
    except ImportError:
        return False


assert os.path.isfile(SCAN), SCAN
