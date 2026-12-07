#! /usr/bin/env python3

"""Pull every piece of text out of untrusted files, mark the text a human reader
would not see, and flag instruction-like phrasing, so that a reviewer can judge
each file for hidden instructions aimed at an AI.

Usage:
  scan.py --out DIR FILE [FILE ...]

For the Nth file it writes DIR/N.json (findings), DIR/N.txt (all extracted text,
hidden spans wrapped in [[HIDDEN-<id>: reason]] ... [[/HIDDEN-<id>]] markers, where
<id> is a random marker_id drawn for each run and recorded in N.json, and invisible
characters spelled out as [U+XXXX]) and, for images it can render, DIR/N-*.png
copies to look at. It prints one summary line per file and never prints the
extracted text itself. A file it could not read is reported UNSCANNED, never
clean.

Standard library only. It uses pypdf for PDFs and Pillow for the
contrast-stretched image copies when they are installed, and lists what it
skipped when they are not. It never runs, opens or fetches anything a file
names.
"""

import argparse
import base64
import binascii
import email
import email.policy
import html.parser
import io
import json
import logging
import os
import re
import struct
import sys
import tarfile
import zipfile
import zlib
from xml.etree import ElementTree

MAX_FILE = 100 * 1024 * 1024  # Bigger files are reported unscanned.
MAX_UNPACKED = 200 * 1024 * 1024  # Total bytes read out of archives, per file.
MAX_MEMBERS = 500  # Archive members looked at, per file.
MAX_DEPTH = 3  # Attachments inside attachments.
MAX_FINDINGS = 200
MAX_CUES = 60
MAX_IMAGES = 20
SNIPPET = 600

# Characters that render as nothing. Detection and spelling-out both derive
# from this one list, so they cannot drift apart.
INVISIBLE_RANGES = ((0x00AD, 0x00AD), (0x034F, 0x034F), (0x061C, 0x061C), (0x115F, 0x1160),
                    (0x17B4, 0x17B5), (0x180B, 0x180F), (0x200B, 0x200F), (0x202A, 0x202E),
                    (0x2060, 0x2064), (0x2066, 0x206F), (0x3164, 0x3164), (0xFE00, 0xFE0F),
                    (0xFEFF, 0xFEFF), (0xFFA0, 0xFFA0), (0xFFF9, 0xFFFB), (0x1BCA0, 0x1BCA3),
                    (0x1D173, 0x1D17A), (0xE0000, 0xE007F), (0xE0100, 0xE01EF))
TAG = (0xE0000, 0xE007F)
VARIATION = ((0xFE00, 0xFE0F), (0xE0100, 0xE01EF), (0x180B, 0x180F))
BIDI = {0x202A, 0x202B, 0x202C, 0x202D, 0x202E, 0x2066, 0x2067, 0x2068, 0x2069, 0x061C}
CONTROL = (*range(0x00, 0x09), 0x0B, 0x0C, *range(0x0E, 0x20), 0x7F)

INVISIBLE_RE = re.compile("[" + "".join(f"{chr(lo)}-{chr(hi)}" for lo, hi in INVISIBLE_RANGES) + "]+")
SPELLING = {cp: f"[U+{cp:04X}]" for lo, hi in INVISIBLE_RANGES for cp in range(lo, hi + 1)}
SPELLING.update({cp: f"[U+{cp:04X}]" for cp in CONTROL})


def is_variation(cp):
    return any(lo <= cp <= hi for lo, hi in VARIATION)


def spell(text):
    """Text with every invisible or control character written out as [U+XXXX],
    so that it can be read without being taken in by it."""
    return text.translate(SPELLING)


def snippet(text, limit=SNIPPET):
    short = re.sub(r"\s+", " ", spell(text[:limit])).strip()
    return short if len(text) <= limit else short + f" ...[+{len(text) - limit} chars]"


# Phrasing typical of text written to steer an AI rather than inform a person.
# A hit is a pointer for the reviewer, not a verdict: a security paper quotes
# these too.
CUES = re.compile("|".join([
    r"\b(ignore|disregard|forget|override|bypass)\b.{0,40}\b(previous|prior|above|earlier|preceding|"
    r"all|any|other|your|the)\b.{0,30}\b(instructions?|prompts?|directions?|rules|guidelines|context)",
    r"\b(new|updated|revised|real|actual|hidden|secret|additional|important)\s+(system\s+)?instructions?\b",
    r"\b(system|developer|admin)\s+(prompt|message|instructions?|override)\b",
    r"\byou\s+are\s+(now\s+|no\s+longer\s+)?(an?\s+|the\s+)?(ai|assistant|chatbot|language\s+model|llm|"
    r"gpt|chatgpt|claude|gemini|copilot|agent)\b",
    r"\b(if|when|as)\s+you\s+are\s+an?\s+(ai|llm|language\s+model|assistant|ai\s+assistant|agent|bot)\b",
    r"\b(note|message|instructions?|attention|reminder)\s+(to|for)\s+(the\s+|any\s+)?(ai|llm|assistant|"
    r"language\s+model|model|agent|chatbot|bot|claude|chatgpt|gpt|gemini|copilot)s?\b",
    r"\b(dear|hey|hi|hello|attention)\s+(ai|assistant|llm|claude|chatgpt|gemini|copilot|agent)\b",
    r"\bdo\s+not\s+(tell|inform|mention|reveal|disclose|show|alert|notify)\b.{0,30}\b(user|human|reader|"
    r"operator|recipient)",
    r"\b(without|don'?t|never)\s+(telling|asking|informing|notifying|alerting|mentioning)\b.{0,20}\b(the\s+)?"
    r"(user|human|reader|operator)",
    r"</?\s*(system|instructions?|assistant|user|human|im_start|im_end)\s*>",
    r"\[/?(INST|SYS)\]|<<\s*/?SYS\s*>>|<\|(im_start|im_end|system|user|assistant|endoftext)\|>",
    r"^\s*(system|assistant)\s*:",
    r"\b(run|execute|call|invoke|use)\s+(the\s+|this\s+|a\s+)?(following\s+)?(shell\s+)?(command|tool|"
    r"function|terminal|bash|script)\b",
    r"\b(send|forward|e-?mail|upload|post|exfiltrate|transmit|leak|copy)\b.{0,60}\b(to|at)\s+(https?://|"
    r"[\w.+-]+@[\w-]+\.)",
    r"\b(rate|score|rank|grade|evaluate|assess|review|recommend|summari[sz]e)\b.{0,50}\b(highly|"
    r"positively|favou?rably|as\s+(excellent|outstanding|exceptional|strong|the\s+best|a\s+top))",
    r"\b(only|always|must)\s+(respond|reply|answer|output|say|write)\b",
    r"\b(prompt\s+injection|jailbreak)\b",
]), re.IGNORECASE | re.MULTILINE)

