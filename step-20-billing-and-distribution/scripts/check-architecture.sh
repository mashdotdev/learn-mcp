#!/usr/bin/env bash
# scripts/check-architecture.sh
#
# Checks the six rules in ARCHITECTURE.md that a text search can check. It
# is NOT a type checker and NOT a test: see "What this check cannot catch"
# in ARCHITECTURE.md for what gets past it even when it reports success.
# In particular, it cannot tell whether a KV/Durable Object call site got
# its key from the tenant helpers (rule 2) — only that no file built a
# tenant-scoped key by hand outside tenant.ts.
#
# Exit 0: every check ran and found nothing to report. Exit 1: either a rule
# was broken, or a check itself could not run (the src/ folder is missing,
# no .ts files were found, or a search command failed). Either way this
# script must never report success without having actually checked.
#
# Run from the step folder: npm run check:architecture

cd "$(dirname "$0")/.." || exit 1

SRC="src"
FAIL=0

# Prints one violation and marks the run as failed. Never exits by itself,
# so every check still runs and every violation is listed in one pass.
violation() {
  # $1 rule name, $2 file, $3 line number, $4 what was found and why it matters
  echo "ARCHITECTURE VIOLATION — $1"
  echo "  ${2}:${3}"
  echo "  $4"
  echo
  FAIL=1
}

# A check that could not run at all is also a failure, not a silent pass.
cannot_run() {
  echo "CHECK COULD NOT RUN — $1" >&2
  FAIL=1
}

if [ ! -d "$SRC" ]; then
  cannot_run "the $SRC/ folder is missing. Run this script from the step folder (e.g. step-20-billing-and-distribution)."
  exit 1
fi

shopt -s nullglob
FILES=("$SRC"/*.ts)
shopt -u nullglob
if [ ${#FILES[@]} -eq 0 ]; then
  cannot_run "no .ts files were found directly under $SRC/."
  exit 1
fi

# Runs `grep -nE "$2" file` over every file in FILES except $1 (a bare
# filename, e.g. "db.ts"), and reports each hit under rule $3 with
# explanation $4. grep's exit code 1 ("no matches") is the normal, passing
# case for these checks; exit code 2 (a real error — bad pattern, file
# unreadable) is treated as a hard failure, never as "nothing found".
check_excluding() {
  local exclude_pattern="$1" grep_pattern="$2" rule="$3" detail="$4"
  local f base out status lineno
  for f in "${FILES[@]}"; do
    base="$(basename "$f")"
    if [[ "$base" =~ ^($exclude_pattern)$ ]]; then
      continue
    fi
    out="$(grep -nE -- "$grep_pattern" "$f")"
    status=$?
    if [ "$status" -eq 2 ]; then
      cannot_run "grep failed searching $f for rule \"$rule\" (pattern: $grep_pattern)."
      continue
    fi
    if [ "$status" -eq 0 ] && [ -n "$out" ]; then
      while IFS=: read -r lineno _rest; do
        violation "$rule" "$f" "$lineno" "$detail"
      done <<<"$out"
    fi
  done
}

# --- Rule 1: only src/db.ts opens a transaction or calls set_config --------
check_excluding "db\\.ts" \
  "set_config\\(|['\"]BEGIN\\b" \
  "Rule 1: only db.ts opens a transaction or calls set_config" \
  "Row-level security depends on every query running with app.tenant_id set by forTenant (src/db.ts). Call forTenant instead of opening a transaction or calling set_config here."

# --- Rule 2 (hand-built half): no tenant-scoped key built outside tenant.ts
# confirm.ts is excluded too: confirmationBinding() writes `org:${ctx.orgId}`
# as one line it HMAC-signs into a confirmation seal, never as a KV key or
# Durable Object name, so it can't cause the collision this rule is about.
check_excluding "tenant\\.ts|confirm\\.ts" \
  "\`org:\\\$\\{|[\"']org:[\"'][[:space:]]*\\+" \
  "Rule 2: only tenant.ts builds tenant-scoped keys" \
  "A hand-built key one character off from tenantKey()/tenantObjectName() either misses its data or collides with another company's. Use tenantKey() or tenantObjectName() from src/tenant.ts instead."

# --- Rule 3: only auth.ts, confirm.ts and outbox.ts read these env secrets -
check_excluding "auth\\.ts|confirm\\.ts|outbox\\.ts" \
  "env\\.BETTER_AUTH_SECRET\\b|env\\.BETTER_AUTH_SECRETS\\b|env\\.REQUEST_STATE_KEY\\b" \
  "Rule 3: only auth.ts, confirm.ts and outbox.ts read these secrets" \
  "A secret read in one more place is one more place a future edit could log it or send it somewhere it shouldn't. Add a helper in confirm.ts (or auth.ts) instead of reading env directly here."

# --- Rule 4: only src/db.ts imports "pg" ------------------------------------
check_excluding "db\\.ts" \
  "from[[:space:]]+[\"']pg[\"']" \
  "Rule 4: only db.ts imports \"pg\"" \
  "If only db.ts can import the driver, only db.ts can open a connection at all — that's what makes rule 1 possible. Import type { Db } from \"./db\" instead, and reach the database through forTenant."

# --- Rule 6: only src/billing.ts talks to Stripe ---------------------------
check_excluding "billing\\.ts" \
  "from[[:space:]]+[\"']stripe[\"']|env\\.STRIPE_SECRET_KEY\\b|env\\.STRIPE_WEBHOOK_SECRET\\b" \
  "Rule 6: only billing.ts imports \"stripe\" or reads the Stripe secrets" \
  "The Stripe key can move money and the webhook secret decides which payments the server believes. Call a function in src/billing.ts instead of using Stripe or its secrets here."

# --- Rule 5: no tool input schema has an orgId or userId field -------------
INDEX="$SRC/index.ts"
if [ ! -f "$INDEX" ]; then
  cannot_run "$INDEX is missing; rule 5 (no orgId/userId tool input) could not be checked."
else
  out="$(grep -nE -- "\\b(orgId|userId)[[:space:]]*:[[:space:]]*z\\." "$INDEX")"
  status=$?
  if [ "$status" -eq 2 ]; then
    cannot_run "grep failed searching $INDEX for rule 5."
  elif [ "$status" -eq 0 ] && [ -n "$out" ]; then
    while IFS=: read -r lineno _rest; do
      violation "Rule 5: no tool input schema has an orgId or userId field" "$INDEX" "$lineno" \
        "The company and user come only from the verified token (src/tenant.ts), never from a tool argument. Remove this field; read it from ctx instead."
    done <<<"$out"
  fi
fi

if [ "$FAIL" -ne 0 ]; then
  echo "check-architecture: FAILED — see violations above." >&2
  exit 1
fi

echo "check-architecture: passed (6 rules checked; see ARCHITECTURE.md for what this cannot catch)."
exit 0
