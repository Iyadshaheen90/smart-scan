#!/bin/sh
# Gives the billing Edge Function its Stripe and RevenueCat keys, from ~/.smart-scan/billing.env (stays on this Mac,
# never in the repo: it's public). Dev only (the linked project), with BILLING_ENV=sandbox; prod gets its own live keys
# file at launch.
#   sh scripts/push-billing-secrets.sh
set -e
FILE="$HOME/.smart-scan/billing.env"
[ -f "$FILE" ] || { echo "Missing $FILE"; exit 1; }
get() { sed -n "s/^$1=//p" "$FILE" | tr -d ' "\r'; }
[ $# -eq 0 ] || { echo "Dev only for now (no arguments)."; exit 1; }
ENV=sandbox
cd "$(dirname "$0")/.."
TMP=$(mktemp); chmod 600 "$TMP"; trap 'rm -f "$TMP"' EXIT
for k in STRIPE_SECRET_KEY REVENUECAT_V2_SECRET_KEY REVENUECAT_PROJECT_ID REVENUECAT_STRIPE_PUBLIC_KEY REVENUECAT_WEBHOOK_AUTH; do
  v=$(get "$k"); [ -n "$v" ] || { echo "$k must be filled in"; exit 1; }
  printf '%s=%s\n' "$k" "$v" >> "$TMP"
done
printf 'BILLING_ENV=%s\n' "$ENV" >> "$TMP"
npx --yes supabase@2.122.0 secrets set --env-file "$TMP"
echo "billing secrets set ($ENV)"