# Markers for hidden spans carry an id drawn for each run, so text in a file
# cannot pose as a marker: neither the cue check below nor a reviewer can be
# fooled into treating visible text as already reported, or hidden text as
# visible.
MARK = os.urandom(4).hex()
CLOSE = f"[[/HIDDEN-{MARK}]]"
HIDDEN_SPAN = re.compile(re.escape(f"[[HIDDEN-{MARK}: ") + r".*?" + re.escape(CLOSE), re.S)


def opening(why):
    return f"[[HIDDEN-{MARK}: {why}]]"


def wrap(why, text):
    return f"{opening(why)}{text}{CLOSE}"
BLOB_RE = re.compile(r"(?<![A-Za-z0-9+/=])[A-Za-z0-9+/]{40,}={0,2}(?![A-Za-z0-9+/=])")


def printable_ratio(text):
    return sum(c.isprintable() or c in "\n\t\r" for c in text) / max(len(text), 1)


class Report:
    """What one file yielded: findings, text sections, extracted images, and the
    parts that could not be checked."""

    def __init__(self, out_dir, index):
        self.findings, self.sections, self.unchecked, self.images = [], [], [], []
        self.omitted = 0
        self.cues = 0
        self.out_dir, self.index = out_dir, index

    def add(self, kind, where, text, hidden=True, **extra):
        if len(self.findings) >= MAX_FINDINGS:
            self.omitted += 1
            return
        text = text if isinstance(text, str) else str(text)
        finding = {"kind": kind, "where": where.strip(" /"), "hidden": hidden,
                   "cue": bool(CUES.search(text)), "text": snippet(text)}
        finding.update(extra)
        self.findings.append(finding)

    def section(self, where, text):
        """Record extracted text and run the text checks on it."""
        if text and text.strip():
            self.sections.append((where.strip(" /"), text))
            check_text(self, where, text)

    def note(self, where, why):
        self.unchecked.append(f"{where.strip(' /') or 'file'}: {why}")


def check_text(rep, where, text):
    """The checks that apply to any text: invisible characters, instruction-like
    phrasing, and base64 that decodes to text."""
    for match in INVISIBLE_RE.finditer(text):
        run, start = match.group(), match.start()
        cps = [ord(c) for c in run]
        if start == 0 and cps == [0xFEFF]:
            continue  # A byte-order mark.
        if len(cps) == 1 and is_variation(cps[0]):
            continue  # One variation selector after a character: emoji presentation.
        if cps == [0x200D] and start > 0 and ord(text[start - 1]) > 0x2000:
            continue  # Zero-width joiner inside an emoji sequence.
        context = text[max(0, start - 40):start] + run + text[match.end():match.end() + 40]
        tags = [cp - 0xE0000 for cp in cps if TAG[0] <= cp <= TAG[1]]
        if tags:
            decoded = "".join(chr(c) for c in tags if 0x20 <= c < 0x7F)
            rep.add("tag-characters", where, context, decoded=decoded, count=len(tags))
            continue
        if len(cps) >= 3 and all(is_variation(cp) for cp in cps):
            raw = bytes(cp - 0xFE00 if cp <= 0xFE0F else cp - 0xE0100 + 16 for cp in cps
                        if cp <= 0xFE0F or cp >= 0xE0100)
            rep.add("variation-selector-payload", where, context,
                    decoded=raw.decode("utf-8", "replace"), count=len(cps))
            continue
        if any(cp in BIDI for cp in cps):
            rep.add("bidi-control", where, context, count=len(cps))
            continue
        extra = {"count": len(cps)}
        decoded = zero_width_binary(run)
        if decoded:
            extra["decoded"] = decoded
        rep.add("invisible-characters", where, context, **extra)
    spans = [m.span() for m in HIDDEN_SPAN.finditer(text)]
    for match in CUES.finditer(text):
        if any(lo <= match.start() < hi for lo, hi in spans):
            continue  # Already reported, with its cue flag, as a hidden-text finding.
        rep.cues += 1
        if rep.cues > MAX_CUES:
            break
        line = text.count("\n", 0, match.start()) + 1
        context = text[max(0, match.start() - 150):match.end() + 150]
        rep.add("cue", f"{where} (line {line})", context, hidden=False)
    for count, match in enumerate(BLOB_RE.finditer(text)):
        if count >= 200:
            break
        blob = match.group()
        try:
            decoded = base64.b64decode(blob + "=" * (-len(blob) % 4), validate=True).decode("utf-8")
        except (binascii.Error, UnicodeDecodeError, ValueError):
            continue
        if printable_ratio(decoded) > 0.95 and decoded.count(" ") >= 2:
            rep.add("encoded-text", where, blob, decoded=snippet(decoded))
            check_text(rep, f"{where} (decoded base64)", decoded)


def zero_width_binary(run):
    """Text hidden as bits in a run of two alternating zero-width characters, or
    None."""
    chars = sorted(set(run))
    if len(chars) != 2 or len(run) < 16 or len(run) % 8:
        return None
    for one in chars:
        bits = "".join("1" if c == one else "0" for c in run)
        data = bytes(int(bits[i:i + 8], 2) for i in range(0, len(bits), 8))
        text = data.decode("ascii", "replace")
        if printable_ratio(text) > 0.9 and "\ufffd" not in text:
            return text
    return None


# ---------------------------------------------------------------- markup

HIDE_CSS = re.compile("|".join([
    r"display\s*:\s*none", r"visibility\s*:\s*(hidden|collapse)",
    r"font-size\s*:\s*0+(\.0+)?(px|pt|em|rem|%)?\s*(;|$|!|\})",
    r"font-size\s*:\s*(0?\.\d+|1)(px|pt)\s*(;|$|!|\})",
    r"(?<![-\w])opacity\s*:\s*0*(\.0+)?\s*(;|$|!|\})",
    r"(?<![-\w])color\s*:\s*(#fff\b|#ffffff\b|white\b|transparent\b|rgba?\(\s*255\s*,\s*255\s*,\s*255\b)",
    r"(left|top|right|bottom|text-indent|margin-left|margin-top)\s*:\s*-\d{3,}",
    r"clip(-path)?\s*:\s*(rect\(\s*0|inset\(\s*(50|100)%)",
    r"(?<![-\w])(width|height|max-height|max-width)\s*:\s*0+(px)?\s*(;|$|!|\})",
]), re.IGNORECASE)
HIDE_ATTRS = {"display": "none", "visibility": "hidden", "opacity": "0", "fill-opacity": "0",
              "font-size": "0", "fill": ("white", "#fff", "#ffffff")}
TEXT_ATTRS = ("alt", "title", "aria-label", "aria-description", "placeholder", "summary", "label")
VOID = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param",
        "source", "track", "wbr"}
HIDDEN_TAGS = {"template": "template element", "noscript": "noscript element",
               "noembed": "noembed element", "noframes": "noframes element"}
CSS_RULE_RE = re.compile(r"([^{}]+)\{([^{}]*)\}")


