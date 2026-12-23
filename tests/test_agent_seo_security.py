"""Regression tests for agent governance, SEO, GEO, and security hardening.

These tests assert that the repository is agent-ready and that the static
build never leaks secrets or build artefacts into _site/.
"""

from __future__ import annotations

import json
import subprocess
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
SITE = ROOT / "_site"
HEADERS = ROOT / "_headers"
SITEMAP = ROOT / "sitemap.xml"
INDEX_HTML = ROOT / "index.html"


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------

@pytest.fixture(scope="session", autouse=True)
def _build_site() -> None:
    """Build _site/ once before the session so build output can be audited."""
    result = subprocess.run(
        [sys.executable, "scripts/build_pages.py"],
        cwd=ROOT,
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0, f"build_pages.py failed:\n{result.stderr}"


# ---------------------------------------------------------------------------
# Governance files exist & are non-empty
# ---------------------------------------------------------------------------

GOVERNANCE_FILES = [
    ".github/CODEOWNERS",
    "AGENTS.md",
    "CONTRIBUTING.md",
    "SECURITY.md",
    "llms.txt",
    "llms-full.txt",
    ".well-known/security.txt",
    ".well-known/agent.json",
]


@pytest.mark.parametrize("rel_path", GOVERNANCE_FILES)
def test_governance_file_exists_and_non_empty(rel_path: str) -> None:
    p = ROOT / rel_path
    assert p.exists(), f"Missing governance file: {rel_path}"
    assert p.read_text(encoding="utf-8").strip(), f"Empty governance file: {rel_path}"


def test_codeowners_sole_owner() -> None:
    """CODEOWNERS must designate * @ongunakaycom."""
    text = (ROOT / ".github/CODEOWNERS").read_text(encoding="utf-8")
    assert "* @ongunakaycom" in text.splitlines()[1] or any(
        line.strip() == "* @ongunakaycom" for line in text.splitlines()
    ), "CODEOWNERS must assign * @ongunakaycom"


# ---------------------------------------------------------------------------
# _site/ staging & no leakage
# ---------------------------------------------------------------------------

SITE_EXPECTED = [
    "index.html",
    "terms.html",
    "llms.txt",
    "llms-full.txt",
    "robots.txt",
    "sitemap.xml",
    "_headers",
    "_redirects",
    ".well-known/security.txt",
    ".well-known/agent.json",
    "images/logo.jpg",
]


def test_site_stages_seo_geo_agent_files() -> None:
    for rel in SITE_EXPECTED:
        p = SITE / rel
        assert p.exists(), f"Missing from _site/: {rel}"


def test_site_leaks_no_secrets_or_artefacts() -> None:
    """_site/ must contain zero .db, .py, .env, .log, or templates/ files."""
    leaked: list[Path] = []
    for pattern in ("*.db", "*.py", ".env*", "*.log"):
        leaked.extend(SITE.rglob(pattern))
    leaked_templates = [p for p in SITE.rglob("*") if "templates" in p.parts]
    assert not leaked, f"_site/ leaked disallowed files: {[str(p) for p in leaked]}"
    assert not leaked_templates, f"_site/ leaked templates/: {leaked_templates}"


# ---------------------------------------------------------------------------
# _headers X-Robots-Tag scoping
# ---------------------------------------------------------------------------

def _route_block(text: str, route: str) -> str:
    """Return the header block immediately following a route line."""
    marker = "\n" + route + "\n"
    idx = text.index(marker)
    after = text[idx + len(marker):]
    return after.split("\n\n", 1)[0]


def test_headers_noindex_not_on_root() -> None:
    text = HEADERS.read_text(encoding="utf-8")
    marker = "\n/\n"
    idx = text.index(marker)
    block = text[idx + len(marker):].split("\n\n", 1)[0]
    assert "noindex" not in block, "/ must not be noindex"


def test_headers_noindex_on_workspace_auth_api() -> None:
    text = HEADERS.read_text(encoding="utf-8")
    for route in ("/dashboard*", "/login*", "/register*", "/api*"):
        assert route in text, f"Missing _headers route block: {route}"
        block = _route_block(text, route)
        assert "noindex" in block, f"{route} must carry noindex"
        assert "nofollow" in block, f"{route} must carry nofollow"


def test_headers_no_store_on_api() -> None:
    text = HEADERS.read_text(encoding="utf-8")
    block = _route_block(text, "/api*")
    assert "no-store" in block, "/api* must carry Cache-Control: no-store"


# ---------------------------------------------------------------------------
# sitemap.xml: valid XML, canonical public URLs only
# ---------------------------------------------------------------------------

def test_sitemap_valid_xml() -> None:
    text = SITEMAP.read_text(encoding="utf-8")
    assert "<urlset" in text and "</urlset>" in text, "sitemap.xml must be valid urlset XML"
    ET.fromstring(text)


def test_sitemap_only_canonical_public_urls() -> None:
    text = SITEMAP.read_text(encoding="utf-8")
    root = ET.fromstring(text)
    ns = {"s": "http://www.sitemaps.org/schemas/sitemap/0.9"}
    locs = [el.text for el in root.findall("s:url/s:loc", ns)]
    assert locs, "sitemap.xml must contain at least one URL"
    canonical_public = {
        "https://msv-signal-validator.pages.dev/",
        "https://msv-signal-validator.pages.dev/terms",
        "https://msv-signal-validator.pages.dev/llms.txt",
        "https://msv-signal-validator.pages.dev/llms-full.txt",
    }
    for loc in locs:
        assert loc in canonical_public, f"Non-canonical/noindex URL in sitemap: {loc}"
        assert "/api/" not in loc and "/dashboard" not in loc and "/login" not in loc


# ---------------------------------------------------------------------------
# JSON-LD in index.html parses
# ---------------------------------------------------------------------------

def test_index_jsonld_parses() -> None:
    text = INDEX_HTML.read_text(encoding="utf-8")
    import re

    blocks = re.findall(
        r'<script type=["\']application/ld\+json["\'][^>]*>(.*?)</script>',
        text,
        re.S | re.I,
    )
    assert blocks, "index.html must contain JSON-LD"
    for block in blocks:
        json.loads(block)  # raises if malformed


def test_index_has_alternate_llms_link() -> None:
    text = INDEX_HTML.read_text(encoding="utf-8")
    assert 'rel="alternate"' in text and 'href="/llms.txt"' in text, (
        'index.html must link /llms.txt as alternate markdown'
    )
    assert 'application/ld+json' in text, "index.html must contain JSON-LD"


def test_index_has_canonical_and_og() -> None:
    text = INDEX_HTML.read_text(encoding="utf-8")
    assert '<link rel="canonical" href="https://msv-signal-validator.pages.dev/">' in text
    assert 'og:title' in text and 'og:description' in text
    assert 'twitter:card' in text
