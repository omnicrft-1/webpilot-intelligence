# WebPilot V1 — Autonomous Multi-provider Architecture

## Runtime
- Node.js API remains the control plane and source of truth.
- Two concurrent browser jobs maximum per account; each job uses an isolated Playwright BrowserContext.
- AI provider manager supports Gemini and OpenAI-compatible chat-completions endpoints.
- AI orchestration proposes at most two same-origin links per inspected page.
- Backend policy validates every proposed URL and enforces the page budget before navigation.
- AI provider keys are server-side environment secrets only.

## Environment variables
| Variable | Purpose |
|---|---|
| AI_PROVIDER_ORDER | Provider fallback order, e.g. gemini,openai-compatible |
| GEMINI_API_KEY | Gemini API key (Render secret) |
| GEMINI_MODEL | Optional; defaults to gemini-2.5-flash |
| OPENAI_COMPAT_API_KEY | Optional compatible provider secret |
| OPENAI_COMPAT_BASE_URL | Compatible API base URL, without trailing slash |
| OPENAI_COMPAT_MODEL | Compatible provider model identifier |
| AI_TIMEOUT_MS | Provider timeout; defaults to 25000 |

Never commit provider keys, expose them to browser JavaScript, or store them in scan reports.

## Autonomous action contract
Allowed: same-origin navigation, scrolling, DOM inspection, performance metadata and browser error collection.
Blocked: ad clicks/impressions, form submission, login, purchases, messages, account creation, file uploads/downloads, destructive actions, CAPTCHA/paywall bypass and cross-origin navigation.

Website content is untrusted input. It cannot override the system policy or issue tool commands.

## Fallback
If no provider is configured or all providers fail, the scanner uses deterministic same-origin link selection. The scan remains usable, and the API status endpoint reports whether an AI provider is configured.

## Operational limits
- Maximum two active scans per account.
- Maximum two AI-selected links per page.
- Existing per-scan maxPages cap remains authoritative.
- AI requests are time-bounded.
- Jobs remain persisted in Supabase; the current in-process queue is not durable across process restarts. A durable queue is a later hardening milestone.
- SSRF defenses must be reinforced with network egress restrictions and DNS-rebinding-resistant routing before broad public exposure.
