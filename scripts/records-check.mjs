// Budget the present. Historical ADRs and primary evidence are not a reading path.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const errors = [];
const pages = new Map();

function collect(dir) {
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory() && dir && path !== 'docs/sources/evidence') collect(path);
    if (!entry.isFile() || !/\.md$/i.test(path)) continue;
    if (/^docs\/decisions\/(?:000[1-9]|001[01])-[^/]+\.md$/.test(path)) continue;
    pages.set(path, readFileSync(join(root, path)));
  }
}

collect('');
collect('docs');

function budget(label, bytes, limit) {
  console.log(`${label}: ${bytes} / ${limit} B`);
  if (bytes > limit) errors.push(`${label}: reduce by ${bytes - limit} B`);
}

const entrance = {
  'AGENTS.md': 4_000,
  'docs/STATE.md': 4_000,
  'README.md': 5_000,
  'docs/architecture.md': 12_000,
};

for (const [path, cap] of Object.entries(entrance)) {
  const page = pages.get(path);
  if (!page || !page.toString().trim()) {
    errors.push(`${path}: missing or empty`);
    continue;
  }
  budget(path, page.length, cap);

  // Entrance convention: ordinary inline relative links to Markdown files.
  // This is a route check, not a Markdown parser or a heading/link crawler.
  for (const [, target] of page.toString().matchAll(/\]\(([^()\s#]+\.md)(?:#[^()\s]*)?\)/g)) {
    if (/^[a-z][a-z\d+.-]*:/i.test(target)) continue;
    const file = resolve(root, dirname(path), target);
    if (!statSync(file, { throwIfNoEntry: false })?.isFile()) {
      errors.push(`${path}: missing destination ${target}`);
    }
  }
}

let total = 0;
for (const [path, page] of pages) {
  total += page.length;
  if (path.startsWith('docs/decisions/')) budget(path, page.length, 3_000);
}

const start = (pages.get('AGENTS.md')?.length ?? 0) + (pages.get('docs/STATE.md')?.length ?? 0);
console.log(`Routine start: ${start} B`);
// Raised 100,000 -> 115,000 B on 2027-01-02 at owner request for two bounded living docs:
// docs/technology-notes.md (site/transport gotchas) and docs/improve.md (workflow rules), entered from AGENTS.md.
budget('Maintained prose', total, 115_000);

if (errors.length) {
  console.error(`records:check failed:\n${errors.join('\n')}`);
  process.exitCode = 1;
}
