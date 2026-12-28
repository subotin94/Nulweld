#!/usr/bin/env bash
# =============================================================================
# deploy-demo.sh — Build and deploy the Nulweld website (`apps/demo`) with PM2.
#
# Supports two deployment modes:
#   1. Persistent deploy directory (recommended for Azure Pipelines on pool 'Default',
#      because agent work folders are cleaned between runs):
#        bash scripts/deploy-demo.sh --deploy-dir "$HOME/apps/nulweld-demo" --skip-pull
#
#   2. Direct on-server git checkout:
#        bash scripts/deploy-demo.sh
#
# Guarantees:
#   - Zero external dependencies (no `npm install`, pure Node 24+ & `@nulweld/server`).
#   - Verifies Node >= 24 and pins PM2's interpreter via `NODE_BIN`.
#   - Refuses to deploy if PM2 app name or port collides with another app on the machine.
#   - Backs up the running release and automatically rolls back if `/health/ready` fails.
# =============================================================================
set -euo pipefail

CYAN='\033[0;36m'
GREEN='\033[0;32m'
RED='\033[0;31m'
YELLOW='\033[0;33m'
NC='\033[0m'

HEALTH_TIMEOUT_SECONDS="${HEALTH_TIMEOUT_SECONDS:-45}"
DEPLOY_DIR="${DEPLOY_DIR:-}"
SKIP_PULL="${SKIP_PULL:-0}"
SKIP_BUILD="${SKIP_BUILD:-0}"

step() { echo -e "${CYAN}>> $*${NC}"; }
warn() { echo -e "${YELLOW}[!] $*${NC}" >&2; }
fail() { echo -e "${RED}[!] $*${NC}" >&2; exit 1; }

usage() {
  cat <<'EOF'
Usage:
  bash scripts/deploy-demo.sh [options]

Options:
  --deploy-dir <dir>       Stage minimal runtime & dist into a persistent directory
  --skip-pull              Skip `git pull --ff-only` (use in CI or local builds)
  --skip-build             Reuse existing `dist/apps/demo` without rebuilding
  --health-timeout <sec>   Seconds to wait for /health/ready (default: 45)
  -h, --help               Show this help
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --deploy-dir)
      [ "$#" -ge 2 ] && [ -n "$2" ] && [[ -n "${2//[[:space:]]/}" ]] || fail "--deploy-dir requires a non-empty directory path"
      DEPLOY_DIR="$2"
      shift 2
      ;;
    --deploy-dir=*)
      DEPLOY_DIR="${1#*=}"
      [ -n "$DEPLOY_DIR" ] && [[ -n "${DEPLOY_DIR//[[:space:]]/}" ]] || fail "--deploy-dir requires a non-empty directory path"
      shift
      ;;
    --skip-pull)
      SKIP_PULL=1
      shift
      ;;
    --skip-build)
      SKIP_BUILD=1
      shift
      ;;
    --health-timeout)
      [ "$#" -ge 2 ] || fail "--health-timeout requires a number of seconds"
      HEALTH_TIMEOUT_SECONDS="$2"
      shift 2
      ;;
    --health-timeout=*)
      HEALTH_TIMEOUT_SECONDS="${1#*=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      fail "Unknown option: $1"
      ;;
    *)
      fail "Unexpected argument: $1"
      ;;
  esac
done

# Validate HEALTH_TIMEOUT_SECONDS immediately before any deploy/build step (H-5)
[[ "$HEALTH_TIMEOUT_SECONDS" =~ ^[1-9][0-9]*$ ]] || fail "Invalid --health-timeout '${HEALTH_TIMEOUT_SECONDS}': expected a positive integer"

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
REAL_HOME="${HOME:-}"
if [ -n "$REAL_HOME" ] && [ -d "$REAL_HOME" ]; then
  REAL_HOME="$(cd "$REAL_HOME" && pwd -P)"