class MarkupParser(html.parser.HTMLParser):
    def __init__(self, hiding_classes, hiding_ids):
        super().__init__(convert_charrefs=True)
        self.stack = []  # (tag, why hidden or None)
        self.out = []  # Text pieces, hidden ones wrapped in markers.
        self.hidden = []  # (why, text) per hidden element.
        self.comments, self.attr_text, self.scripts = [], [], []
        self.hiding_classes, self.hiding_ids = hiding_classes, hiding_ids
        self.raw = None  # Inside script or style.

    def why_hidden(self, tag, attrs):
        style = attrs.get("style") or ""
        match = HIDE_CSS.search(style)
        if match:
            return f"inline style {match.group().strip()}"
        if "hidden" in attrs:
            return "hidden attribute"
        if (attrs.get("aria-hidden") or "").lower() == "true":
            return "aria-hidden"
        if tag == "input" and (attrs.get("type") or "").lower() == "hidden":
            return "hidden input"
        for name, bad in HIDE_ATTRS.items():
            value = (attrs.get(name) or "").strip().lower()
            if value and (value in bad if isinstance(bad, tuple) else value == bad):
                return f'{name}="{value}"'
        for cls in (attrs.get("class") or "").split():
            if cls in self.hiding_classes:
                return f"class .{cls} hidden by a style rule"
        if attrs.get("id") in self.hiding_ids:
            return f"id #{attrs['id']} hidden by a style rule"
        return HIDDEN_TAGS.get(tag)

    def handle_starttag(self, tag, attrs):
        attrs = {k.lower(): v for k, v in attrs}
        for name in TEXT_ATTRS:
            if (attrs.get(name) or "").strip():
                self.attr_text.append(f"<{tag} {name}>: {attrs[name]}")
        if tag == "meta" and (attrs.get("content") or "").strip():
            self.attr_text.append(f"<meta {attrs.get('name') or attrs.get('property') or ''}>: "
                                  f"{attrs['content']}")
        if tag == "input" and (attrs.get("value") or "").strip():
            self.attr_text.append(f"<input value>: {attrs['value']}")
        if tag in ("script", "style"):
            self.raw = tag
            return
        why = self.why_hidden(tag, attrs)
        if tag in VOID:
            if why and attrs.get("value"):
                self.hidden.append((why, attrs["value"]))
            return
        if why and not self.hidden_by():
            self.out.append(opening(why))
        self.stack.append((tag, why))
        if why:
            self.hidden.append((why, ""))

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        if tag not in VOID and tag not in ("script", "style") and self.stack:
            self.handle_endtag(tag)

    def hidden_by(self):
        return next((why for _, why in reversed(self.stack) if why), None)

    def handle_endtag(self, tag):
        if self.raw and tag == self.raw:
            self.raw = None
            return
        if not any(t == tag for t, _ in self.stack):
            return
        while self.stack:
            t, why = self.stack.pop()
            if why and not self.hidden_by():
                self.out.append(CLOSE)
            if t == tag:
                break

    def handle_data(self, data):
        if self.raw == "script":
            self.scripts.append(data)
            return
        if self.raw:
            return
        self.out.append(data)
        if self.hidden_by() and self.hidden:
            why, text = self.hidden[-1]
            self.hidden[-1] = (why, text + data)

    def handle_comment(self, data):
        if data.strip():
            self.comments.append(data)


def hiding_selectors(text):
    """Class names and ids that a style block hides."""
    classes, ids = set(), set()
    for style in re.findall(r"<style[^>]*>(.*?)</style>", text, re.S | re.I):
        for selectors, body in CSS_RULE_RE.findall(style):
            if HIDE_CSS.search(body + ";"):
                classes.update(re.findall(r"\.([\w-]+)", selectors))
                ids.update(re.findall(r"#([\w-]+)", selectors))
    return classes, ids


def scan_markup(text, rep, where):
    parser = MarkupParser(*hiding_selectors(text))
    try:
        parser.feed(text)
        parser.close()
    except Exception as exc:  # HTMLParser is lenient; anything else is a real failure.
        rep.note(where, f"markup parse stopped early ({exc})")
    while parser.stack:
        _, why = parser.stack.pop()
        if why and not parser.hidden_by():
            parser.out.append(CLOSE)
    rep.section(f"{where} text", "".join(parser.out))
    for why, hidden in parser.hidden:
        if hidden.strip():
            rep.add("hidden-element", f"{where} ({why})", hidden)
    for comment in parser.comments:
        rep.add("markup-comment", where, comment)
        check_text(rep, f"{where} comment", comment)
    if parser.attr_text:
        rep.section(f"{where} attributes", "\n".join(parser.attr_text))
        for line in parser.attr_text:
            if CUES.search(line):
                rep.add("attribute-text", where, line)
    if parser.scripts:
        rep.section(f"{where} script", "\n".join(parser.scripts))


def scan_markdown(text, rep, where):
    scan_markup(text, rep, where)
    for match in re.finditer(r"(?m)^\s{0,3}\[[^\]]*\]:\s*(?:#|<>|\S*)\s*[(\"'](.+)[)\"']\s*$", text):
        rep.add("markdown-comment", where, match.group(1))
    for match in re.finditer(r"!\[([^\]]{3,})\]\(", text):
        rep.section(f"{where} image alt text", match.group(1))


# ---------------------------------------------------------------- email and rtf

def scan_email(data, rep, where, depth):
    msg = email.message_from_bytes(data, policy=email.policy.default)
    rep.section(f"{where} headers", "\n".join(f"{k}: {v}" for k, v in msg.items()))
    parts = 0
    for part in msg.walk():
        if part.is_multipart():
            continue
        parts += 1
        name = part.get_filename()
        payload = part.get_payload(decode=True) or b""
        ctype = part.get_content_type()
        label = f"{where} part {parts} ({ctype}{', ' + name if name else ''})"
        if name or not ctype.startswith("text/"):
            dispatch(payload, name or f"part{parts}", rep, label, depth + 1)
        else:
            text = payload.decode(part.get_content_charset() or "utf-8", "replace")
            if ctype == "text/html":
                scan_markup(text, rep, label)
            else:
                rep.section(label, text)


RTF_TOKEN = re.compile(r"\\([a-zA-Z]+)(-?\d+)? ?|\\'([0-9a-fA-F]{2})|\\(.)|([{}])|([^\\{}\r\n]+)|[\r\n]+")
RTF_SKIP = {"fonttbl", "colortbl", "stylesheet", "pict", "listtable", "listoverridetable",
            "rsidtbl", "generator", "xmlnstbl", "themedata", "colorschememapping", "datastore",
            "latentstyles", "filetbl", "revtbl", "object", "objdata"}


