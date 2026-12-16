#!/usr/bin/env node
// Build the self-hosted relay: one ESM file that needs only Node.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCommand } from './run-command.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUTPUT = path.join(ROOT, 'release', 'relay');

runCommand(process.execPath, [path.join(ROOT, 'apps', 'relay', 'tools', 'build.mjs')], { cwd: ROOT });
fs.rmSync(OUTPUT, { recursive: true, force: true });
fs.mkdirSync(OUTPUT, { recursive: true });
fs.copyFileSync(path.join(ROOT, 'apps', 'relay', 'dist', 'relay.mjs'), path.join(OUTPUT, 'relay.mjs'));
console.log(`[pack-relay] built relay in ${OUTPUT}`);
