# pi-extensions

Personal [pi](https://github.com/badlogic/pi-mono) extensions, distributed as a pi package.

## Install

On any machine:

```bash
pi install git:github.com/Haxi52/pi-extensions
```

Update:

```bash
pi update --extensions
```

Remove:

```bash
pi remove git:github.com/Haxi52/pi-extensions
```

## Extensions

### bg-notify

Background tasks with agent notification. Long-running work (builds, downloads, test suites, docker/CI jobs) starts with `bash { command, background: true }` and returns immediately; when the process exits, the agent receives a message and continues, so it never has to poll. The extension overrides the built-in `bash` tool: foreground calls proxy to the original implementation, background calls detach.

- `bash { command, timeout?, background? }` — run a command; `background: true` returns a task id immediately
- `bg list` — tasks and statuses
- `bg log { id, lines? }` — tail a task's log
- `bg kill { id }` — stop a task (no notification)
- `/bg` — human-facing task list; running tasks show in the footer; desktop notification (OSC 777) on finish
- Tasks and logs persist in `~/.pi/agent/tmp/bg` for 7 days, so `bg list` / `bg log` still reach tasks from earlier sessions; a process still running from a previous session is watched until it exits (no exit code). `kill` sends SIGTERM to the process group, SIGKILL after 5s

### web-search

Web search and page reading. Primary engine: a private [SearXNG](https://docs.searxng.org/) instance via its JSON API; fallback: DuckDuckGo's JS-free HTML endpoint (`html.duckduckgo.com/html/`). No API key, no quota, no SDK. DDG's `uddg=` redirect wrappers are unwrapped to the real target URL and pages are flattened to readable text (scripts/styles/comments dropped, entities decoded).

**Engine order:** SearXNG → DuckDuckGo. SearXNG is only used when the `SEARXNG_URL` environment variable is set (e.g. `SEARXNG_URL=http://192.168.1.42:8080`); with it unset the tool is DDG-only, exactly as before. Each engine failure is retried on the next engine, and the failed engine goes on a 10-minute cooldown; error messages name every engine's failure.

- `web_search { query, limit? }` — web search, returns numbered title / URL / snippet results (default 8, max 20)
- `web_fetch { url }` — GET a URL and return its text, truncated to pi's 50KB / 2000 line limits
- `/websearch <query>` — human-facing search, top 5 results in a notification

SearXNG responses are checked for `unresponsive_engines`: when upstream engines did not answer (CAPTCHA, rate limit, …) the results still come back, but the output ends with `engines not answered: google (Suspended: CAPTCHA), …` and names the serving engine, so coverage gaps are visible instead of silent.

Requests send a desktop browser User-Agent, follow redirects, and time out after 20s (30s for `web_fetch`). If the search rate-limits (a challenge page with no results), the tool reports it instead of returning junk. Cancelled agent turns abort in-flight requests via `ctx.signal`.

### rosemary

Provider for the model router under `~/launch` (`router.py`), with thinking levels.

pi's built-in `llama.cpp` provider speaks to the same router but reads `/props` only for
models that are already loaded, and maps Qwen thinking to a boolean: a cold router model is
cached with thinking off, and a warm one offers only `off` and `medium`. This provider asks
`GET /props?model=<id>&autoload=false`, which the router answers for cold presets too, and
sends OpenAI's `reasoning_effort` per request, so `/thinking` offers
`off · low · medium · high · xhigh`. A model's own chat template prunes the list once the
model is loaded and its real template is read.

- Models appear in `/model` as `rosemary/<router id>`; the provider is listed as **Rosemary**.
- No `/login` needed for the local listener: the default is `http://127.0.0.1:8088`.
  `ROSEMARY_BASE_URL` and `ROSEMARY_API_KEY` point elsewhere, or `/login rosemary` stores them.
- The catalog persists in `models-store.json`, so models are listed before the first refresh;
  opening `/model` refreshes it. Sidecar entries (`ComfyUI`) are not listed as chat models.
- A reasoning budget maps to the router's `thinking_budget_tokens` cap.

Checked on `rosemary`: 10 router models listed with all five levels, `--thinking off|low|high`
produced no thinking / thinking / thinking on `Qwen3.8-UD-IQ4_XS-g012-512k` (Strata 0.1.63).
The accepted effort names are the router's: an unknown one comes back as
`unknown reasoning effort '<x>': use none, low, medium or high`.

### pi-subagent

Fork of [earendil-works/pi-subagent](https://github.com/earendil-works/pi-subagent) with one behavior change: when a subagent finishes or fails, its final response is injected into the parent conversation (new turn when idle, steer when busy), so the agent never has to block on `subagent wait`. The bundled skill tells the model to spawn and move on. Everything else — `subagent` CLI, tmux sessions, lifecycle, `/subagent` command — is upstream unchanged.

## Development

Pure parsing/flattening logic is covered by node:test:

```bash
npm test
```

Try a single extension without installing:

```bash
pi -e ./extensions/web-search.ts
```
