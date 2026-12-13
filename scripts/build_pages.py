"""Build clean static output directory (_site/) for Cloudflare Pages."""
from __future__ import annotations

import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "_site"

HTML_PAGES = (
    "index.html",
    "login.html",
    "register.html",
    "dashboard.html",
    "trades.html",
    "open-trades.html",
    "signals.html",
    "performance.html",
    "symbols.html",
    "blacklist.html",
    "terms.html",
)

ROOT_ASSETS = (
    "_headers",
    "robots.txt",
)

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

    print(f"Built Cloudflare Pages output at {OUT}")


if __name__ == "__main__":
    build()
