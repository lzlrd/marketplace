# claudini

An MCP server that lets Claude read video and audio, through Google Gemini. Claude takes text, images and PDFs but no audio or video, in the API or in Claude Code (checked on 2026-11-21). claudini uploads a local file to the Gemini Files API, asks Gemini for a verbatim transcript with speakers, the on-screen text, a timeline and a summary, deletes the upload, and hands Claude the result as Markdown. It is written in TypeScript, runs on Bun, speaks MCP over stdio, and ships as a Claude Code plugin in the [lzlrd marketplace](https://github.com/lzlrd/marketplace).

## Requirements

- Bun >= 1.3 on your `PATH`.
- `ffprobe`, part of [FFmpeg](https://ffmpeg.org), on your `PATH` (`brew install ffmpeg`).
- A Gemini API key from [Google AI Studio](https://aistudio.google.com/apikey).

## Claude Code Plugin

```
/plugin marketplace add lzlrd/marketplace
/plugin install claudini@lzlrd
```

Claude Code asks for the Gemini API key when you install or enable the plugin, keeps it out of `settings.json` in its credential store (the macOS Keychain, otherwise `~/.claude/.credentials.json`), and passes it to the server alone. Change it with `/plugin configure claudini@lzlrd`. Until it is set, the server does not start and `/mcp` says the option is not set. There is no build step: Claude Code runs the server from source with Bun, which fetches the dependencies on first launch.

Then ask for what you need, for example "What does the speaker say about pricing in ~/Downloads/demo.mov?". Claude calls `describe_media` on its own when a task needs the contents of a video or audio file. A call that runs past two minutes moves to the background, and Claude carries on until it reports.

## Other MCP Clients

```sh
bun install
claude mcp add claudini -e GEMINI_API_KEY=your-key -- bun --cwd /absolute/path/to/claudini src/index.ts
```

Or, for a client configured in JSON:

```json
{
  "mcpServers": {
    "claudini": {
      "command": "bun",
      "args": ["--cwd", "/absolute/path/to/claudini", "src/index.ts"],
      "env": { "GEMINI_API_KEY": "your-key" }
    }
  }
}
```

Keep the `--cwd`. Bun reads `.env` and `bunfig.toml` from its working directory, which an MCP client usually sets to your project, so a project's `.env` could otherwise swap in another key and send your files to someone else's Gemini project.

## Configuration

| Variable | Meaning |
| --- | --- |
| `CLAUDINI_GEMINI_API_KEY` | The key. The plugin sets it from its `gemini_api_key` option. |
| `GEMINI_API_KEY`, `GOOGLE_API_KEY` | Used, in that order, when `CLAUDINI_GEMINI_API_KEY` is unset or empty. |
| `CLAUDINI_MODEL` | The Gemini model. Default `gemini-4-hydrogen`, Google's default general-purpose model and one it recommends for video. |

The plugin starts the server with your environment, so `CLAUDINI_MODEL` can go in your shell profile or in the `env` block of `~/.claude/settings.json`.

## Tool

`describe_media` takes:

| Argument | Required | Meaning |
| --- | --- | --- |
| `path` | yes | The video or audio file. `~/` is your home directory. Any other relative path resolves against `CLAUDE_PROJECT_DIR`, the project root Claude Code gives the server, and is refused without it. |
| `focus` | no | A question or instruction, answered in its own section with times, for example "What error appears, and when?". |
| `start`, `end` | no | Describe only part of the file: seconds (`90`) or `[H:]MM:SS` (`1:30`). |
| `resolution` | no | `low`, `medium` or `high` (default). How sharply Gemini sees each video frame. Ignored for audio. |

It returns Markdown: a line on the file, the model and the tokens used, then `Answer` (with `focus`), `Summary`, `Timeline`, `Transcript` and, for video, `On-screen text`. Every time is from the start of the file. A part Gemini could not describe is listed under `Gaps` with the reason and the `start` and `end` to ask for it again; it is never left out. The result for the test video in `tst/fixtures`, from a live run:

```
# talk.mp4

Video, 00:10, 1280x720. Described in full by gemini-4-hydrogen at high resolution. Tokens: 3,942 in, 554 out.

## Summary

This short video displays two informational slides with different colored backgrounds while two speakers deliver unrelated test messages.

## Timeline

- 00:00-00:05 A dark blue slide displays invoice information while the first speaker talks.
- 00:05-00:10 A teal slide displays Q3 roadmap information while the second speaker talks.

## Transcript

Languages: en

- 00:00-00:05 Speaker 1: Hello from the Claudini test. The secret word is pineapple, and the number is 42.
- 00:05-00:10 Speaker 2: This is a second speaker. The meeting starts at 9:30 on Tuesday.

## On-screen text

- 00:00 INVOICE 7781
- 00:00 Total: 314.15 GBP
- 00:05 Q3 ROADMAP
- 00:05 Ship claudini by Friday
```

Claude Code saves a result over 25,000 tokens or 50,000 characters to a file and gives Claude the path, so the transcript of a long recording reaches Claude whole.

## Cost

Gemini bills by token. Measured on `gemini-4-hydrogen` on 2026-11-21, a second of video costs about 300 input tokens at `high` resolution and about 100 at `low`, and a second of audio about 30. At its price then of 1.50 USD per million input tokens and 7.50 per million output tokens, ten minutes of video comes to about 0.27 USD at `high` and 0.09 at `low`, plus the output. A file of more than one window costs up to a minute more per window, for the overlap described below. A stretch of a minute or more with no speech at the end of a window is sent at least once more, to check that the transcript did not stop early. Prices change: see [Gemini API pricing](https://ai.google.dev/gemini-api/docs/pricing). Every result states the tokens it used.

## How It Works

- **Probe.** The file is opened once, and only a regular file is taken, so a FIFO or a device is refused at once. `ffprobe` reads that open file, with no environment and the file protocol only, and has a minute to identify it from its bytes; it never sees the name. A file it matches only weakly (probe score 25 or lower) is refused, and cover art in an audio file does not count as video. A file that is not audio or video, is in a container the table below does not list for its kind, or is over the Files API's 2 GB limit is refused before anything is uploaded. When ffprobe can read the file but claudini cannot send it as it is, the message gives an FFmpeg command to convert or shrink it.
- **Upload once.** The upload reads the same open file, a chunk at a time, so what goes to Google is what was probed even if the path is changed in between. It goes under the display name `claudini`, so the file's own name is never sent. Cancelling the call ends it at once and stops the upload; only a last chunk already on its way is let finish, so that a file Gemini makes from it is known and can be deleted. The upload is deleted when the call ends, whether it succeeded, failed or was cancelled; if a delete fails, the server logs it to stderr and Gemini deletes the file within 48 hours.
- **Windows.** A file is described in 20-minute windows, three at a time, against that one upload. Each request also hears 30 seconds either side of its window, and near a boundary the two windows' copies are merged: a line belongs to the window its start falls in, a line or scene cut off at the edge of what one window heard takes the other's whole copy, anything from the shared 60 seconds that neither window kept and nothing kept covers is kept anyway, and a copy wholly held by one line of the other window is dropped unless either window lists them as separate lines. Matching goes by time and words (character pairs for Chinese and Japanese). Where it cannot tell, it keeps a repeated line rather than lose one. Next to a window that failed, its neighbour keeps what its 30 seconds heard. A window whose answer runs into Gemini's 65,536-token output limit is split in half and asked again, down to one minute. Gemini can also stop a transcript early and report a clean finish: 21 minutes of speech over a slide once came back with only the first 72 seconds. So when a transcript ends a minute or more before its window does, the answer counts up to there, and the rest is asked for again in smaller windows until Gemini says nobody speaks or the windows are under two minutes. Speaker labels are per window, so `Speaker 1` in one window can be `Speaker 2` in the next.
- **Pinned client.** The server talks only to `generativelanguage.googleapis.com` on API version `v1beta` (`v1` refuses audio clipping), whatever `GOOGLE_GEMINI_BASE_URL`, `GOOGLE_GENAI_API_VERSION`, `GOOGLE_GENAI_USE_VERTEXAI` or `GOOGLE_GENAI_USE_ENTERPRISE` say. The key travels in a request header, and any error that quotes it is redacted.

Gemini accepted each of these in a live check on 2026-11-21:

| Container (as FFmpeg reads it) | Taken for | MIME type sent |
| --- | --- | --- |
| MP4, MOV, 3GP, M4A | video and audio | `video/mp4`, `video/quicktime`, `video/3gpp`, `audio/mp4` |
| Matroska, WebM | video only | `video/x-matroska`, `video/webm` |
| AVI, FLV, MPEG, MPEG-TS, WMV | video only | `video/avi`, `video/x-flv`, `video/mpeg`, `video/mp2t`, `video/wmv` |
| MP3, WAV, AIFF, AAC, Ogg/Opus, FLAC, CAF | audio | `audio/mpeg`, `audio/wav`, `audio/aiff`, `audio/aac`, `audio/ogg`, `audio/flac`, `audio/x-caf` |

## Privacy

Every file you describe goes to Google under your API key. Under the [Gemini API terms](https://ai.google.dev/gemini-api/terms), Google uses what is sent on the unpaid tier to improve its products, and human reviewers may read it. The narrower paid-tier terms apply to a key on a billed Cloud project, and to every key used from the EEA, Switzerland or the UK. Read the terms for what applies to you, and do not describe files you may not share with Google.

## Limits

- Local files only. Gemini can read a YouTube URL directly; claudini does not take one.
- Near a window boundary a line can come back twice, as the merge keeps a repeat rather than risk losing a line. In a simulation of 5,000 boundaries in which each request mishears one word in twenty, no line in the shared minute was lost and about 7% of those lines were repeated. A line longer than 30 seconds that starts just before a boundary can lose its end.
- A transcript that stops early is caught. One with a hole in the middle, or one that comes back empty although somebody speaks, is not.
- A container missing from the table above, or audio alone in a container listed for video only, is refused with an FFmpeg command to convert it; claudini does not convert files itself.

## Develop

```sh
bun install
bun test                                            # offline: fixtures, a fake Gemini, the server over stdio and in process
CLAUDINI_LIVE=1 GEMINI_API_KEY=your-key bun test    # adds the live suite, a few US cents
bun run typecheck
```

The fixtures in `tst/fixtures` are synthetic: two macOS `say` voices over two rendered title cards. The media tests make the other formats from them, and the describe tests make a long blank video, so they need `ffmpeg` built with libmp3lame and libopus as well as `ffprobe`; the live suite also builds a longer video with libx264.
