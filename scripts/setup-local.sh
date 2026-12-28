#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

echo "==> Checking local environment..."
node -v
npm -v

echo "==> Installing npm dependencies..."
npm install

# Ensure esbuild binary is present if npm blocked postinstall scripts
if [ -f "node_modules/esbuild/install.js" ]; then
  node node_modules/esbuild/install.js || true
fi

echo "==> Building frontend bundle..."
npm run build

echo "==> Running environment diagnostics..."
node scripts/doctor.js

echo ""
echo "Ready! Start TexFlow Studio with:"
echo "  npm start"
echo "Then open: http://localhost:3456"