fi
cd "$REPO_ROOT"

LOCK_DIR=""
LOCK_ACQUIRED=0
release_deploy_lock() {
  if [ "$LOCK_ACQUIRED" = "1" ] && [ -n "$LOCK_DIR" ]; then
    rm -rf "$LOCK_DIR"
    LOCK_ACQUIRED=0
  fi
}
trap release_deploy_lock EXIT

acquire_deploy_lock() {
  local dir="$1"
  if ! mkdir "$dir" 2>/dev/null; then
    local pid=""
    if [ -f "$dir/pid" ]; then
      pid="$(tr -d '[:space:]' < "$dir/pid" 2>/dev/null || true)"
    fi
    if [[ "$pid" =~ ^[1-9][0-9]*$ ]] && ! kill -0 "$pid" 2>/dev/null; then
      warn "Removing stale deploy lock (dead pid ${pid}): ${dir}"
      rm -rf "$dir"
      if ! mkdir "$dir" 2>/dev/null; then
        local retry_holder=""
        if [ -f "$dir/pid" ]; then
          retry_holder=" (pid $(tr -d '[:space:]' < "$dir/pid" 2>/dev/null || echo unknown))"
        fi
        fail "Another deploy is already in progress for this target${retry_holder}: ${dir}"
      fi
    else
      local holder=""
      if [ -n "$pid" ]; then
        holder=" (pid ${pid})"
      elif [ -f "$dir/pid" ]; then
        holder=" (pid unknown)"
      fi
      fail "Another deploy is already in progress for this target${holder}: ${dir}"
    fi
  fi
  LOCK_DIR="$dir"
  LOCK_ACQUIRED=1
  printf '%s\n' "$$" > "$dir/pid" 2>/dev/null || true
}

resolve_probe_host() {
  local raw="${1:-127.0.0.1}"
  raw="${raw#"${raw%%[![:space:]]*}"}"
  raw="${raw%"${raw##*[![:space:]]}"}"
  if [ -z "$raw" ] || [ "$raw" = "0.0.0.0" ]; then
    printf '127.0.0.1\n'
  elif [ "$raw" = "::" ] || [ "$raw" = "[::]" ]; then
    printf '[::1]\n'
  elif [[ "$raw" == *:* ]] && [[ "$raw" != \[*\] ]]; then
    printf '[%s]\n' "$raw"
  else
    printf '%s\n' "$raw"
  fi
}

check_safe_target_dir() {
  local candidate="$1"
  if [ "$candidate" = "/" ] || { [ -n "$REAL_HOME" ] && [ "$candidate" = "$REAL_HOME" ]; } || [ "$candidate" = "$REPO_ROOT" ]; then
    echo -e "${RED}[!] Refusing to deploy with --deploy-dir into unsafe or repo-root directory: ${candidate}${NC}" >&2
    return 1
  fi
  case "$REPO_ROOT/" in
    "$candidate/"*)
      echo -e "${RED}[!] Refusing to deploy with --deploy-dir into an ancestor of the repository root: ${candidate}${NC}" >&2
      return 1
      ;;
  esac
  case "$candidate/" in
    "$REPO_ROOT/"*)
      echo -e "${RED}[!] Refusing to deploy with --deploy-dir inside the repository root: ${candidate}${NC}" >&2
      return 1
      ;;
  esac
  return 0
}

# 1. Verify Node.js >= 24 and PM2 availability
NODE_BIN="${NODE_BIN:-$(command -v node || true)}"
[ -n "$NODE_BIN" ] || fail "Node.js 24+ is required, but 'node' was not found in PATH"
[ -x "$NODE_BIN" ] || fail "NODE_BIN is not executable: ${NODE_BIN}"
NODE_VERSION="$("$NODE_BIN" -v)"
NODE_MAJOR="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 24 ]; then
  fail "Nulweld requires Node.js >= 24.0.0, found ${NODE_VERSION} (${NODE_BIN})"
