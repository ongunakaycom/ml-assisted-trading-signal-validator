"""Build clean static output directory (_site/) for Cloudflare Pages."""
from __future__ import annotations

import json
import re
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "_site"

HTML_PAGES = (
    "index.html",
    "login.html",
    "register.html",
    "code.html",
    "dashboard.html",
    "trades.html",
    "open-trades.html",
    "performance.html",
    "ml-analysis.html",
    "symbols.html",
    "terms.html",
    "settings.html",
)

ROOT_ASSETS = (
    "_headers",
    "_redirects",
    "robots.txt",
    "sitemap.xml",
    "llms.txt",
    "llms-full.txt",
)

WELL_KNOWN_ASSETS = (
    "security.txt",
    "agent.json",
)

TITLE_RE = re.compile(r"<title[^>]*>(.*?)</title>", re.S | re.I)
DESC_RE = re.compile(r'<meta[^>]+name=["\']description["\'][^>]*content=["\']([^"\']*)["\']', re.I)
OG_TITLE_RE = re.compile(r'<meta[^>]+property=["\']og:title["\'][^>]*content=["\']([^"\']*)["\']', re.I)
LD_JSON_RE = re.compile(
    r'<script type=["\']application/ld\+json["\'][^>]*>(.*?)</script>', re.S | re.I
)


def _assert_seo() -> None:
    """Assert every published page carries valid, complete SEO metadata."""
    for page in HTML_PAGES:
        out = OUT / page
        if not out.exists():
            raise FileNotFoundError(f"Missing published page: {out}")
        text = out.read_text(encoding="utf-8")

        title_m = TITLE_RE.search(text)
        assert title_m and title_m.group(1).strip(), f"{page}: missing non-empty <title>"

        desc_m = DESC_RE.search(text)
        assert desc_m and desc_m.group(1).strip(), f"{page}: missing non-empty <meta name=description>"

        og_m = OG_TITLE_RE.search(text)
        assert og_m and og_m.group(1).strip(), f"{page}: missing non-empty og:title"

        for block in LD_JSON_RE.findall(text):
            json.loads(block)  # raises if malformed — malformed JSON-LD must never ship

    for asset in ("robots.txt", "sitemap.xml", "llms.txt", "llms-full.txt"):
        asset_out = OUT / asset
        assert asset_out.exists(), f"Missing published asset: {asset_out}"
        assert asset_out.read_text(encoding="utf-8").strip(), f"Empty published asset: {asset_out}"

    for asset in WELL_KNOWN_ASSETS:
        asset_out = OUT / ".well-known" / asset
        assert asset_out.exists(), f"Missing published asset: {asset_out}"
        assert asset_out.read_text(encoding="utf-8").strip(), f"Empty published asset: {asset_out}"

    sitemap_text = (OUT / "sitemap.xml").read_text(encoding="utf-8")
    assert "<urlset" in sitemap_text and "</urlset>" in sitemap_text, "sitemap.xml is not valid XML"

# Brand asset that must ship with every build (see Step 1).
IMAGES_DIR = ROOT / "images"
BRAND_LOGO = IMAGES_DIR / "logo.jpg"


def _ignore_static(_src: str, names: list[str]) -> set[str]:
    ignored = set()
    for name in names:
        if name == "__pycache__" or name.endswith((".pyc", ".pyo", ".db", ".log", ".py")):
            ignored.add(name)
    return ignored


def build() -> None:
    if OUT.exists():
        shutil.rmtree(OUT)
    OUT.mkdir(parents=True, exist_ok=True)

    for page in HTML_PAGES:
        src = ROOT / page
        if not src.exists():
            raise FileNotFoundError(f"Missing required HTML page: {src}")
        shutil.copy2(src, OUT / page)

    for asset in ROOT_ASSETS:
        src = ROOT / asset
        if not src.exists():
            raise FileNotFoundError(f"Missing required root asset: {src}")
        shutil.copy2(src, OUT / asset)

    static_src = ROOT / "static"
    if not static_src.is_dir():
        raise FileNotFoundError(f"Missing static directory: {static_src}")
    shutil.copytree(static_src, OUT / "static", ignore=_ignore_static)

    # Brand images (logo, favicons, social/og images) must be published.
    if not IMAGES_DIR.is_dir():
        raise FileNotFoundError(f"Missing images directory: {IMAGES_DIR}")
    if not BRAND_LOGO.exists():
        raise FileNotFoundError(f"Missing brand logo: {BRAND_LOGO}")
    shutil.copytree(IMAGES_DIR, OUT / "images")

    # Post-build assertion: the brand logo must exist in the published output.
    logo_out = OUT / "images" / "logo.jpg"
    if not logo_out.exists():
        raise FileNotFoundError(f"Brand logo missing from build output: {logo_out}")

    # Publish .well-known assets (RFC 9116 security.txt + agent descriptor).
    well_known_src = ROOT / ".well-known"
    if not well_known_src.is_dir():
        raise FileNotFoundError(f"Missing .well-known directory: {well_known_src}")
    (OUT / ".well-known").mkdir(parents=True, exist_ok=True)
    for asset in WELL_KNOWN_ASSETS:
        src = well_known_src / asset
        if not src.exists():
            raise FileNotFoundError(f"Missing .well-known asset: {src}")
        shutil.copy2(src, OUT / ".well-known" / asset)

    _assert_seo()

    print(f"Built Cloudflare Pages output at {OUT}")


if __name__ == "__main__":
    build()
