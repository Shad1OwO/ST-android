#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd)"
ST_DIR="${ST_SOURCE_DIR:-${ROOT_DIR}/SillyTavern}"
OUT_DIR="${ROOT_DIR}/out/st_bundle"
STAGE_DIR="${OUT_DIR}/st"
WEB_BUILD_DIR="${OUT_DIR}/web_build"
ASSET_DIR="${ROOT_DIR}/app/src/main/assets/node_payload"
COMPAT_SCRIPT="${ASSET_DIR}/android_compat/apply_st_android_compat.mjs"
LEGAL_ASSET_DIR="${ROOT_DIR}/app/src/main/assets/legal"

if [ ! -d "${ST_DIR}" ] || [ ! -f "${ST_DIR}/server.js" ]; then
  echo "SillyTavern checkout not found at ${ST_DIR}"
  exit 1
fi

rm -rf "${OUT_DIR}"
mkdir -p "${STAGE_DIR}"

# Build static Next.js export (web/out) when bundling the `next` branch so Android
# serves the redesigned UI directly via Express with zero Next.js/SWC runtime.
WEB_OUT_READY=""
if [ -f "${ST_DIR}/web/package.json" ]; then
  if [ "${SKIP_WEB_BUILD:-}" = "1" ] && [ -f "${ST_DIR}/web/out/index.html" ]; then
    echo "Using existing static web UI export at ${ST_DIR}/web/out"
    WEB_OUT_READY="${ST_DIR}/web/out"
  else
    echo "Building static Next.js UI export (web/out)..."
    mkdir -p "${WEB_BUILD_DIR}"
    tar -C "${ST_DIR}/web" -cf - \
      --exclude="node_modules" \
      --exclude=".next" \
      --exclude="out" \
      . \
      | tar -C "${WEB_BUILD_DIR}" -xf -

    # Configure static export in the temp copy only (leaves SillyTavern repo untouched)
    node "${COMPAT_SCRIPT}" --patch-web-config "${WEB_BUILD_DIR}"

    npm_cache_dir="${NPM_CONFIG_CACHE:-${TMPDIR:-/tmp}/.npm}"
    export NPM_CONFIG_CACHE="${npm_cache_dir}"
    mkdir -p "${npm_cache_dir}"

    (
      cd "${WEB_BUILD_DIR}"
      npm ci --no-audit --no-fund
      env -u NODE_ENV ./node_modules/.bin/next build
    )
    if [ ! -f "${WEB_BUILD_DIR}/out/index.html" ]; then
      echo "Static web UI build failed: ${WEB_BUILD_DIR}/out/index.html not found"
      exit 1
    fi
    WEB_OUT_READY="${WEB_BUILD_DIR}/out"
  fi
fi

tar -C "${ST_DIR}" -cf - \
  --exclude=".git" \
  --exclude="node_modules" \
  --exclude="web/node_modules" \
  --exclude="web/.next" \
  --exclude="web/out" \
  --exclude="web/src" \
  --exclude="tests" \
  --exclude="backups" \
  --exclude="data" \
  --exclude=".github" \
  --exclude=".vscode" \
  --exclude=".agents" \
  --exclude=".gemini" \
  --exclude="docker" \
  --exclude="colab" \
  --exclude="docs" \
  . \
  | tar -C "${STAGE_DIR}" -xf -

if [ -n "${WEB_OUT_READY}" ]; then
  mkdir -p "${STAGE_DIR}/web/out"
  tar -C "${WEB_OUT_READY}" -cf - . | tar -C "${STAGE_DIR}/web/out" -xf -
fi

# Apply Android compatibility patches (static web/out adapter + isomorphic-git extensions/plugins)
# strictly to the staged bundle so the SillyTavern source checkout stays completely unmodified.
node "${COMPAT_SCRIPT}" "${STAGE_DIR}"

cd "${STAGE_DIR}"
npm_cache_dir="${NPM_CONFIG_CACHE:-${TMPDIR:-/tmp}/.npm}"
export NPM_CONFIG_CACHE="${npm_cache_dir}"
mkdir -p "${npm_cache_dir}"
npm ci --omit=dev --ignore-scripts

"${SCRIPT_DIR}/audit_no_native_addons.sh" "${STAGE_DIR}"

cd "${ROOT_DIR}"
mkdir -p "${ASSET_DIR}"
mkdir -p "${LEGAL_ASSET_DIR}"
rm -f "${ASSET_DIR}/st_bundle.tar" "${ASSET_DIR}/st_bundle.tar.gz" "${ASSET_DIR}/web_out.tar.gz"

if [ ! -f "${STAGE_DIR}/package-lock.json" ]; then
  echo "Expected package-lock.json not found at ${STAGE_DIR}/package-lock.json"
  exit 1
fi
cp -f "${STAGE_DIR}/package-lock.json" "${LEGAL_ASSET_DIR}/sillytavern_package-lock.json"

tar -C "${OUT_DIR}" -czf "${ASSET_DIR}/st_bundle.tar.gz" st

