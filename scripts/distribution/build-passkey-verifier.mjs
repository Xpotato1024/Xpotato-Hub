import {
  mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { isBuiltin } from 'node:module';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

const repo = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const entry = 'apps/local-hub/passkey-verifier-source.mjs';

function readJson(path) {
  return JSON.parse(readFileSync(join(repo, path), 'utf8'));
}

async function bundle(format, filename) {
  const result = await build({
    absWorkingDir: repo,
    entryPoints: [entry],
    outfile: filename,
    bundle: true,
    write: false,
    metafile: true,
    platform: 'node',
    target: 'node22',
    format,
    legalComments: 'inline',
    // CommonJS dependencies in the ESM bundle can still load Node built-ins.
    ...(format === 'esm' && {
      banner: { js: "import { createRequire as __hubCreateRequire } from 'node:module'; const require = __hubCreateRequire(import.meta.url);" },
    }),
  });
  const output = result.metafile.outputs[filename];
  for (const { path } of output.imports) {
    if (!isBuiltin(path)) throw new Error(`Unexpected bundle import: ${path}`);
  }
  return { bytes: result.outputFiles[0].contents, inputs: Object.keys(output.inputs) };
}

function licenseFiles(inputs) {
  const lock = readJson('package-lock.json');
  const roots = new Set();
  for (const path of inputs) {
    if (path === entry) continue;
    const match = /^((?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+)\//u.exec(path);
    if (!match) throw new Error(`Unexpected bundle input: ${path}`);
    roots.add(match[1]);
  }

  const notices = [];
  const packages = [...roots].sort().map(path => {
    const { name, version, license } = readJson(`${path}/package.json`);
    const pinned = lock.packages[path];
    if (!pinned?.integrity || pinned.version !== version || typeof license !== 'string' || !license) {
      throw new Error(`Unverified package or license metadata: ${path}`);
    }
    const files = readdirSync(join(repo, path), { withFileTypes: true })
      .filter(file => file.isFile() && /^(?:licen[cs]e|copying|notice|copyright)/iu.test(file.name))
      .map(file => file.name).sort();
    if (!files.some(file => /^(?:licen[cs]e|copying)/iu.test(file))) {
      throw new Error(`Missing upstream license text: ${path}`);
    }
    for (const file of files) {
      const notice = readFileSync(join(repo, path, file), 'utf8');
      notices.push(`===== ${name}@${version} (${path}/${file}) =====\n${notice}\n`);
    }
    return { name, version, license, path, integrity: pinned.integrity, files };
  });
  return {
    'passkey-verifier-licenses.json': JSON.stringify({ packages }, null, 2) + '\n',
    'passkey-verifier-NOTICES.txt': notices.join('\n'),
  };
}

async function main() {
  const [directory, ...extra] = process.argv.slice(2);
  if (!isAbsolute(directory ?? '') || extra.length) throw new Error('Provide an absolute build directory.');
  const parent = realpathSync(directory);
  const fromRepo = relative(repo, parent);
  if (!fromRepo || (!isAbsolute(fromRepo) && fromRepo !== '..' && !fromRepo.startsWith(`..${sep}`))) {
    throw new Error('The build directory must be outside the repository.');
  }
  if (!statSync(parent).isDirectory()) throw new Error('The build directory must already exist.');

  const cjs = await bundle('cjs', 'passkey-verifier.cjs');
  const esm = await bundle('esm', 'passkey-verifier.mjs');
  const files = {
    'passkey-verifier.cjs': cjs.bytes,
    'passkey-verifier.mjs': esm.bytes,
    ...licenseFiles([...cjs.inputs, ...esm.inputs]),
  };
  const output = join(parent, 'passkey-verifier');
  mkdirSync(output);
  try {
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(output, name), content, { flag: 'wx' });
    }
  } catch (error) {
    rmSync(output, { recursive: true });
    throw error;
  }
}

await main();
