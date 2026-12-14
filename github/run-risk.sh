#!/usr/bin/env bash
# Deprecated wrapper: use github/run-autoapprove.sh.
echo "github/run-risk.sh is deprecated; use github/run-autoapprove.sh" >&2
exec "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)/run-autoapprove.sh" "$@"
