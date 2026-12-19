#!/bin/bash
set -euo pipefail

ubuntu=/etc/apt/sources.list.d/ubuntu.sources
if [[ ${RUNNER_ENVIRONMENT:-} == github-hosted && ${RUNNER_OS:-} == Linux && -s "$ubuntu" ]]; then
  policy=$(sudo -n mktemp /etc/apt/apt.conf.d/99-mediflow-XXXXXX)
  trap 'sudo -n rm -f -- "$policy"' EXIT
  printf 'Dir::Etc::sourcelist "%s";\nDir::Etc::sourceparts "-";\n' "$ubuntu" | sudo -n tee "$policy" >/dev/null
fi

if npx --no-install playwright install-deps chromium; then
  exit 0
fi
echo "::warning::Playwright system dependency installation failed. Retrying once in 10 seconds."
sleep 10
npx --no-install playwright install-deps chromium
