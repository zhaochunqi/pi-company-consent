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
  "companyMatch": ["group/company-first", "group/company", "api-local/*"]
}
```

- `provider`: Pi provider id that holds the routing-group models.
- `personalModel` / `companyModel`: default model ids for the two channels.
- `companyMatch`: glob patterns over model ids (of `provider`) that mark a model as a company model (e.g. `api-local/*`, `group/company*`).
- `channelPrompt` (optional): override the one-line channel text injected into the system prompt, e.g. `{"personal": "...", "company": "..."}`. Missing or wrong-typed entries fall back to `Session channel: PERSONAL` / `Session channel: COMPANY`.

All values above other than `companyMatch`'s expanded list are the built-in defaults; `companyMatch` defaults to `["group/company-first"]`.

## Session channels

```bash
pi                              # TUI new session asks first; PERSONAL is the default
pi --personal                   # no prompt, personal only
pi --company                    # company-first, personal fallback
```

Session state is stored in the Pi session file:

- The latest channel marker wins; flags cannot upgrade unknown or existing history, but `/company` can after explicit confirmation when conversation exists.
- Resume, reload, fork and non-interactive continuation reuse the recorded channel marker without asking again; an explicit `--personal` flag still overrides it. Existing history with no marker asks once in the TUI and otherwise defaults to PERSONAL.
- `/private` downgrades a session to personal and restores its original tools; `/company` upgrades it again.
- `/model` and Ctrl+P always select the model you picked; the channel only decides the default and what is permitted without asking:
  - a COMPANY session may pick any model (company or personal) without changing the channel;
  - a PERSONAL session may pick any non-company model directly;
  - a PERSONAL session picking a company model (per `companyMatch`) asks once; approving keeps the picked model and records the session as COMPANY, declining reverts to the personal default. Non-interactive sessions cannot confirm and revert instead.
  - a new session that already has a model selected (for example `pi --model …` from a dispatcher) follows that model: a company-matching model makes it COMPANY, anything else PERSONAL, and the model is kept instead of being replaced by the channel default.
- The footer shows `PERSONAL` or `COMPANY`. User session names are left untouched; leftover marker-only names are cleared.

## System prompt channel section

On every run, `before_agent_start` sets the structured `session-channel` section of `systemPromptOptions.sections` to a single line: `Session channel: PERSONAL` or `Session channel: COMPANY` (Pi wraps it as `<session-channel>…</session-channel>` and patches only changed sections). It reads the active channel state, so `/company`, `/private`, and approved company-model selections take effect on the next run without extra bookkeeping. Use `channelPrompt` in the config to override the text for either channel; the extension never replaces the whole system prompt.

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
