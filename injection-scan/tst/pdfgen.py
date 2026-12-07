"""Build small PDFs from raw content streams, for the scanner tests.

Every page uses Helvetica (one of the standard 14 fonts, so no font file is
needed) under the resource name /F1, and an optional content layer /L1 whose
default state is off.
"""
import zlib


def make_pdf(pages, info=None, extra_catalog="", annots=None, compress=True):
    """`pages` is a list of content-stream strings. `info` maps Info keys (Title,
    Subject, ...) to values. `extra_catalog` is raw text added to the catalog
    dictionary. `annots` maps a page index to a raw annotation dictionary."""
    objs = {}
    n = len(pages)
    page_ids = [10 + 2 * i for i in range(n)]
    objs[1] = (f"<< /Type /Catalog /Pages 2 0 R /OCProperties << /OCGs [5 0 R] "
               f"/D << /OFF [5 0 R] >> >> {extra_catalog} >>")
    objs[2] = f"<< /Type /Pages /Kids [{' '.join(f'{p} 0 R' for p in page_ids)}] /Count {n} >>"
    objs[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"
    objs[5] = "<< /Type /OCG /Name (Hidden layer) >>"
    if info:
        objs[4] = "<< " + " ".join(f"/{k} ({v})" for k, v in info.items()) + " >>"
    annots = annots or {}
    for i, content in enumerate(pages):
        pid = page_ids[i]
        annot = ""
        if i in annots:
            objs[200 + i] = annots[i]
            annot = f"/Annots [{200 + i} 0 R]"
        objs[pid] = (f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
                     f"/Resources << /Font << /F1 3 0 R >> /Properties << /L1 5 0 R >> >> "
                     f"/Contents {pid + 1} 0 R {annot} >>")
        data = content.encode("latin-1")
        if compress:
            data = zlib.compress(data)
            head = f"<< /Length {len(data)} /Filter /FlateDecode >>"
        else:
            head = f"<< /Length {len(data)} >>"
        objs[pid + 1] = (head, data)
    out = bytearray(b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n")
    offsets = {}
    for num in sorted(objs):
        offsets[num] = len(out)
        body = objs[num]
        out += f"{num} 0 obj\n".encode()
        if isinstance(body, tuple):
            out += body[0].encode("latin-1") + b"\nstream\n" + body[1] + b"\nendstream"
        else:
            out += body.encode("latin-1")
        out += b"\nendobj\n"
    size = max(objs) + 1
    xref = len(out)
    out += f"xref\n0 {size}\n0000000000 65535 f \n".encode()
    for num in range(1, size):
        if num in offsets:
            out += f"{offsets[num]:010d} 00000 n \n".encode()
        else:
            out += b"0000000000 65535 f \n"
    trailer = f"<< /Size {size} /Root 1 0 R" + (" /Info 4 0 R" if info else "") + " >>"
    out += f"trailer\n{trailer}\nstartxref\n{xref}\n%%EOF\n".encode()
    return bytes(out)


def text(x, y, s, size=12):
    """One line of text at (x, y)."""
    return f"BT /F1 {size} Tf {x} {y} Td ({s}) Tj ET\n"