fi
export NODE_BIN
step "Using Node ${NODE_VERSION} (${NODE_BIN})"

command -v pm2 > /dev/null 2>&1 || fail "pm2 was not found in PATH on this machine"

check_health() {
  local url="$1"
  if command -v curl > /dev/null 2>&1; then
    curl -fsS -g --max-time 5 "$url" > /dev/null 2>&1
  else
    "$NODE_BIN" -e "fetch(process.argv[1], { signal: AbortSignal.timeout(5000) }).then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))" "$url" > /dev/null 2>&1
  fi
}

wait_for_health() {
  local url="$1"
  local timeout_sec="$2"
  [[ "$timeout_sec" =~ ^[1-9][0-9]*$ ]] || return 1
  local deadline=$((SECONDS + timeout_sec))
  step "Waiting for ${url} (timeout ${timeout_sec}s)..."
  until check_health "$url"; do
    if [ "$SECONDS" -ge "$deadline" ]; then
      return 1
    fi
    sleep 2
  done
  return 0
}

# 2. Optional git pull (for direct on-server checkouts)
PREVIOUS_COMMIT="$(git rev-parse --short HEAD 2>/dev/null || echo 'unknown')"
if [ "$SKIP_PULL" != "1" ]; then
  step "Pulling latest changes from git..."
  git pull --ff-only
fi
CURRENT_COMMIT="$(git rev-parse --short HEAD 2>/dev/null || echo 'unknown')"
step "Deploying Nulweld demo ${CURRENT_COMMIT} (previous: ${PREVIOUS_COMMIT})"

