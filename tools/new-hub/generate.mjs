#!/usr/bin/env node
/**
 * Generate a hub setup script from a profile JSON, with the REAL setup-wizard
 * generator (src/app/utils/scriptGenerator.ts) -- no second copy of the compose/.env logic.
 *
 *   node tools/new-hub/generate.mjs <profile.json> <outDir>
 *
 * Writes <outDir>/citinet-setup.ps1 (or .sh) and <outDir>/hub-secrets.json (the generated
 * admin password + secrets, kept so the hub's "eye in the sky" sheet can be built from them).
 * Never contacts the cert broker or the public registry: certSecret is a local placeholder,
 * so the hub is unlisted and has no public hostname until you opt in deliberately.
 */
import { build } from 'esbuild';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..', '..');
const [profilePath, outDirArg] = process.argv.slice(2);
if (!profilePath || !outDirArg) {
  console.error('usage: node tools/new-hub/generate.mjs <profile.json> <outDir>');
  process.exit(1);
}
const outDir = resolve(outDirArg);
mkdirSync(outDir, { recursive: true });
const profile = JSON.parse(readFileSync(profilePath, 'utf8'));

// Bundle scriptGenerator.ts, resolving Vite's "?raw" imports as plain strings.
const rawPlugin = {
  name: 'raw',
  setup(b) {
    b.onResolve({ filter: /\?raw$/ }, (a) => ({
      path: resolve(a.resolveDir, a.path.replace(/\?raw$/, '')),
      namespace: 'raw',
    }));
    b.onLoad({ filter: /.*/, namespace: 'raw' }, (a) => ({
      contents: `export default ${JSON.stringify(readFileSync(a.path, 'utf8'))};`,
      loader: 'js',
    }));
  },
};
const bundle = join(outDir, '.generator.bundle.mjs');
await build({
  entryPoints: [join(repo, 'src/app/utils/scriptGenerator.ts')],
  bundle: true, format: 'esm', platform: 'node', outfile: bundle, plugins: [rawPlugin], logLevel: 'error',
});
const gen = await import(pathToFileURL(bundle).href + '?t=' + Date.now());

// Secrets are generated once and reused on re-runs, so regenerating the script never
// changes a hub's identity (a changed JWT/DB secret on an existing data folder would lock it out).
const secretsFile = join(outDir, 'hub-secrets.json');
let saved = existsSync(secretsFile) ? JSON.parse(readFileSync(secretsFile, 'utf8')) : null;
if (!saved) {
  saved = {
    secrets: gen.generateSecrets(),
    adminPassword: randomBytes(12).toString('base64url'),
    certSecret: randomBytes(32).toString('hex'), // placeholder: never claimed with the broker
  };
  writeFileSync(secretsFile, JSON.stringify(saved, null, 2));
}

const config = {
  hubName: profile.name,
  hubSlug: profile.slug,
  hubLocation: profile.location ?? '',
  hubDescription: profile.description ?? '',
  visibility: 'local',
  adminUsername: profile.adminUsername ?? 'admin',
  adminPassword: saved.adminPassword,
  secrets: saved.secrets,
  certSecret: saved.certSecret,
  generatedAt: new Date().toISOString(),
  enableAi: !!profile.enableAi,
  enableComms: !!profile.enableComms,
  ports: profile.ports,
  hubDir: profile.hubDir,
  hubFocus: profile.hubFocus,
  enabledApps: profile.enabledApps ?? null,
};
const os = profile.os ?? 'windows';
const script = gen.generateSetupScript(config, os);
const name = os === 'windows' ? 'citinet-setup.ps1' : 'citinet-setup.sh';
// Windows PowerShell 5.1 needs a UTF-8 BOM (same as downloadSetupScript); bash must not have one.
writeFileSync(join(outDir, name), (os === 'windows' ? '﻿' : '') + script, 'utf8');
console.log('wrote', join(outDir, name));
console.log('secrets kept in', secretsFile);
