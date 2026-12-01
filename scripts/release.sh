#!/bin/bash
# Builds the release files from what's committed (never from the working folder, so local data can't slip in):
#   dist/home-net-watch.tar.gz   (everything under a home-net-watch/ folder)
#   dist/install.sh
# Then publish them with:  gh release create vX.Y.Z dist/home-net-watch.tar.gz dist/install.sh
set -euo pipefail
cd "$(dirname "$0")/.."
[ -z "$(git status --porcelain)" ] || { echo "Commit or stash your changes first."; exit 1; }
mkdir -p dist
git archive --format=tar.gz --prefix=home-net-watch/ -o dist/home-net-watch.tar.gz HEAD
git show HEAD:install.sh > dist/install.sh
echo "Built dist/ from $(git rev-parse --short HEAD):"
ls -l dist
