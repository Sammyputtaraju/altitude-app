#!/bin/bash
cd "$(dirname "$0")"
echo "Installing dependencies..."
npm install
echo "Building Altitude for macOS (Universal DMG)..."
npx electron-builder --mac
echo ""
echo "Done! Your macOS .dmg is inside the dist/ folder."
open dist
read -p "Press Enter to close..."
