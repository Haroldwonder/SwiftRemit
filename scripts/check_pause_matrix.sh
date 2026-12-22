#!/usr/bin/env bash
# check_pause_matrix.sh — Fail if a `pub fn` in the contract's #[contractimpl]
# block is missing from the README's pause-policy table.
#
# Usage:
#   ./scripts/check_pause_matrix.sh
#
# Extracts every `pub fn <name>` from the `#[contractimpl]` block in
# src/lib.rs, then checks each name appears as `` `name( `` inside the
# "### Circuit Breaker / Pause" table of README.md.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
LIB_RS="${REPO_ROOT}/src/lib.rs"
README="${REPO_ROOT}/README.md"

if [[ ! -f "${LIB_RS}" ]]; then
  echo "❌  ${LIB_RS} not found" >&2
  exit 1
fi

if [[ ! -f "${README}" ]]; then
  echo "❌  ${README} not found" >&2
  exit 1
fi

IMPL_LINE=$(grep -n "^impl SwiftRemitContract" "${LIB_RS}" | head -1 | cut -d: -f1)
if [[ -z "${IMPL_LINE}" ]]; then
  echo "❌  Could not locate 'impl SwiftRemitContract' in src/lib.rs" >&2
  exit 1
fi

# Isolate the README's pause-policy table (from the "### Circuit Breaker / Pause"
# heading up to the next "### " or "## " heading).
PAUSE_SECTION=$(awk '
  /^### Circuit Breaker \/ Pause/ { capture=1 }
  capture && /^#{2,3} / && !/^### Circuit Breaker \/ Pause/ { exit }
  capture { print }
' "${README}")

if [[ -z "${PAUSE_SECTION}" ]]; then
  echo "❌  Could not find a '### Circuit Breaker / Pause' section in README.md" >&2
  exit 1
fi

missing=()
while IFS=: read -r _ name; do
  name="$(echo "${name}" | sed -E 's/^ *pub fn *//; s/[(<].*//')"
  if ! grep -qF "\`${name}(" <<<"${PAUSE_SECTION}"; then
    missing+=("${name}")
  fi
done < <(tail -n +"${IMPL_LINE}" "${LIB_RS}" | grep -n "    pub fn ")

if [[ ${#missing[@]} -gt 0 ]]; then
  echo "❌  README.md's pause-policy table is missing ${#missing[@]} function(s):" >&2
  for name in "${missing[@]}"; do
    echo "   - ${name}" >&2
  done
  echo "" >&2
  echo "   Add an entry under '### Circuit Breaker / Pause' in README.md." >&2
  exit 1
fi

echo "✅  All contract entrypoints appear in the README pause-policy table."