# =============================================================================
# MODE A: Persistent DEPLOY_DIR staging (used by Azure Pipelines on 'Default')
# =============================================================================
if [ -n "$DEPLOY_DIR" ]; then
  if [ -e "$DEPLOY_DIR" ] && [ ! -d "$DEPLOY_DIR" ]; then
    fail "--deploy-dir exists and is not a directory: ${DEPLOY_DIR}"
  fi
  # Lexically resolve $DEPLOY_DIR and canonicalize its nearest existing ancestor via Node
  # BEFORE calling mkdir -p so paths like `tmp-a/tmp-b/../tmp-c` never leave orphaned directories inside REPO_ROOT.
  CANONICAL_DEPLOY_DIR="$("$NODE_BIN" --input-type=module -e '
    import fs from "node:fs";
    import path from "node:path";
    const norm = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
    const isInside = (root, target) => {
      const rel = path.relative(norm(root), norm(target));
      return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
    };
    const realRepo = fs.realpathSync(process.cwd());
    const homeArg = process.argv[2] || "";
    const realHome = homeArg && fs.existsSync(homeArg) ? fs.realpathSync(homeArg) : "";
    const resolved = path.resolve(process.argv[1]);
    const tail = [];
    let cur = resolved;
    while (!fs.existsSync(cur)) {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      tail.unshift(path.basename(cur));
      cur = parent;
    }
    if (fs.existsSync(cur) && !fs.statSync(cur).isDirectory()) {
      console.error(`[!] --deploy-dir ancestor exists and is not a directory: ${cur}`);
      process.exit(1);
    }
    const realAncestor = fs.existsSync(cur) ? fs.realpathSync(cur) : cur;
    const canonical = tail.length > 0 ? path.join(realAncestor, ...tail) : realAncestor;
    if (
      canonical === path.parse(canonical).root ||
      (realHome && norm(canonical) === norm(realHome)) ||
      norm(canonical) === norm(realRepo)
    ) {
      console.error(`[!] Refusing to deploy with --deploy-dir into unsafe or repo-root directory: ${canonical}`);
      process.exit(1);
    }
    if (isInside(canonical, realRepo)) {
      console.error(`[!] Refusing to deploy with --deploy-dir into an ancestor of the repository root: ${canonical}`);
      process.exit(1);
    }
    if (isInside(realRepo, canonical)) {
      console.error(`[!] Refusing to deploy with --deploy-dir inside the repository root: ${canonical}`);
      process.exit(1);
    }
    process.stdout.write(canonical);
  ' "$DEPLOY_DIR" "$REAL_HOME")" || exit 1
  DEPLOY_DIR="$CANONICAL_DEPLOY_DIR"
  CREATED_DEPLOY_DIR=0
  if [ ! -d "$DEPLOY_DIR" ]; then
    mkdir -p "$DEPLOY_DIR"
    CREATED_DEPLOY_DIR=1
  fi
  TARGET_DIR="$(cd "$DEPLOY_DIR" && pwd -P)"

  if ! check_safe_target_dir "$TARGET_DIR"; then
    if [ "$CREATED_DEPLOY_DIR" = "1" ]; then
      rmdir "$TARGET_DIR" 2>/dev/null || true
    fi
    exit 1
  fi

  acquire_deploy_lock "$TARGET_DIR/.deploy.lock"

  step "Checking PM2 deploy target against ${TARGET_DIR}..."
  pm2 ping > /dev/null
  TARGET="$(pm2 jlist | "$NODE_BIN" scripts/check-pm2-target.mjs --ecosystem "$REPO_ROOT/ecosystem.config.cjs" --cwd "$TARGET_DIR")" \
    || fail "Unsafe deploy target — nothing was deployed"
  read -r APP_NAME APP_PORT <<< "$TARGET"
  PROBE_HOST="$(resolve_probe_host "${HOST:-127.0.0.1}")"
  HEALTH_URL="${HEALTH_URL:-http://${PROBE_HOST}:${APP_PORT}/health/ready}"
  step "Target: ${APP_NAME} on port ${APP_PORT} (${TARGET_DIR})"

  if [ "$SKIP_BUILD" != "1" ]; then
    step "Building Nulweld website (production build -> dist/apps/demo)..."
    "$NODE_BIN" packages/cli/nulweld.mjs build demo
  fi
  [ -f "$REPO_ROOT/dist/apps/demo/index.html" ] || fail "Missing build output: ${REPO_ROOT}/dist/apps/demo/index.html"

  STAGING_DIR="$TARGET_DIR/.staging"
  BACKUP_DIR="$TARGET_DIR/.previous"
  rm -rf "$STAGING_DIR"
  mkdir -p "$STAGING_DIR/dist/apps" "$STAGING_DIR/packages" "$STAGING_DIR/scripts"

  step "Staging zero-dependency runtime into ${STAGING_DIR}..."
  cp "$REPO_ROOT/package.json" "$STAGING_DIR/"
  cp "$REPO_ROOT/nulweld.json" "$STAGING_DIR/"
  cp "$REPO_ROOT/ecosystem.config.cjs" "$STAGING_DIR/"
  cp "$REPO_ROOT/scripts/serve-demo.mjs" "$STAGING_DIR/scripts/"
  cp "$REPO_ROOT/scripts/check-pm2-target.mjs" "$STAGING_DIR/scripts/"
  cp -R "$REPO_ROOT/packages/server" "$STAGING_DIR/packages/server"
  cp -R "$REPO_ROOT/packages/schema" "$STAGING_DIR/packages/schema"
  for ssr_pkg in core router i18n http components; do
    if [ -d "$REPO_ROOT/packages/$ssr_pkg" ]; then
      cp -R "$REPO_ROOT/packages/$ssr_pkg" "$STAGING_DIR/packages/$ssr_pkg"
    fi
  done
  cp -R "$REPO_ROOT/dist/apps/demo" "$STAGING_DIR/dist/apps/demo"

  "$NODE_BIN" --input-type=module -e '
    import fs from "node:fs";
    fs.writeFileSync(process.argv[1], JSON.stringify({
      commit: process.argv[2],
      node: process.version,
      deployedAt: new Date().toISOString(),
    }, null, 2) + "\n");
  ' "$STAGING_DIR/RELEASE_INFO.json" "$CURRENT_COMMIT"

  step "Backing up current release in ${TARGET_DIR}..."
  rm -rf "$BACKUP_DIR"
  mkdir -p "$BACKUP_DIR"
  HAS_BACKUP=0
  for item in package.json nulweld.json ecosystem.config.cjs RELEASE_INFO.json dist packages scripts; do
    if [ -e "$TARGET_DIR/$item" ]; then
      cp -R "$TARGET_DIR/$item" "$BACKUP_DIR/$item"
      HAS_BACKUP=1
    fi
  done

  restore_target_backup() {
    if [ "$HAS_BACKUP" = "1" ] && [ -d "$BACKUP_DIR" ]; then
      warn "Restoring previous release in ${TARGET_DIR}..."
      for item in package.json nulweld.json ecosystem.config.cjs RELEASE_INFO.json dist packages scripts; do
        rm -rf "${TARGET_DIR:?}/$item"
        if [ -e "$BACKUP_DIR/$item" ]; then
          mv "$BACKUP_DIR/$item" "$TARGET_DIR/$item"
        fi
      done
    fi
  }

  step "Promoting staged release to ${TARGET_DIR}..."
  for item in package.json nulweld.json ecosystem.config.cjs RELEASE_INFO.json dist packages scripts; do
    if [ -e "$STAGING_DIR/$item" ]; then
      rm -rf "${TARGET_DIR:?}/$item"
      mv "$STAGING_DIR/$item" "$TARGET_DIR/$item"
    fi
  done
  rm -rf "$STAGING_DIR"

  step "Reloading PM2 app ${APP_NAME}..."
  if ! (cd "$TARGET_DIR" && pm2 startOrReload ecosystem.config.cjs --env production --update-env); then
    if [ "$HAS_BACKUP" = "1" ]; then
      restore_target_backup
      (cd "$TARGET_DIR" && pm2 startOrReload ecosystem.config.cjs --env production --update-env) || true
    else
      warn "No previous release to restore — removing failed PM2 app ${APP_NAME}..."
      pm2 delete "$APP_NAME" > /dev/null 2>&1 || true
    fi
    fail "PM2 reload failed for ${APP_NAME}"
  fi

  if ! wait_for_health "$HEALTH_URL" "$HEALTH_TIMEOUT_SECONDS"; then
    warn "${APP_NAME} did not become healthy within ${HEALTH_TIMEOUT_SECONDS}s"
    pm2 logs "$APP_NAME" --lines 50 --nostream || true
    if [ "$HAS_BACKUP" = "1" ]; then
      restore_target_backup
      (cd "$TARGET_DIR" && pm2 startOrReload ecosystem.config.cjs --env production --update-env) || true
      fail "Rolled back ${APP_NAME} after failed health check (${HEALTH_URL})"
    else
      warn "No previous release to restore — removing unhealthy PM2 app ${APP_NAME}..."
      pm2 delete "$APP_NAME" > /dev/null 2>&1 || true
      fail "Removed ${APP_NAME} after failed first-deploy health check (${HEALTH_URL})"
    fi
  fi

  pm2 save
  rm -rf "$BACKUP_DIR"

  echo -e "${GREEN}===============================================================${NC}"
  echo -e "${GREEN}  Nulweld demo deployed: ${CURRENT_COMMIT}${NC}"
  echo -e "${GREEN}  PM2 App : ${APP_NAME} (port ${APP_PORT})${NC}"
  echo -e "${GREEN}  Dir     : ${TARGET_DIR}${NC}"
  echo -e "${GREEN}  Health  : ${HEALTH_URL}${NC}"
  echo -e "${GREEN}===============================================================${NC}"
  exit 0
