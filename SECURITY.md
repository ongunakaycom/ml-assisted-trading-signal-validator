# Security Policy

## Supported Versions

Only the latest deployment from the `main` branch is actively supported with security updates.

| Branch / Version | Supported |
| :--- | :--- |
| `main` (production) | Yes |
| Older commits / snapshots | No |

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

Instead, report them privately using **GitHub Private Vulnerability Reporting** under the repository's **Security** tab (`Security` → `Advisories` → `Report a vulnerability`).

Please include:
- A clear description of the issue and potential impact
- Steps to reproduce or a minimal proof of concept
- Affected endpoints, scripts, or files (e.g., Cloudflare Pages Functions, `/api/telemetry` auth proxy, or static build scripts)

You can expect an initial acknowledgment within 72 hours.

## Security Hygiene

- No API keys, exchange credentials, or private tokens are stored in this repository.
- All telemetry proxy routes require authenticated admin sessions.