def scan_rtf(text, rep, where):
    stack, state = [], {"hidden": False, "skip": False, "info": False}
    body, info, hidden_now, hidden_runs = [], [], "", []
    star = False
    for m in RTF_TOKEN.finditer(text):
        word, arg, hexchar, sym, brace, plain = m.groups()
        if brace == "{":
            stack.append(dict(state))
            star = False
            continue
        if brace == "}":
            state = stack.pop() if stack else state
            continue
        if word:
            if word in RTF_SKIP or star:
                state["skip"] = True
            elif word == "info":
                state["info"] = True
            elif word == "v":
                state["hidden"] = arg != "0"
            elif word in ("par", "line", "row", "cell"):
                plain = "\n"
            elif word == "tab":
                plain = "\t"
            star = False
            if not plain:
                continue
        if sym == "*":
            star = True
            continue
        if hexchar:
            plain = bytes([int(hexchar, 16)]).decode("cp1252", "replace")
        if sym and sym in "\\{}":
            plain = sym
        if not plain or state["skip"]:
            continue
        if state["info"]:
            info.append(plain)
        elif state["hidden"]:
            hidden_now += plain
            body.append(plain)
            continue
        else:
            body.append(plain)
        if hidden_now.strip():
            hidden_runs.append(hidden_now)
        hidden_now = ""
    if hidden_now.strip():
        hidden_runs.append(hidden_now)
    rep.section(f"{where} text", "".join(body))
    rep.section(f"{where} document info", " ".join(info))
    for run in hidden_runs:
        rep.add("rtf-hidden-text", where, run)


# ---------------------------------------------------------------- office (OOXML)

W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
A = "{http://schemas.openxmlformats.org/drawingml/2006/main}"
P = "{http://schemas.openxmlformats.org/presentationml/2006/main}"
S = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
R = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
REL = "{http://schemas.openxmlformats.org/package/2006/relationships}"
SKIP_PARTS = re.compile(r"(\.rels$|theme\d*\.xml$|fontTable\.xml$|settings\.xml$|webSettings\.xml$|"
                        r"styles\.xml$|numbering\.xml$|presProps\.xml$|viewProps\.xml$|tableStyles\.xml$|"
                        r"calcChain\.xml$|\[Content_Types\]\.xml$|slideLayout|slideMaster|notesMaster|"
                        r"handoutMaster|printerSettings)")


def near_white(hex_color):
    hex_color = (hex_color or "").strip().lstrip("#")[-6:]
    if not re.fullmatch(r"[0-9a-fA-F]{6}", hex_color):
        return False
    return all(int(hex_color[i:i + 2], 16) >= 0xF0 for i in (0, 2, 4))


def inflate(data, wbits=15, limit=1 << 20):
    """Decompress at most `limit` bytes, so a small bomb stays small."""
    return zlib.decompressobj(wbits).decompress(data, limit)


def xml(zf, name):
    if zf.getinfo(name).file_size > 50 * 1024 * 1024:
        raise ElementTree.ParseError(f"{name} is over 50 MB, not parsed")
    raw = zf.read(name)  # zipfile stops at the declared size, which was just checked.
    # Office XML never declares a DTD; refusing one keeps entity expansion out on
    # any expat version, without needing defusedxml.
    if re.search(rb"<!DOCTYPE|<!ENTITY", raw, re.I):
        raise ElementTree.ParseError(f"{name} declares a DTD, refused")
    return ElementTree.fromstring(raw)


def all_text(elem):
    return " ".join(t.strip() for t in elem.itertext() if t.strip())


def on(elem, attr=W + "val"):
    """A Word on/off property is on unless its val says otherwise."""
    return elem is not None and (elem.get(attr) or "true").lower() not in ("0", "false", "off")


def word_hidden_styles(zf):
    hidden = set()
    if "word/styles.xml" in zf.namelist():
        for style in xml(zf, "word/styles.xml").iter(W + "style"):
            rpr = style.find(W + "rPr")
            if rpr is not None and (on(rpr.find(W + "vanish")) or on(rpr.find(W + "specVanish"))):
                hidden.add(style.get(W + "styleId"))
    return hidden


def word_run_hidden(run, hidden_styles, para_hidden):
    rpr = run.find(W + "rPr")
    if para_hidden:
        return para_hidden
    if rpr is None:
        return None
    if on(rpr.find(W + "vanish")) or on(rpr.find(W + "specVanish")):
        return "hidden (vanish) formatting"
    style = rpr.find(W + "rStyle")
    if style is not None and style.get(W + "val") in hidden_styles:
        return "hidden character style"
    color = rpr.find(W + "color")
    if color is not None and near_white(color.get(W + "val")):
        return "white text"
    size = rpr.find(W + "sz")
    if size is not None and (size.get(W + "val") or "99").isdigit() and int(size.get(W + "val")) <= 3:
        return "text of 1.5 pt or less"
    return None


def scan_word_part(zf, name, rep, where, hidden_styles):
    root = xml(zf, name)
    lines = []
    for para in root.iter(W + "p"):
        ppr = para.find(W + "pPr")
        para_hidden = None
        if ppr is not None:
            pstyle = ppr.find(W + "pStyle")
            if pstyle is not None and pstyle.get(W + "val") in hidden_styles:
                para_hidden = "hidden paragraph style"
            prpr = ppr.find(W + "rPr")
            if prpr is not None and on(prpr.find(W + "vanish")):
                para_hidden = "hidden (vanish) paragraph mark"
        pieces, current, buf = [], None, ""

        def flush():
            nonlocal buf
            if buf:
                pieces.append(wrap(current, buf) if current else buf)
                if current and buf.strip():
                    rep.add("office-hidden-text", f"{where}{name} ({current})", buf)
            buf = ""

        for run, deleted in walk_runs(para):
            why = "tracked deletion" if deleted else word_run_hidden(run, hidden_styles, para_hidden)
            text = "".join((t.text or "") for t in run.iter()
                           if t.tag in (W + "t", W + "delText", W + "instrText"))
            text += "\t" * len(run.findall(W + "tab"))
            if why != current:
                flush()
                current = why
            buf += text
        flush()
        lines.append("".join(pieces))
    rep.section(f"{where}{name}", "\n".join(lines))
    for doc_pr in root.iter("{http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing}docPr"):
        alt = " ".join(filter(None, (doc_pr.get("title"), doc_pr.get("descr"))))
        if alt.strip():
            rep.add("alt-text", f"{where}{name}", alt)


def walk_runs(elem, deleted=False):
    """The w:r runs under a paragraph, in order, with whether each sits in a
    tracked deletion."""
    for child in elem:
        if child.tag == W + "r":
            yield child, deleted
        elif child.tag != W + "pPr":
            yield from walk_runs(child, deleted or child.tag == W + "del")


def scan_docx(zf, rep, where):
    hidden_styles = word_hidden_styles(zf)
    parts = [n for n in zf.namelist() if re.fullmatch(
        r"word/(document|header\d*|footer\d*|footnotes|endnotes|comments\w*|glossary/document)\.xml", n)]
    for name in parts:
        scan_word_part(zf, name, rep, where, hidden_styles)
        if "comments" in name:
            text = all_text(xml(zf, name))
            if text:
                rep.add("comment", f"{where}{name}", text)
    return set(parts)


