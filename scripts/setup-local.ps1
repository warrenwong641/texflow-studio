$ErrorActionPreference = "Stop"
Set-Location (Split-Path -Parent $PSScriptRoot)

Write-Host "==> Checking Node.js and npm..."
node -v
npm -v

Write-Host "==> Installing npm dependencies..."
npm install

if (Test-Path "node_modules/esbuild/install.js") {
    node node_modules/esbuild/install.js
}

Write-Host "==> Building frontend bundle..."
npm run build

Write-Host "==> Running environment diagnostics..."
node scripts/doctor.js

Write-Host ""
Write-Host "Ready! Start TexFlow Studio with:"
Write-Host "  npm start"
Write-Host "Then open: http://localhost:3456"
