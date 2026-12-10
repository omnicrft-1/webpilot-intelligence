# WebPilot Intelligence

Mobile-first website intelligence MVP using Node.js, Express, Playwright Chromium and Supabase.

## Implemented
- Quick scan and same-origin deep scan, capped at 100 pages.
- Desktop/mobile viewport profiles.
- Auto-scroll and controlled one-time refresh option.
- Page metadata, headings, links, form controls and image inventory.
- Basic ad-marker detection using DOM selectors only; never clicks ads.
- Navigation timings, browser console errors and failed requests.
- Supabase email/password authentication.
- Per-user Row Level Security for scan jobs and scan events.
- Persistent scan history in Supabase Postgres.
- Private screenshot storage in Supabase Storage with expiring signed links.
- Per-account limit of two concurrent scans.

## Run locally
Requires Node.js 20+ and Playwright Chromium.

```bash
cp .env.example .env
npm install
npx playwright install chromium
npm start
```

Open http://localhost:3000. Set the Supabase project URL and publishable key in `.env`.

## Docker
```bash
docker build -t webpilot-intelligence .
docker run --rm -p 3000:3000 --env-file .env webpilot-intelligence
```

## Autonomous AI (V1)

Deep scans use the autonomous planner to choose up to two useful same-origin links per inspected page. Backend policy validates every candidate before navigation. If no AI provider is configured or all providers fail, deterministic same-origin selection is used.

Configure provider secrets only in the Render Environment dashboard (or local `.env`): `AI_PROVIDER_ORDER`, `GEMINI_API_KEY`, `GEMINI_MODEL`, `OPENAI_COMPAT_API_KEY`, `OPENAI_COMPAT_BASE_URL`, `OPENAI_COMPAT_MODEL`, and `AI_TIMEOUT_MS`. The default Gemini model is `gemini-2.5-flash`. The OpenAI-compatible adapter requires a compatible `/chat/completions` endpoint. Never commit secrets or send them to the browser.

Authenticated provider status: `GET /api/ai/status`.

Allowed autonomous actions are same-origin navigation, scrolling, DOM inspection and performance/error collection. Ad clicks, form submission, login, purchases, account changes, downloads/uploads, CAPTCHA/paywall bypass and destructive actions are blocked by policy.

## API
- `GET /api/health` — public service health.
- `POST /api/scan` — authenticated scan creation.
- `GET /api/jobs` — authenticated user's scan history.
- `GET /api/jobs/:id` — authenticated scan report and temporary screenshot links.

Send the Supabase access token as `Authorization: Bearer <access_token>`.

## Data and security
The database uses RLS so authenticated users can access only their own scan jobs, events and screenshot objects. The publishable key is intended for client use; never put a Supabase service-role key in the browser or repository.

Use only on websites you own or are authorized to assess. The scanner does not click advertisements, submit forms, attempt logins, bypass CAPTCHAs/paywalls or perform destructive actions.

The URL/DNS checks are an initial SSRF safeguard, not a complete production security boundary. Before unrestricted public production, add network-level egress restrictions and DNS-rebinding-resistant connection pinning, stronger abuse controls, browser worker isolation, durable queueing and operational monitoring. Render's free service may sleep when idle and has limited resources; large deep scans may need a paid worker tier, which must not be enabled without explicit cost approval.

## Architecture
- GitHub: source of truth and auto-deploy trigger.
- Render: Node.js + Playwright API and dashboard host.
- Supabase: authentication, Postgres scan history and private screenshot storage.
- Cloudflare, Netlify, Zapier and Make remain optional integrations; no duplicate production stack is required for this MVP.