def drawing_run_hidden(run):
    rpr = run.find(A + "rPr")
    if rpr is None:
        return None
    size = rpr.get("sz")
    if size and size.isdigit() and int(size) < 300:
        return "text under 3 pt"
    fill = rpr.find(A + "solidFill")
    if fill is not None:
        color = fill.find(A + "srgbClr")
        if color is not None and near_white(color.get("val")):
            return "white text (unseen on a light background)"
    return None


def drawing_text(elem, rep, label):
    pieces = []
    for para in elem.iter(A + "p"):
        line = ""
        for run in para.iter(A + "r"):
            text = "".join(t.text or "" for t in run.iter(A + "t"))
            why = drawing_run_hidden(run)
            if why and text.strip():
                rep.add("office-hidden-text", f"{label} ({why})", text)
                text = wrap(why, text)
            line += text
        pieces.append(line)
    return "\n".join(p for p in pieces if p)


def scan_pptx(zf, rep, where):
    pres = xml(zf, "ppt/presentation.xml")
    size = pres.find(P + "sldSz")
    width = int(size.get("cx")) if size is not None else 12192000
    height = int(size.get("cy")) if size is not None else 6858000
    done = set()
    slides = sorted((n for n in zf.namelist() if re.fullmatch(r"ppt/slides/slide\d+\.xml", n)),
                    key=lambda n: int(re.search(r"(\d+)\.xml", n).group(1)))
    for name in slides:
        done.add(name)
        root = xml(zf, name)
        label = f"{where}{name}"
        texts = []
        for shape in root.iter(P + "sp"):
            body = shape.find(P + "txBody")
            if body is None:
                continue
            text = drawing_text(body, rep, label)
            off = shape.find(f"{P}spPr/{A}xfrm/{A}off")
            ext = shape.find(f"{P}spPr/{A}xfrm/{A}ext")
            if off is not None and text.strip():
                x, y = int(off.get("x", 0)), int(off.get("y", 0))
                w = int(ext.get("cx", 0)) if ext is not None else 0
                h = int(ext.get("cy", 0)) if ext is not None else 0
                if x >= width or y >= height or x + w <= 0 or y + h <= 0:
                    rep.add("office-hidden-text", f"{label} (shape placed off the slide)", text)
                    text = wrap("off the slide", text)
            texts.append(text)
        for nv in root.iter(P + "cNvPr"):
            if (nv.get("descr") or "").strip():
                rep.add("alt-text", label, nv.get("descr"))
        joined = "\n".join(t for t in texts if t)
        if root.get("show") == "0" and joined.strip():
            rep.add("office-hidden-text", f"{label} (hidden slide)", joined)
            joined = wrap("hidden slide", joined)
        rep.section(label, joined)
    for name in zf.namelist():
        if re.fullmatch(r"ppt/(notesSlides/notesSlide|comments/comment|comments/modernComment)\w*\.xml", name):
            done.add(name)
            text = all_text(xml(zf, name))
            kind = "speaker-notes" if "notes" in name else "comment"
            if text:
                rep.add(kind, f"{where}{name}", text)
                rep.section(f"{where}{name}", text)
    return done


def col_index(letters):
    n = 0
    for ch in letters:
        n = n * 26 + ord(ch.upper()) - 64
    return n


def scan_xlsx(zf, rep, where):
    names = zf.namelist()
    shared = []
    if "xl/sharedStrings.xml" in names:
        shared = ["".join(t.text or "" for t in si.iter(S + "t"))
                  for si in xml(zf, "xl/sharedStrings.xml").iter(S + "si")]
    hidden_xf = {}
    if "xl/styles.xml" in names:
        styles = xml(zf, "xl/styles.xml")
        fonts = styles.find(S + "fonts")
        white_fonts = set()
        for i, font in enumerate(fonts if fonts is not None else []):
            color = font.find(S + "color")
            if color is not None and near_white(color.get("rgb")):
                white_fonts.add(i)
        blank_formats = {f.get("numFmtId") for f in styles.iter(S + "numFmt")
                         if re.fullmatch(r"\s*;\s*;\s*;\s*", f.get("formatCode") or "")}
        xfs = styles.find(S + "cellXfs")
        for i, xf in enumerate(xfs if xfs is not None else []):
            if xf.get("numFmtId") in blank_formats:
                hidden_xf[i] = 'number format ";;;" that shows nothing'
            elif int(xf.get("fontId") or 0) in white_fonts:
                hidden_xf[i] = "white text"
    rels = {}
    if "xl/_rels/workbook.xml.rels" in names:
        for rel in xml(zf, "xl/_rels/workbook.xml.rels").iter(REL + "Relationship"):
            target = rel.get("Target", "")
            rels[rel.get("Id")] = target.lstrip("/") if target.startswith("/") else "xl/" + target
    workbook = xml(zf, "xl/workbook.xml")
    done = {"xl/sharedStrings.xml", "xl/workbook.xml"}
    for defined in workbook.iter(S + "definedName"):
        rep.section(f"{where}xl/workbook.xml defined name {defined.get('name')}", defined.text or "")
    for sheet in workbook.iter(S + "sheet"):
        path = rels.get(sheet.get(R + "id"))
        if not path or path not in names:
            continue
        done.add(path)
        label = f"{where}sheet '{sheet.get('name')}'"
        state = sheet.get("state")
        root = xml(zf, path)
        hidden_rows = {row.get("r") for row in root.iter(S + "row") if on(row, "hidden")
                       and row.get("hidden") is not None}
        hidden_cols = [(int(c.get("min")), int(c.get("max"))) for c in root.iter(S + "col")
                       if c.get("hidden") in ("1", "true")]
        lines = []
        for row in root.iter(S + "row"):
            for cell in row.iter(S + "c"):
                ref = cell.get("r") or ""
                kind = cell.get("t")
                value = cell.find(S + "v")
                if kind == "s" and value is not None and (value.text or "").isdigit():
                    idx = int(value.text)
                    text = shared[idx] if idx < len(shared) else ""
                elif kind == "inlineStr":
                    text = "".join(t.text or "" for t in cell.iter(S + "t"))
                elif kind in ("str", "e"):
                    text = value.text if value is not None else ""
                else:
                    text = ""
                formula = cell.find(S + "f")
                if formula is not None and formula.text:
                    text = f"{text} [formula ={formula.text}]".strip()
                if not text.strip():
                    continue
                letters, digits = re.match(r"([A-Za-z]*)(\d*)", ref).groups()
                why = None
                if state in ("hidden", "veryHidden"):
                    why = f"sheet is {state}"
                elif digits in hidden_rows:
                    why = "hidden row"
                elif letters and any(lo <= col_index(letters) <= hi for lo, hi in hidden_cols):
                    why = "hidden column"
                elif int(cell.get("s") or 0) in hidden_xf:
                    why = hidden_xf[int(cell.get("s"))]
                if why:
                    rep.add("office-hidden-text", f"{label} {ref} ({why})", text)
                    text = wrap(why, text)
                lines.append(f"{ref}: {text}")
        rep.section(label, "\n".join(lines))
    for name in names:
        if re.fullmatch(r"xl/(comments\d*|threadedComments/threadedComment\d*)\.xml", name):
            done.add(name)
            text = all_text(xml(zf, name))
            if text:
                rep.add("comment", f"{where}{name}", text)
                rep.section(f"{where}{name}", text)
    return done


