#!/bin/sh
# Copy the portal page from a Perch OS checkout (default: ../perch) into ./portal, which the Worker serves.
set -e
src="${1:-../perch}/portal"
mkdir -p portal
cp "$src/index.html" "$src/convert.js" "$src/hyph-en-us.txt" "$src/LICENSE-hyph-en-us.txt" portal/
echo "portal copied from $src"
