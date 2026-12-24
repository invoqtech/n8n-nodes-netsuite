#!/usr/bin/env bash
# Prints the section of CHANGELOG.md for one version. Used by the publish
# workflow for the text of the GitHub Release.
#   scripts/release-notes.sh 1.2.1
set -euo pipefail
version="${1:?give a version}"
awk -v v="$version" '
	index($0, "## [" v "]") == 1 { on = 1; next }
	on && /^## \[/ { exit }
	on { print }
' "$(dirname "$0")/../CHANGELOG.md"