# Package standalone web_out.tar.gz fallback so switching back to `next` via GitHub
# custom install can still hydrate web/out even offline or before a remote release exists.
if [ -n "${WEB_OUT_READY}" ] && [ -d "${STAGE_DIR}/web/out" ]; then
  tar -C "${STAGE_DIR}/web" -czf "${ASSET_DIR}/web_out.tar.gz" out
fi

# Bundle npm for runtime use (needed for custom ST version installation / branch switching)
NPM_DIR=""
if command -v npm &>/dev/null; then
  NPM_PREFIX=$(npm config get prefix 2>/dev/null || echo "")
  if [ -n "$NPM_PREFIX" ] && [ -d "${NPM_PREFIX}/lib/node_modules/npm" ]; then
    NPM_DIR="${NPM_PREFIX}/lib/node_modules/npm"
  fi
fi
if [ -n "$NPM_DIR" ] && [ -f "${NPM_DIR}/bin/npm-cli.js" ]; then
  echo "Bundling npm from ${NPM_DIR}"
  tar -C "$(dirname "${NPM_DIR}")" -cf "${ASSET_DIR}/npm.tar" "$(basename "${NPM_DIR}")"
else
  echo "Warning: npm package not found, custom ST installation will not be available in this build"
fi

export ROOT_DIR="${ROOT_DIR}"
export ST_SAFE_DIR="${ST_DIR}"
export ST_BRANCH_OVERRIDE="${ST_BRANCH:-}"

python3 - <<'PY'
import hashlib
import json
import os
import subprocess
from pathlib import Path

root = Path(os.environ.get("ROOT_DIR", ".")).resolve()
safe_dir = os.environ.get("ST_SAFE_DIR")
st_dir = Path(safe_dir).resolve() if safe_dir else (root / "SillyTavern")
node_dir = root / "node"
asset_dir = root / "app/src/main/assets/node_payload"
bundle = asset_dir / "st_bundle.tar.gz"
if not bundle.exists():
    bundle = asset_dir / "st_bundle.tar"

def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()

def git_rev() -> str:
    try:
        return subprocess.check_output(
            [
                "git",
                "-C",
                str(st_dir),
                "-c",
                f"safe.directory={st_dir}",
                "rev-parse",
                "--short=12",
                "HEAD",
            ],
            text=True,
        ).strip()
    except Exception:
        return "unknown"

def git_branch() -> str:
    override = os.environ.get("ST_BRANCH_OVERRIDE", "").strip()
    if override:
        return override
    try:
        branch = subprocess.check_output(
            [
                "git",
                "-C",
                str(st_dir),
                "-c",
                f"safe.directory={st_dir}",
                "rev-parse",
                "--abbrev-ref",
                "HEAD",
            ],
            text=True,
        ).strip()
        return "" if branch == "HEAD" else branch
    except Exception:
        return ""

def st_version() -> str:
    pkg = st_dir / "package.json"
    if not pkg.exists():
        return "unknown"
    with pkg.open("r", encoding="utf-8") as f:
        data = json.load(f)
    return data.get("version", "unknown")

def node_version_from_header() -> str:
    try:
        header = node_dir / "src" / "node_version.h"
        if not header.exists():
            return "unknown"
        data = header.read_text(encoding="utf-8")
        def grab(name: str) -> str:
            for line in data.splitlines():
                if line.startswith(f"#define {name} "):
                    return line.split()[-1]
            return ""
        major = grab("NODE_MAJOR_VERSION")
        minor = grab("NODE_MINOR_VERSION")
        patch = grab("NODE_PATCH_VERSION")
        if not (major and minor and patch):
            return "unknown"
        return f"v{major}.{minor}.{patch}"
    except Exception:
        return "unknown"

def node_commit() -> str:
    try:
        return subprocess.check_output(
            [
                "git",
                "-C",
                str(node_dir),
                "-c",
                "safe.directory=*",
                "rev-parse",
                "--short=12",
                "HEAD",
            ],
            text=True,
        ).strip()
    except Exception:
        return "unknown"

def node_tag() -> str:
    try:
        return subprocess.check_output(
            [
                "git",
                "-C",
                str(node_dir),
                "-c",
                "safe.directory=*",
                "describe",
                "--tags",
                "--exact-match",
                "HEAD",
            ],
            text=True,
        ).strip()
    except Exception:
        return ""

branch = git_branch()
ver = st_version()
rev = git_rev()
payload_ver = f"st-{ver}-{branch}-{rev}" if branch else f"st-{ver}-{rev}"

payload = {
    "payload_version": payload_ver,
    "st_commit": rev,
    "st_version": ver,
    "st_branch": branch,
    "node_version": node_version_from_header(),
    "node_commit": node_commit(),
    "node_tag": node_tag(),
    "bundle_sha256": sha256_file(bundle) if bundle.exists() else "missing",
}

(asset_dir / "manifest.json").write_text(json.dumps(payload, indent=2), encoding="utf-8")
PY