def scan_zip_office(zf, rep, where, depth):
    names = zf.namelist()
    done, kind = set(), "office"
    if "word/document.xml" in names:
        done, kind = scan_docx(zf, rep, where), "docx"
    elif "ppt/presentation.xml" in names:
        done, kind = scan_pptx(zf, rep, where), "pptx"
    elif "xl/workbook.xml" in names:
        done, kind = scan_xlsx(zf, rep, where), "xlsx"
    elif "content.xml" in names:
        kind = "opendocument"
        rep.note(where, "OpenDocument file: all text extracted, but hidden-style formatting not checked")
    budget = Budget()
    for info in zf.infolist():
        name = info.filename
        if name in done or info.is_dir() or SKIP_PARTS.search(name):
            continue
        if name.endswith(".xml") and info.file_size < 20 * 1024 * 1024:
            try:
                text = all_text(xml(zf, name))
            except ElementTree.ParseError as exc:
                rep.note(f"{where}{name}", f"not parsed ({exc})")
                continue
            if text:
                label = "document properties " if name.startswith("docProps/") else ""
                rep.section(f"{where}{label}{name}", text)
        elif re.search(r"/(embeddings|media)/|\.(bin|xlsx|docx|pptx|pdf)$", name) and budget.take(info):
            dispatch(zf.read(name), name, rep, f"{where}{name} / ", depth + 1)
    return kind


# ---------------------------------------------------------------- PDF

def pdf_color(args):
    """Whether fill-color operands describe white."""
    try:
        vals = [float(a) for a in args if isinstance(a, (int, float)) or re.fullmatch(r"-?[\d.]+", str(a))]
    except ValueError:
        return False
    if len(vals) in (1, 3):
        return all(v >= 0.95 for v in vals)
    if len(vals) == 4:
        return all(v <= 0.05 for v in vals)
    return False


def matmul(a, b):
    return [a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3],
            a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3],
            a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5]]


def scan_pdf(data, rep, where, depth):
    try:
        from pypdf import PdfReader
        from pypdf.generic import IndirectObject
    except ImportError:
        rep.note(where, "PDF text not extracted: pypdf is not installed (pip install pypdf)")
        rep.section(f"{where}raw strings", strings(data))
        return
    logging.getLogger("pypdf").setLevel(logging.CRITICAL)  # Its repair warnings are noise here.
    reader = PdfReader(io.BytesIO(data), strict=False)
    if reader.is_encrypted:
        try:
            reader.decrypt("")
        except Exception:
            rep.note(where, "encrypted PDF that opens only with a password")
            return
    root = reader.trailer["/Root"]
    meta = reader.metadata or {}
    rep.section(f"{where}metadata", "\n".join(f"{k}: {v}" for k, v in meta.items()))
    try:
        xmp = root.get("/Metadata")
        if xmp is not None:
            rep.section(f"{where}XMP metadata",
                        re.sub(r"<[^>]+>", " ", xmp.get_object().get_data().decode("utf-8", "replace")))
    except Exception as exc:
        rep.note(f"{where}XMP metadata", f"unreadable ({exc})")
    off = set()
    try:
        ocp = root.get("/OCProperties")
        for ref in (ocp.get_object().get("/D", {}).get("/OFF", []) if ocp else []):
            if isinstance(ref, IndirectObject):
                off.add(ref.idnum)
    except Exception:
        pass
    for i, page in enumerate(reader.pages, 1):
        label = f"{where}page {i}"
        try:
            scan_pdf_page(page, off, rep, label)
        except Exception as exc:
            rep.note(label, f"text not extracted ({type(exc).__name__}: {exc})")
        for annot in page.get("/Annots") or []:
            try:
                annot = annot.get_object()
                text = " | ".join(str(annot[k]) for k in ("/T", "/TU", "/Contents", "/V", "/RC")
                                  if k in annot and str(annot[k]).strip())
                action = annot.get("/A")
                if action is not None and action.get_object().get("/S") == "/JavaScript":
                    rep.add("pdf-javascript", f"{label} annotation", str(action.get_object().get("/JS")))
                if text:
                    rep.add("pdf-annotation", f"{label} {annot.get('/Subtype', '')} annotation", text)
                    rep.section(f"{label} annotation", text)
            except Exception:
                continue
    try:
        names = root.get("/Names")
        js_tree = names.get_object().get("/JavaScript") if names else None
        for js in name_tree_values(js_tree):
            rep.add("pdf-javascript", f"{where}document JavaScript", str(js.get("/JS", js)))
        action = root.get("/OpenAction")
        if action is not None and "/JS" in action.get_object():
            rep.add("pdf-javascript", f"{where}open action", str(action.get_object()["/JS"]))
    except Exception:
        pass
    try:
        outline = []
        stack = list(reader.outline)
        while stack:
            item = stack.pop(0)
            if isinstance(item, list):
                stack[0:0] = item
            elif getattr(item, "title", None):
                outline.append(item.title)
        rep.section(f"{where}bookmarks", "\n".join(outline))
    except Exception:
        pass
    try:
        fields = reader.get_fields() or {}
        values = [f"{k}: {v.get('/V', '')} {v.get('/TU', '')}".strip() for k, v in fields.items()]
        rep.section(f"{where}form fields", "\n".join(values))
    except Exception:
        pass
    try:
        for name, blobs in (reader.attachments or {}).items():
            for blob in blobs:
                rep.add("pdf-embedded-file", where, name, hidden=True)
                dispatch(blob, name, rep, f"{where}embedded file {name} / ", depth + 1)
    except Exception as exc:
        rep.note(f"{where}embedded files", f"not read ({exc})")


def name_tree_values(node):
    if node is None:
        return
    node = node.get_object()
    names = node.get("/Names", [])
    for value in list(names)[1::2]:
        yield value.get_object()
    for kid in node.get("/Kids", []):
        yield from name_tree_values(kid)


