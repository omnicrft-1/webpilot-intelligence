# WebPilot Intelligence

A mobile-first website intelligence MVP built with Node.js, Express and Playwright Chromium.

## MVP features
- Quick scan and same-origin deep scan, capped at 100 pages.
- Desktop and mobile viewport analysis.
- Optional auto-scroll and screenshot capture.
- Page title, description, language, headings, links, controls and image inventory.
- Basic advertisement-marker detection using DOM selectors only.
- Navigation timing, console errors and failed-request collection.
- Optional one-time refresh of the first page.
- HTTP/HTTPS URL validation with initial blocking of localhost and non-public DNS results.

## Run locally
Requires Node.js 20+ and the Playwright Chromium runtime.

```bash
npm install
npx playwright install chromium
npm start
```

Open http://localhost:3000.

## Docker
```bash
docker build -t webpilot-intelligence .
docker run --rm -p 3000:3000 webpilot-intelligence
```

## API
- GET /api/health
- POST /api/scan with JSON such as {"url":"https://example.com","mode":"quick","device":"desktop","maxPages":1}
- GET /api/jobs
- GET /api/jobs/:id

Jobs currently live in process memory and are lost when the server restarts. Supabase persistence, authentication, durable screenshots and a background queue are later integration tasks.

## Safe scope and production hardening
Use only on websites you own or are authorized to assess. The scanner does not click advertisements, submit forms, attempt logins, bypass CAPTCHAs/paywalls or perform destructive actions.

The URL validation is an initial SSRF safeguard, not a complete production security boundary. Before public production use, add authenticated access, per-user quotas, strict outbound network egress rules, DNS-rebinding-resistant connection controls, isolated browser workers, response-size limits and persistent job storage. Validate these controls with security testing before exposing the scanner publicly.

## Architecture
GitHub stores source code. Render is the intended Node/Playwright runtime. Supabase is the intended persistent database. Netlify can host a separately built static frontend; this MVP currently serves the dashboard directly from Express.
