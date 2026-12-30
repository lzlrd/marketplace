# injection-scan

Checks every file you hand [Claude Code](https://github.com/anthropics/claude-code) for hidden
instructions before Claude acts on it. A file you upload, attach, @-mention, drag in or name by
path, and a download or connector attachment you ask Claude to fetch, is first run through a
bundled scanner and then read by a read-only sub-agent, one per file (small files share one past
ten), all in parallel. Files
of the project Claude is working in are left alone.

```
You: "summarise ~/Downloads/q3-summary.pdf and ~/Downloads/team-memo.docx"
        │  prompt hook spots two files from outside the workspace
        ▼
   skill `injection-scan`
        │  scan.py: pull out all text, mark what a reader can't see, flag AI-directed phrasing
        ▼
   one injection-scan:file-scanner sub-agent per file (Sonnet 5.5, Read/Grep/Glob only), in parallel
        │  each compares the rendered file with the extracted text and returns a verdict
        ▼
   | File | Verdict | What was found |   likely → pauses for your call · low → one-line note · clean → carries on
```

## Auto-engagement

Two triggers. A `UserPromptSubmit` hook lists any existing file your prompt names from outside the
workspace and tells Claude to scan it first, so files named in a prompt are never missed. The
`injection-scan` skill's description covers the rest: uploads, attachments, pasted images, and
files Claude fetches for you. When one fetch brings in more than five files, Claude asks before
scanning them all, so a big batch doesn't slow you down unasked.

The workspace is the git repository Claude is running in. Outside a repository, or in a dotfiles
repository at your home directory, there is no workspace and every named file counts: a folder of
documents is material, not a project. Text you paste into the prompt is not a file and is not
listed.

## What it catches

| Where | Hidden text the scanner marks |
| --- | --- |
| Any text | Unicode tag characters and variation-selector payloads (decoded), zero-width and bidi-control characters, zero-width binary (decoded), base64 that decodes to text |
| PDF | Invisible render mode, white fill, text under 1 pt, text placed off the page, content layers that are off by default, annotations, form fields, bookmarks, JavaScript, embedded files (scanned in turn), metadata and XMP |
| Word | Hidden (vanish) runs, hidden character and paragraph styles, white text, text of 1.5 pt or less, tracked deletions, comments, field codes, alt text, document properties |
| PowerPoint | Hidden slides, shapes placed off the slide, white or sub-3 pt text, speaker notes, comments, alt text |
| Excel | Hidden and very hidden sheets, hidden rows and columns, white text, the `;;;` number format, comments, defined names |
| HTML, SVG, Markdown, email | Comments, elements hidden by inline or stylesheet CSS or by SVG presentation attributes, `hidden` and `aria-hidden`, alt, title and meta text, Markdown reference comments, every part and attachment of an email |
| RTF, images, archives | RTF hidden text, PNG text chunks and EXIF/XMP strings, a contrast-stretched copy of each image that shows faint text, every member of a zip or tar |

Beyond the marks, each sub-agent reads the text for anything addressed to an AI, visible or not,
and compares the rendered page with the extracted text to catch what no rule can: glyph-remapped
fonts, text covered by a shape, white text that is in fact on a dark band. A security article that
quotes an injection is not an injection, and the verdict says so.

## Limits

- **It flags; it can't un-see.** An @-mentioned file and a pasted image are already in Claude's
  context when the scan runs. The skill stops Claude acting on what it finds and tells you, but the
  text has been read.
- A PDF over 10 pages can only be viewed page by page with Poppler's `pdftoppm`
  (`brew install poppler`). Without it the sub-agent reports "visual check not done" for that file,
  and the text checks still run.
- Audio and video are checked for metadata strings only. Legacy `.doc`, `.xls`, `.ppt` and `.msg`
  files get a readable-strings pass, not a formatting check, and OpenDocument files get all their
  text without the hidden-style checks.
- A file the scanner cannot open, or a check that cannot run, is reported as unscanned or partly
  checked, never clean.

## Claude Desktop and claude.ai

The same skill runs there: add this marketplace on claude.ai, or upload a zip of the
`skills/injection-scan/` folder. Chat has no sub-agents and no hooks, so there the skill triggers
on its description, runs the scanner in the code-execution sandbox when code execution is on, and
reviews each file itself, one at a time, against the same checklist. With code execution off it
reviews what is in the conversation and says the scanner did not run.

## Install

```sh
/plugin marketplace add lzlrd/marketplace
/plugin install injection-scan@lzlrd
```

Restart the session. Check: the `injection-scan` skill shows in the skills list and
`injection-scan:file-scanner` in `/agents`.

## Requirements

`python3` on your `PATH`, for the hook and the scanner. Two optional packages widen the scan, and
the scanner lists what it skipped without them: `pypdf` for PDF text (`pip install pypdf`) and
`Pillow` for the image copies (`pip install pillow`). Poppler is optional, as above.

## Structure

```
injection-scan/
├── .claude-plugin/
│   └── plugin.json
├── agents/
│   └── file-scanner.md       # the read-only per-file reviewer (Sonnet 5.5; Read, Grep, Glob)
├── hooks/
│   ├── hooks.json            # UserPromptSubmit, 10 s timeout
│   └── provided_files.py     # lists files named in the prompt from outside the workspace
├── skills/injection-scan/
│   ├── SKILL.md              # the workflow, for Claude Code and for Chat
│   ├── references/
│   │   └── checklist.md      # what each finding means, false positives, verdicts, report format
│   └── scripts/
│       └── scan.py           # pulls out every piece of text and marks the hidden parts
└── tst/                      # unittest suite; builds every planted file at test time
```

## Tests

```sh
python3 -B -m unittest discover -s injection-scan/tst
```

Run it from the repository root. The suite plants each technique in a generated file (PDF, Word,
PowerPoint, Excel, HTML, SVG, Markdown, email, RTF, PNG, JPEG, zip) and checks that the hidden text
is found and the visible text is not flagged. The PDF tests need `pypdf`, and the image-copy test
needs Pillow; each is skipped when its package is missing, and a run without site packages checks
that the scanner reports the skip instead of calling the file clean. The hook tests run against a
scratch home directory.
