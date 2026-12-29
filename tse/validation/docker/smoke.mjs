import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { webkit } from 'playwright';
import '../../src/env.js';
import { launchCdpBrowser } from '../../src/launch.js';

const require = createRequire(import.meta.url);
assert.ok(Number(process.versions.node.split('.')[0]) >= 22);
const playwright = require('playwright/package.json').version;
assert.equal(playwright, '1.65.1');
console.log(JSON.stringify({ stage: 'versions', node: process.versions.node, playwright, chrome: execFileSync('google-chrome', ['--version'], { encoding: 'utf8' }).trim(), os: readFileSync('/etc/os-release', 'utf8').match(/^PRETTY_NAME=(.*)$/m)?.[1], secretFileMounted: existsSync('/app/.env') }));

for (const headless of [true, false]) {
  const started = performance.now();
  const browser = await webkit.launch({ headless });
  try {
    const page = await browser.newPage();
    await page.setContent('<title>isolated fixture</title><button>local</button>');
    await page.getByRole('button', { name: 'local' }).click();
    assert.equal(await page.title(), 'isolated fixture');
    console.log(JSON.stringify({ stage: 'smoke', engine: 'webkit', version: browser.version(), headless, durationMs: Math.round(performance.now() - started) }));
  } finally {
    await browser.close();
  }
}

const started = performance.now();
const browser = await launchCdpBrowser();
try {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.setContent('<title>isolated fixture</title><button>local</button>');
  await page.getByRole('button', { name: 'local' }).click();
  assert.equal(await page.title(), 'isolated fixture');
  console.log(JSON.stringify({ stage: 'smoke', engine: 'cdp', durationMs: Math.round(performance.now() - started) }));
} finally {
  await browser.close();
}