fi

# =============================================================================
# MODE B: Direct in-place server checkout deploy
# =============================================================================
acquire_deploy_lock "$REPO_ROOT/.nulweld-demo-deploy.lock"

step "Checking PM2 deploy target..."
pm2 ping > /dev/null
TARGET="$(pm2 jlist | "$NODE_BIN" scripts/check-pm2-target.mjs --ecosystem "$REPO_ROOT/ecosystem.config.cjs" --cwd "$REPO_ROOT")" \
  || fail "Unsafe deploy target — nothing was deployed"
read -r APP_NAME APP_PORT <<< "$TARGET"
PROBE_HOST="$(resolve_probe_host "${HOST:-127.0.0.1}")"
HEALTH_URL="${HEALTH_URL:-http://${PROBE_HOST}:${APP_PORT}/health/ready}"
step "Target: ${APP_NAME} on port ${APP_PORT}"

BACKUP_DIR="dist.demo.previous"
HAS_BACKUP=0
step "Backing up current demo build..."
rm -rf "$BACKUP_DIR"
if [ -d dist/apps/demo ]; then
  cp -R dist/apps/demo "$BACKUP_DIR"
  HAS_BACKUP=1
fi

restore_previous_build() {
  if [ "$HAS_BACKUP" = "1" ] && [ -d "$BACKUP_DIR" ]; then
    warn "Restoring previous demo build..."
    rm -rf dist/apps/demo
    mkdir -p dist/apps
    mv "$BACKUP_DIR" dist/apps/demo
  fi
}

