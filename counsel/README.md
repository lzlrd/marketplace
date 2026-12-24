# counsel

A reviewer for Claude's work mid-task in [Claude Code](https://github.com/anthropics/claude-code).
It replaces the built-in Advisor, which
[turns off on 5 January 2027](https://code.claude.com/docs/en/advisor) for subscriptions and the
Claude Console. The reviewer can be a Claude model, a GPT model through Codex, or a model that
Antigravity offers. Claude is told to ask it once it has looked around, when it gets stuck, and
before it calls long work done. You can ask it yourself.

```
Claude: mcp__counsel__ask { question: "I plan to key the cache by path. Anything wrong with that?" }
        │  the whole conversation goes with the question
        ▼
   reviewer   ── the session's own model, read from its prompt cache
        │        or the one you chose, sent the conversation as a quoted transcript
        │  fails, stalls or says nothing?  →  the fallback model, always a Claude one
        ▼
   advice     ── a normal tool result, with the model, tokens, estimated cost and time
        │
        ▼
Claude: acts on it, or says why not
```

## Install

```sh
/plugin marketplace add lzlrd/marketplace
/plugin install counsel@lzlrd
```

Restart the session, then run `/counsel` to choose the reviewer. Until you do, the session's own
model reviews.

The installer warns that a hook may approve or rewrite tool calls. That hook answers Counsel's own
`ask` tool, and no other.

## Choosing the Reviewer

`/counsel` asks who should review, then which model. The models are fetched when you run it:

| Reviewer | Where the list comes from | What it needs |
| --- | --- | --- |
| Claude | Anthropic's models API. The dialog shows the newest of each line, and older ones can be typed. A session not signed in to Anthropic gets the aliases (`opus`, `sonnet`) | Nothing more |
| Codex | `codex debug models` | [Codex](https://developers.openai.com/codex/cli), signed in with `codex login` |
| Antigravity | `agy models` | [Antigravity's CLI](https://antigravity.google/docs/cli), signed in. macOS or Linux |

`session`, first in the Claude list, is the model the session itself runs on.

The choice lasts across sessions. It holds until the `model` setting changes, so whichever you set
last wins. To use another reviewer for one session, start it with the setting:

```sh
claude --settings '{"pluginConfigs":{"counsel@lzlrd":{"options":{"model":"opus"}}}}'
```

## Invocation

Claude asks by itself on work that changes more than one file or takes more than a few steps. When
it asks is still its own choice. In one trial run each on a small task, Haiku 5.5, Opus 5.5 and
Opus 5.6 asked before the first edit and again after saving. You have one command:

| Command | What it does |
| --- | --- |
| `/counsel` | Opens the two dialogs. Where there is nobody to ask, as in `claude -p`, it prints the status. |
| `/counsel claude`, `codex` or `agy` | Goes straight to that provider's models. |
| `/counsel <model>` | Sets a Claude model. `codex/<model>` and `agy/<model>` set the others. An unknown name is refused, with the list. |
| `/counsel off`, `/counsel on` | Stops the reviews in every session, or starts them again. |
| `/counsel status` | Shows the reviewer and settings, and the asks, tokens and estimated cost so far. |
| `/counsel ask <question>` | Asks the reviewer now. Claude sees the answer too. |

## What Leaves Your Computer

Each ask sends the conversation to the reviewer: your messages, Claude's, and the files and command
output in them. A Claude reviewer gets it through the session's own sign-in. Codex sends it to
OpenAI and Antigravity to Google, under your account with each. Neither is used unless you choose
it.

Both run without your MCP servers, plugins and rules, with their tools switched off, from a folder
that holds nothing but the plugin's own files. There are two exceptions on the Codex side: it still
reads your global `AGENTS.md`, and [its tools have not been confirmed off](#limits). Neither
program saves the review in its history on your computer. Antigravity would, so it runs with a
temporary profile folder that is deleted afterwards.

If your settings or your organisation's set `availableModels`, only Claude can review, because the
other two would get round that list.

## What Changed From the Advisor

| Built-in Advisor | Counsel |
| --- | --- |
| Claude models only, and only certain pairs: a reviewer weaker than the session's model is refused | Any Claude model your account can use, Codex or Antigravity. A weaker reviewer is allowed, though its advice is less likely to help |
| Re-reads the full conversation uncached on every call | Reads the session's prompt cache when the reviewer is the session's model. Another model gets the messages only, without the system prompt and tool definitions |
| Runs in every subagent | Main conversation only, unless you allow subagents |
| Advice can come back encrypted, so you can't read it | Plain text in the tool result and the transcript |
| Cost shown only in the session totals | Every reply ends with its model, tokens, cache share, time and, for Claude, estimated cost |
| No setting to cap calls or output | A limit on asks per session, and settings for effort, output length and waiting time |
| A rate limit, timeout or overload means no advice, and a stalled call can end the turn | One automatic try on the fallback model, then an error that tells Claude to carry on |
| A server-side tool. Renaming the session during a call can break the conversation for good | An ordinary tool call and result |
| You ask for a review by telling Claude to | The same, or `/counsel ask <question>` without a turn of Claude's |

Two things are missing. A Claude reviewer that declines shows as an ordinary reply or a failure,
because the plugin isn't told which it was. On some plans Fable is billed to usage credits, and
Counsel doesn't ask before using it.

## Settings

They are rows in `/config`, and live under `pluginConfigs["counsel@lzlrd"].options` in your user
`settings.json`.

| Option | Default | Meaning |
| --- | --- | --- |
| `model` | `session` | The reviewer, if you would rather set it here than with `/counsel`: `session`, an alias, a full model id, `codex/<model>` or `agy/<model>`. The name isn't checked until the first ask. |
| `fallback_model` | `opus` | The Claude model asked when the first reviewer fails. `none` turns it off. |
| `effort` | `high` | How hard the reviewer thinks. A cached review runs at the session's effort instead. A Codex or Antigravity model without this level gets its nearest one. |
| `max_output_tokens` | `32000` | The most one Claude reply may use, thinking included. The others set their own. |
| `timeout_seconds` | `300` | How long to wait for each model. |
| `max_asks` | `10` | How often Claude may ask per session. `0` removes the limit. Your own asks count towards it but are never refused. |
| `subagents` | `false` | Lets subagents ask too. |

## Cost

`session` is the cheapest Claude reviewer: it rereads what the session has already cached, at the
cache-read price. Any other pays full input price for the transcript every time. Nothing is cached
for it, because asks are usually further apart than the five minutes a cache entry lives, and
writing one costs extra.

The cost shown is Claude Code's own estimate. It is the change in the session total during the ask,
so work running at the same moment is counted in it.

A Codex or Antigravity review counts against that account's limits. Counsel shows its tokens and no
cost, and it never appears in `/usage`.

## Moving From the Advisor

1. Install the plugin.
2. Run `/advisor off`, or delete `advisorModel` from your settings. With both on, Claude has two
   reviewers.
3. To keep the same reviewer, choose its model with `/counsel`.

## Limits

- The reviewer has no tools. It sees what the conversation holds, not files Claude hasn't opened.
- Codex has not been run live. Its route follows the source of Codex 0.180.0 and is tested with
  recorded output only, so whether its tools are really off is unconfirmed. Before you rely on it,
  run `/counsel ask` and have it read out a file it was never shown. It should not be able to.
- Antigravity was tested with version 1.5.17 on macOS, where the sign-in is in the keychain. A
  sign-in kept in a file, or a Gemini API key, may not reach the temporary profile.
- Claude's private reasoning is not sent to another model.
- A transcript is capped at about 350,000 tokens for Claude, plus the newest images, and at 800,000
  characters for the others, without images. Past that the first message and the newest work are
  kept, and a line says how much was left out.
- A cached review needs a request to continue. Straight after `/resume` there is none, so the same
  model gets a transcript instead.
- With the defaults, a session already on Opus has the same model as its fallback, so a second try
  may hit the same outage. Set `fallback_model` to another model there.
- PDF attachments are left out of transcripts and marked as such.
- The totals in `/counsel status` reset when Claude Code restarts or a setting changes.

## Requirements

Claude Code 2.1.352 or later, the oldest version it has been run on.

## Structure

```
counsel/
├── .claude-plugin/
│   └── plugin.json       # the manifest and its settings
├── hooks/
│   ├── hooks.json        # names the module
│   ├── register.ts       # the tool, the command, the reviewer's prompts and the fallbacks
│   ├── reviewers.ts      # the live model lists, and how Codex and Antigravity are asked
│   ├── setup.ts          # the dialogs and the saved choice
│   └── transcript.ts     # turns the conversation into a quoted transcript
├── reviewer/             # the folder Codex and Antigravity run in
│   ├── .agents/agents/
│   │   └── counsel-reviewer.md   # the Antigravity agent, which has no tools
│   └── agy.sh            # runs Antigravity with a temporary profile and deletes it
└── tst/
    ├── agy.sh            # the profile is deleted however the run ends
    └── counsel.test.ts   # every route, failure and limit, with stubbed models and programs
```

## Tests

```sh
claude plugin validate counsel
claude plugin test counsel
sh counsel/tst/agy.sh
```

Run them from the repository root.