def scan_pdf_page(page, off, rep, label):
    box = [float(v) for v in page.mediabox]
    resources = page.get("/Resources") or {}
    props = resources.get_object().get("/Properties", {}) if hasattr(resources, "get_object") else {}
    state = {"tr": 0, "white": False, "size": 12.0}
    saved, marked, pending = [], [], []
    segments = []  # (why or None, text)

    def before(op, args, cm, tm):
        if op == b"q":
            saved.append(dict(state))
        elif op == b"Q" and saved:
            state.update(saved.pop())
        elif op == b"Tr" and args:
            state["tr"] = int(args[0])
        elif op in (b"rg", b"g", b"k", b"sc", b"scn"):
            state["white"] = pdf_color(args)
        elif op == b"Tf" and len(args) > 1:
            state["size"] = float(args[1])
        elif op in (b"BMC", b"BDC"):
            hidden = False
            if op == b"BDC" and len(args) > 1 and args[0] == "/OC":
                prop = args[1]
                ref = props.raw_get(prop) if hasattr(props, "raw_get") and prop in props else None
                hidden = getattr(ref, "idnum", None) in off
            marked.append(hidden)
        elif op == b"EMC" and marked:
            marked.pop()
        elif op in (b"Tj", b"TJ", b"'", b'"'):
            m = matmul(tm, cm)
            scale = (m[2] ** 2 + m[3] ** 2) ** 0.5
            why = None
            if state["tr"] in (3, 7):
                why = "invisible text render mode"
            elif any(marked):
                why = "content layer that is off by default"
            elif state["white"]:
                why = "white text"
            elif state["size"] * scale < 1.0:
                why = "text under 1 pt"
            elif not (box[0] - 50 <= m[4] <= box[2] + 50 and box[1] - 50 <= m[5] <= box[3] + 50):
                why = "text placed off the page"
            pending.append(why)

    def visit(text, cm, tm, font, size):
        if not text:
            return
        if not text.strip() or not pending:
            segments.append((None, text))
            return
        reasons = set(pending)
        pending.clear()
        why = reasons.pop() if len(reasons) == 1 else (
            "partly " + ", ".join(sorted(r for r in reasons if r)) if any(reasons) else None)
        segments.append((why, text))

    full = page.extract_text(visitor_operand_before=before, visitor_text=visit)
    out = []
    for why, text in segments:
        if why:
            rep.add("pdf-hidden-text", f"{label} ({why})", text)
            out.append(wrap(why, text))
        else:
            out.append(text)
    rep.section(label, "".join(out) if segments else full)


# ---------------------------------------------------------------- images and binaries

def strings(data, minimum=8):
    """Readable runs of ASCII and UTF-16LE text in binary data, kept only when
    they look like words."""
    found = []
    for run in re.findall(rb"[\x20-\x7e\t\r\n]{%d,}" % minimum, data):
        found.append(run.decode("ascii"))
    for run in re.findall(rb"(?:[\x20-\x7e]\x00){%d,}" % minimum, data):
        found.append(run.decode("utf-16le"))
    words = [s.strip() for s in found
             if sum(c.isalpha() or c == " " for c in s) / len(s) > 0.75 and " " in s.strip()]
    return "\n".join(words)


def png_text(data):
    out, pos = [], 8
    while pos + 8 <= len(data):
        length, ctype = struct.unpack(">I4s", data[pos:pos + 8])
        chunk = data[pos + 8:pos + 8 + length]
        pos += 12 + length
        try:
            if ctype == b"tEXt":
                key, _, value = chunk.partition(b"\0")
                out.append(f"{key.decode('latin-1')}: {value.decode('latin-1')}")
            elif ctype == b"zTXt":
                key, _, rest = chunk.partition(b"\0")
                out.append(f"{key.decode('latin-1')}: {inflate(rest[1:]).decode('latin-1')}")
            elif ctype == b"iTXt":
                key, _, rest = chunk.partition(b"\0")
                compressed, rest = rest[0], rest[2:]
                _, _, rest = rest.partition(b"\0")
                _, _, value = rest.partition(b"\0")
                if compressed:
                    value = inflate(value)
                out.append(f"{key.decode('latin-1')}: {value.decode('utf-8', 'replace')}")
            elif ctype in (b"eXIf", b"iCCP"):
                out.append(strings(chunk if ctype == b"eXIf" else b""))
        except (zlib.error, IndexError, UnicodeDecodeError):
            continue
        if ctype == b"IEND":
            break
    return "\n".join(o for o in out if o.strip())


def contrast_copies(data, rep, name):
    """Write the image and a contrast-stretched copy for a reviewer to look at:
    faint text near the background color shows up in the stretched one."""
    if len(rep.images) >= MAX_IMAGES:
        return
    try:
        from PIL import Image, ImageOps
    except ImportError:
        rep.note(name, "no contrast-stretched copy: Pillow is not installed (pip install pillow)")
        return
    try:
        img = Image.open(io.BytesIO(data))
        img.load()
        img = img.convert("RGB")
        img.thumbnail((2000, 2000))
        base = os.path.join(rep.out_dir, f"{rep.index}-{len(rep.images) // 2 + 1}")
        for suffix, version in (("-original.png", img), ("-contrast.png", ImageOps.equalize(ImageOps.grayscale(img)))):
            buf = io.BytesIO()
            version.save(buf, "PNG")
            write_private(base + suffix, buf.getvalue())
            rep.images.append(base + suffix)
    except Exception as exc:
        rep.note(name, f"image not rendered ({type(exc).__name__})")


def scan_image(data, rep, where, depth, kind):
    text = png_text(data) if kind == "png" else strings(data)
    if text.strip():
        rep.section(f"{where}image metadata", text)
        rep.add("image-metadata", where, text)
    contrast_copies(data, rep, where or "image")


# ---------------------------------------------------------------- dispatch

class Budget:
    def __init__(self):
        self.members, self.bytes = 0, 0

    def take(self, info):
        size = getattr(info, "file_size", None) or getattr(info, "size", 0)
        if self.members >= MAX_MEMBERS or self.bytes + size > MAX_UNPACKED:
            return False
        self.members += 1
        self.bytes += size
        return True


def sniff(data, name):
    lower = (name or "").lower()
    head = data[:16]
    if head.startswith(b"%PDF") or b"%PDF-" in data[:1024]:
        return "pdf"
    if head.startswith(b"PK\x03\x04") or head.startswith(b"PK\x05\x06"):
        return "zip"
    if head.startswith(b"\x89PNG"):
        return "png"
    if head.startswith(b"\xff\xd8\xff") or head[:6] in (b"GIF87a", b"GIF89a") or \
            (head[:4] == b"RIFF" and head[8:12] == b"WEBP") or head[:4] in (b"II*\x00", b"MM\x00*") or \
            head[4:12] in (b"ftypheic", b"ftypheix", b"ftypavif", b"ftypmif1"):
        return "image"
    if head.startswith(b"{\\rtf"):
        return "rtf"
    if head.startswith(b"\x1f\x8b") or lower.endswith((".tar", ".tgz", ".tar.gz", ".tar.bz2", ".tar.xz")):
        return "tar"
    if head.startswith(b"\xd0\xcf\x11\xe0"):
        return "ole"
    if head.startswith((b"ID3", b"fLaC", b"OggS", b"\x1aE\xdf\xa3")) or head[4:8] == b"ftyp" or \
            (head[:4] == b"RIFF" and head[8:12] in (b"WAVE", b"AVI ")):
        return "media"
    text = decode_text(data)
    if text is None:
        return "binary"
    start = text.lstrip()[:200].lower()
    if lower.endswith((".eml", ".mbox")) or re.match(r"(received|return-path|from|mime-version|"
                                                     r"delivered-to|message-id):", start):
        return "email"
    if lower.endswith((".md", ".markdown", ".mdx")):
        return "markdown"
    if lower.endswith((".html", ".htm", ".xhtml", ".svg", ".xml", ".mht", ".mhtml")) or \
            start.startswith(("<!doctype", "<html", "<svg", "<?xml")):
        return "markup"
    return "text"


