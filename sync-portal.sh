#!/bin/sh
# Copy the portal page from a Perch OS checkout (default: ../perch) into ./portal, which the Worker serves.
set -e
cd "$(dirname "$0")"
src="${1:-../perch}/portal"
files="index.html convert.js hyph-en-us.txt LICENSE-hyph-en-us.txt"
# Check everything before copying anything: a page changed here and not yet in the source is never overwritten.
for file in $files; do
  if [ ! -r "$src/$file" ]; then
    echo "Cannot sync portal: missing $src/$file" >&2
    exit 1
  fi
done
if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  for file in $files; do
    if ! cmp -s "$src/$file" "portal/$file" && [ -n "$(git status --porcelain -- "portal/$file")" ]; then
      echo "Cannot sync portal: portal/$file has local changes and differs from the source. Merge or commit those changes first. Nothing was copied." >&2
      exit 1
    fi
  done
fi
mkdir -p portal
for file in $files; do
  if ! cmp -s "$src/$file" "portal/$file"; then cp "$src/$file" "portal/$file"; fi
done
echo "portal copied from $src"
