#!/bin/sh
set -eu

# Keep Nx in its standalone install directory, separate from the Pi package.
install_dir=.nx/installation
mkdir -p "$install_dir"
cp ci/nx/package.json "$install_dir/package.json"
npm install --prefix "$install_dir" --include=dev --package-lock=false --prefer-online --ignore-scripts --no-audit --no-fund
npm ls --prefix "$install_dir" nx --depth=0