if [ "$SKIP_BUILD" != "1" ]; then
  step "Building Nulweld website (production build -> dist/apps/demo)..."
  if ! "$NODE_BIN" packages/cli/nulweld.mjs build demo; then
    restore_previous_build
    fail "Build failed — nothing was deployed"
  fi
fi
[ -f dist/apps/demo/index.html ] || { restore_previous_build; fail "Missing dist/apps/demo/index.html"; }

step "Reloading PM2 app ${APP_NAME}..."
if ! pm2 startOrReload ecosystem.config.cjs --env production --update-env; then
  if [ "$HAS_BACKUP" = "1" ] && [ -d "$BACKUP_DIR" ]; then
    restore_previous_build
    pm2 startOrReload ecosystem.config.cjs --env production --update-env || true
  else
    warn "No previous build to restore — removing failed PM2 app ${APP_NAME}..."
    pm2 delete "$APP_NAME" > /dev/null 2>&1 || true
  fi
  fail "PM2 reload failed for ${APP_NAME}"
fi

if ! wait_for_health "$HEALTH_URL" "$HEALTH_TIMEOUT_SECONDS"; then
  warn "${APP_NAME} is not healthy after ${HEALTH_TIMEOUT_SECONDS}s"
  pm2 logs "$APP_NAME" --lines 50 --nostream || true
  if [ "$HAS_BACKUP" = "1" ] && [ -d "$BACKUP_DIR" ]; then
    restore_previous_build
    pm2 startOrReload ecosystem.config.cjs --env production --update-env || true
    fail "Rolled back ${APP_NAME} to previous build (repo remains at ${CURRENT_COMMIT})"
  else
    warn "No previous build to restore — removing unhealthy PM2 app ${APP_NAME}..."
    pm2 delete "$APP_NAME" > /dev/null 2>&1 || true
    fail "Removed ${APP_NAME} after failed first-deploy health check (${HEALTH_URL})"
  fi
fi

pm2 save
rm -rf "$BACKUP_DIR"

echo -e "${GREEN}===============================================================${NC}"
echo -e "${GREEN}  Nulweld demo deployment complete: ${CURRENT_COMMIT}${NC}"
echo -e "${GREEN}  PM2 App : ${APP_NAME} (port ${APP_PORT})${NC}"
echo -e "${GREEN}  Health  : ${HEALTH_URL}${NC}"
echo -e "${GREEN}===============================================================${NC}"