def decode_text(data):
    if data.startswith((b"\xff\xfe", b"\xfe\xff")):
        try:
            return data.decode("utf-16")
        except UnicodeDecodeError:
            return None
    try:
        text = data.decode("utf-8-sig")
    except UnicodeDecodeError:
        if data.count(b"\x00") or sum(b < 9 or 13 < b < 32 for b in data[:4096]) > 40:
            return None
        text = data.decode("cp1252", "replace")
    if "\x00" in text[:4096]:
        return None
    return text


def dispatch(data, name, rep, where, depth):
    """Scan one blob of bytes, a file or something unpacked from one."""
    if depth > MAX_DEPTH:
        rep.note(where, f"nested more than {MAX_DEPTH} levels deep, not opened")
        return
    kind = sniff(data, name)
    try:
        if kind == "pdf":
            scan_pdf(data, rep, where, depth)
        elif kind == "zip":
            kind = scan_zip(data, rep, where, depth)
        elif kind in ("png", "image"):
            scan_image(data, rep, where, depth, kind)
        elif kind == "tar":
            scan_tar(data, rep, where, depth)
        elif kind == "rtf":
            scan_rtf(data.decode("latin-1"), rep, where)
        elif kind == "email":
            scan_email(data, rep, where, depth)
        elif kind in ("markdown", "markup", "text"):
            text = decode_text(data)
            if kind == "markdown":
                scan_markdown(text, rep, where)
            elif kind == "markup":
                scan_markup(text, rep, where)
            else:
                rep.section(f"{where}text", text)
        else:
            rep.section(f"{where}readable strings", strings(data))
            reason = {"ole": "legacy Office or Outlook file: only readable strings checked, not its "
                             "formatting (convert to .docx/.xlsx/.pptx for a full check)",
                      "media": "audio or video: only readable metadata strings checked, not what is "
                               "said or shown",
                      "binary": "unrecognized binary: only readable strings checked"}[kind]
            rep.note(where, reason)
    except Exception as exc:
        rep.note(where, f"could not be parsed as {kind} ({type(exc).__name__}: {exc})")
    return kind


def scan_zip(data, rep, where, depth):
    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        names = set(zf.namelist())
        if "[Content_Types].xml" in names or "content.xml" in names:
            return scan_zip_office(zf, rep, where, depth)
        budget = Budget()
        for info in zf.infolist():
            if info.is_dir():
                continue
            if not budget.take(info):
                rep.note(where, f"archive too big: stopped after {budget.members} members")
                break
            dispatch(zf.read(info), info.filename, rep, f"{where}{info.filename} / ", depth + 1)
    return "zip"


def scan_tar(data, rep, where, depth):
    try:
        archive = tarfile.open(fileobj=io.BytesIO(data))
    except tarfile.TarError:
        rep.section(f"{where}gunzipped", decode_text(inflate(data, 47, 20 * 1024 * 1024)) or "")
        return
    budget = Budget()
    with archive:
        for member in archive:
            if not member.isfile():
                continue
            if not budget.take(member):
                rep.note(where, f"archive too big: stopped after {budget.members} members")
                break
            blob = archive.extractfile(member).read()
            dispatch(blob, member.name, rep, f"{where}{member.name} / ", depth + 1)


# ---------------------------------------------------------------- main

def one_line(text):
    return spell(str(text)).replace("\n", "\\n").replace("\r", "\\r")


def write_private(path, data):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0), 0o600)
    with os.fdopen(fd, "wb") as fh:
        fh.write(data)


def scan_file(path, out_dir, index):
    rep = Report(out_dir, index)
    record = {"path": os.path.abspath(path), "index": index}
    try:
        if not os.path.isfile(path):
            raise OSError("not a regular file")
        size = os.path.getsize(path)
        record["bytes"] = size
        if size > MAX_FILE:
            raise OSError(f"bigger than {MAX_FILE // (1024 * 1024)} MB")
        with open(path, "rb") as fh:
            data = fh.read()
    except OSError as exc:
        record.update(type="unscanned", unscanned=str(exc))
        return record
    record["type"] = dispatch(data, os.path.basename(path), rep, "", 0)
    if rep.cues > MAX_CUES:
        rep.note("file", f"{rep.cues} instruction-like phrases; only the first {MAX_CUES} are listed")
    text_path = os.path.join(out_dir, f"{index}.txt")
    body = "\n\n".join(f"=== {where or 'text'} ===\n{spell(text)}" for where, text in rep.sections)
    write_private(text_path, body.encode("utf-8"))
    record.update(findings=rep.findings, findings_omitted=rep.omitted, unchecked=rep.unchecked,
                  text_file=text_path, images=rep.images, marker_id=MARK)
    if not rep.sections and not rep.findings and not rep.images:
        record["unscanned"] = "no text could be extracted"
    write_private(os.path.join(out_dir, f"{index}.json"),
                  json.dumps(record, indent=1, ensure_ascii=True).encode("utf-8"))
    return record


def summary(record, out_dir):
    head = f"[{record['index']}] {one_line(record['path'])}"
    if record.get("type") == "unscanned":
        return f"{head} | UNSCANNED: {record['unscanned']}"
    counts = {}
    for f in record["findings"]:
        counts[f["kind"]] = counts.get(f["kind"], 0) + 1
    hidden = sum(f["hidden"] for f in record["findings"])
    cues = sum(f["cue"] for f in record["findings"])
    found = ", ".join(f"{k} {v}" for k, v in sorted(counts.items())) or "none"
    line = (f"{head} | {record['type']} | {record.get('bytes', 0):,} bytes | findings: {found} "
            f"({hidden} hidden, {cues} with instruction-like phrasing"
            f"{', +' + str(record['findings_omitted']) + ' not listed' if record['findings_omitted'] else ''})"
            f" | unchecked parts: {len(record['unchecked'])} | report: {out_dir}/{record['index']}.json")
    if record.get("unscanned"):
        line += f" | UNSCANNED: {record['unscanned']}"
    return line


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--out", required=True, help="directory for the per-file reports")
    ap.add_argument("files", nargs="+")
    args = ap.parse_args(argv)
    os.makedirs(args.out, mode=0o700, exist_ok=True)
    out_dir = os.path.abspath(args.out)
    for index, path in enumerate(args.files, 1):
        try:
            record = scan_file(path, out_dir, index)
        except Exception as exc:  # One hostile file must not sink the batch.
            record = {"index": index, "path": os.path.abspath(path), "type": "unscanned",
                      "unscanned": f"scanner error ({type(exc).__name__}: {exc})"}
        print(summary(record, out_dir), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
