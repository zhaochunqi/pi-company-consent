# pi-company-consent

Pi extension for explicit company-model authorization. Sessions default to personal models; company routing requires a flag or an interactive confirmation. A personal session can still ask one isolated question to the company model with `/ask-company`.

## Install

```bash
pi install git:github.com/zhaochunqi/pi-company-consent
```

Requires two Magpie routing groups:

- `group/personal`: personal providers only.
- `group/company-first`: company model first, personal fallback. Recommended:

```bash
magpie group add company-first \
  models=api-local/local-deepseek-flash,group/personal \
  routing=order
magpie pi group/personal
```

## Session channels

```bash
pi                              # TUI new session asks first; PERSONAL is the default
pi --personal                   # no prompt, personal only (used by rex-dispatch)
pi --company                    # company-first, personal fallback
pi --company-research=web       # company model + only web search/fetch tools
pi --company-research=local     # adds read-only file tools under the current directory
```

Session state is stored in the Pi session file:

- The latest channel marker wins; flags cannot upgrade unknown or existing history, but `/company` can after explicit confirmation when conversation exists.
- Resume, reload, fork and non-interactive continuation reuse the recorded channel marker without asking again; an explicit `--personal` flag still overrides it. Existing history with no marker asks once in the TUI and otherwise defaults to PERSONAL.
- `/private` downgrades a session to personal and restores its original tools; `/company` upgrades it again.
- In a personal session `/model` and Ctrl+P cannot switch to `group/company-first`; a company session may switch to `group/personal` and back without changing its channel.
- The footer shows `PERSONAL` or `COMPANY`. User session names are left untouched; leftover marker-only names are cleared.

Research restrictions:

- `web` allows only `mcp__parallel_search__web_search` and `mcp__parallel_search__web_fetch`.
- `local` adds `read`, `grep`, `find`, and `ls` confined to real paths below the session working directory.
- Shell, codemode, writes, and symlink escapes are blocked. If required tools are missing before the first agent request, the session downgrades to personal.

## One-shot company questions

Inside any session:

```text
/ask-company Explain Rust lifetimes
```

This calls `group/company-first` once with only the typed question. It sends no session history, startup context, working directory, skills, or tools. The answer is stored as a local custom message in the current session, does not trigger another turn, and does not change the session channel. Provider usage is recorded as `ask-company`. If the company model is unavailable, the routing group's personal fallback still applies.

The extension cannot inspect the question text for private data; pasting private content authorizes sending it.

## Test

```bash
node --test company-consent.test.ts
```

Tests use a mock Pi API and make no model or network calls.
