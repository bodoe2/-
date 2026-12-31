'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Runs after Electron Builder stages the application and before its sanity check.
 * Ensures the unpacked Windows app has its runtime package manifest.
 */
module.exports = async function afterPack(context) {
  if (context.electronPlatformName !== 'win32') return;

  const projectRoot = path.resolve(__dirname, '..');
  const sourceManifest = path.join(projectRoot, 'package.json');
  const appDirectory = path.join(context.appOutDir, 'resources', 'app');
  const destinationManifest = path.join(appDirectory, 'package.json');
  const mainEntry = path.join(appDirectory, 'electron', 'main.js');

  if (!fs.existsSync(sourceManifest)) {
    throw new Error('T-T source package.json was not found: ' + sourceManifest);
  }
  if (!fs.existsSync(mainEntry)) {
    throw new Error('T-T main process was not staged before afterPack: ' + mainEntry);
  }

  fs.mkdirSync(appDirectory, { recursive: true });
  fs.copyFileSync(sourceManifest, destinationManifest);

  const manifest = JSON.parse(fs.readFileSync(destinationManifest, 'utf8'));
  if (manifest.main !== 'electron/main.js') {
    throw new Error('Unexpected packaged main entry: ' + manifest.main);
  }
  if (!fs.existsSync(destinationManifest)) {
    throw new Error('T-T package.json was not staged into resources/app.');
  }

  console.log('[afterPack] Verified resources/app/package.json and electron/main.js.');
};
