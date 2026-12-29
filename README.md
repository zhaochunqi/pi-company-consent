# pi-company-consent

Pi extension for explicit company-model authorization. Sessions default to personal models; company routing requires a flag or an interactive confirmation. A personal session can still ask one isolated question to the company model with `/ask-company`.

## Install

```bash
pi install git:github.com/zhaochunqi/pi-company-consent
```

Requires two Magpie routing groups (or point the config at your own ids):

- `group/personal`: personal providers only.
- `group/company-first`: company model first, personal fallback. Recommended:

```bash
magpie group add company-first \
  models=api-local/local-deepseek-flash,group/personal \
  routing=order
magpie pi group/personal
```

## Configuration

The extension reads optional JSON from `PI_COMPANY_CONSENT_CONFIG`, else `<agent-dir>/company-consent.json` (`<agent-dir>` is `PI_CODING_AGENT_DIR` or `~/.pi/agent`). Missing fields keep the defaults:

```json
{
  "provider": "magpie",
  "personalModel": "group/personal",
  "companyModel": "group/company-first",
  "companyMatch": ["group/company-first", "group/company", "api-local/*"],
  "research": {
    "web": ["mcp__parallel_search__web_search", "mcp__parallel_search__web_fetch"],
    "local": ["read", "grep", "find", "ls"]
  }
}
```

- `provider`: Pi provider id that holds the routing-group models.
- `personalModel` / `companyModel`: default model ids for the two channels.
- `companyMatch`: glob patterns over model ids (of `provider`) that mark a model as a company model (e.g. `api-local/*`, `group/company*`).
- `research.web` / `research.local`: tool names allowed in each research mode.

All values above other than `companyMatch`'s expanded list are the built-in defaults; `companyMatch` defaults to `["group/company-first"]`.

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
- `/model` and Ctrl+P always select the model you picked; the channel only decides the default and what is permitted without asking:
  - a COMPANY session may pick any model (company or personal) without changing the channel;
  - a PERSONAL session may pick any non-company model directly;
  - a PERSONAL session picking a company model (per `companyMatch`) asks once; approving keeps the picked model and records the session as COMPANY, declining reverts to the personal default. Non-interactive sessions cannot confirm and revert instead.
- The footer shows `PERSONAL` or `COMPANY`. User session names are left untouched; leftover marker-only names are cleared.

Research restrictions:

- `web` allows only the tools in `research.web` (default `mcp__parallel_search__web_search` and `mcp__parallel_search__web_fetch`).
- `local` adds the tools in `research.local` (default `read`, `grep`, `find`, `ls`) confined to real paths below the session working directory.
- Shell, codemode, writes, and symlink escapes are blocked. If required tools are missing before the first agent request, the session downgrades to personal.

## One-shot company questions

Inside any session:

```text
/ask-company Explain Rust lifetimes
```

This calls the company model (`companyModel`) once with only the typed question. It sends no session history, startup context, working directory, skills, or tools. The answer is stored as a local custom message in the current session, does not trigger another turn, and does not change the session channel. Provider usage is recorded as `ask-company`. If the company model is unavailable, the routing group's personal fallback still applies.

The extension cannot inspect the question text for private data; pasting private content authorizes sending it.

## Test

```bash
node --test company-consent.test.ts
```

Tests use a mock Pi API and make no model or network calls.
