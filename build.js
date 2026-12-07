const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

// 1. Syntax-check server.js
execFileSync(process.execPath, ['-c', path.join(__dirname, 'server.js')], { stdio: 'inherit' });

// 2. Populate dist/ output directory for Hostinger publish mode
const distDir = path.join(__dirname, 'dist');
fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(distDir, { recursive: true });

for (const file of ['server.js', 'package.json']) {
  fs.copyFileSync(path.join(__dirname, file), path.join(distDir, file));
}

fs.cpSync(path.join(__dirname, 'public'), path.join(distDir, 'public'), { recursive: true });
console.log('Build output written to dist/');
