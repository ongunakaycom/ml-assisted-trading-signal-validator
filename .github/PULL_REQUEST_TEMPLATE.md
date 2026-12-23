## Summary

Briefly describe the change and its motivation.

---

## Verification Checklist

- [ ] `python -m compileall -q app.py scripts` passed locally
- [ ] `pytest -q` passed locally
- [ ] `python scripts/build_pages.py` passed locally; `_site/` audited
- [ ] `_site/` contains zero `.db`, `.py`, `.env`, `.log`, or `templates/` files
- [ ] Zero FOUC dark-mode check (no layout shift on theme restore)
- [ ] SEO/GEO assets present in `_site/`: `robots.txt`, `sitemap.xml`, `llms.txt`, `llms-full.txt`, `.well-known/security.txt`, `.well-known/agent.json`
- [ ] `_headers` security headers unchanged (`X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store` on `/api/*`)
- [ ] No secrets committed (`data/*.db`, `.env*`, `*client_secret*.json`, HMAC tokens, D1 IDs, user PII)

---

## Security / SEO / GEO Impact

| Area | Impacted? | Notes |
|------|-----------|-------|
| Security headers / CSP | ☐ | |
| `X-Robots-Tag` scoping | ☐ | public `index,follow` vs workspace/auth `noindex` |
| `Cache-Control: no-store` on `/api/*` | ☐ | |
| `sitemap.xml` / `robots.txt` | ☐ | only indexable public URLs in sitemap |
| `llms.txt` / `llms-full.txt` / `.well-known/agent.json` | ☐ | |
| Auth / session / role gating | ☐ | HttpOnly cookie sessions, no localStorage tokens |

---

## Governance

- Branch created from `origin/main`: yes ☐ / no ☐
- PR targets `main`: yes ☐ / no ☐
- Only `@ongunakaycom` will merge: yes ☐ / no ☐
- All CI checks green before merge: yes ☐ / no ☐
