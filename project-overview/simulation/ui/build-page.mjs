import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const UI_DIR = path.dirname(fileURLToPath(import.meta.url));
const SIMULATION_DIR = path.resolve(UI_DIR, "..");
const PROJECT_DIR = path.resolve(SIMULATION_DIR, "..");
const ENTRY_MODULE = path.join(UI_DIR, "lab.mjs");
const SHARED_STYLESHEET = path.join(PROJECT_DIR, "styles.css");
const LOCAL_STYLESHEET = path.join(UI_DIR, "lab.css");
const OUTPUT_PAGE = path.join(UI_DIR, "index.html");

const IMPORT_DECLARATIONS = [
  /\bimport\s+(?!\()([^;]*?\s+from\s*)(["'])([^"']+)\2\s*;?/g,
  /\bimport\s*(["'])([^"']+)\1\s*;?/g,
  /\bexport\s+([^;]*?\s+from\s*)(["'])([^"']+)\2\s*;?/g,
];

function moduleToken(modulePath) {
  const relativePath = path.relative(SIMULATION_DIR, modulePath).split(path.sep).join("/");
  return `@offline/${relativePath}`;
}

function assertInsideSimulation(modulePath) {
  const relativePath = path.relative(SIMULATION_DIR, modulePath);
  if (relativePath === ".." || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) {
    throw new Error(`Standalone module import escapes the simulation directory: ${modulePath}`);
  }
}

function resolveLocalImport(importer, specifier) {
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
    throw new Error(`Standalone modules must use relative imports; found ${JSON.stringify(specifier)} in ${importer}`);
  }
  const resolvedPath = path.resolve(path.dirname(importer), specifier);
  assertInsideSimulation(resolvedPath);
  if (!/\.(?:mjs|js)$/.test(resolvedPath)) {
    throw new Error(`Standalone module import must name a JavaScript module: ${specifier}`);
  }
  return resolvedPath;
}

function importRanges(source) {
  const ranges = [];
  for (const pattern of IMPORT_DECLARATIONS) {
    pattern.lastIndex = 0;
    for (const match of source.matchAll(pattern)) {
      const specifier = match[match.length - 1];
      const start = match.index + match[0].lastIndexOf(specifier);
      ranges.push({ start, end: start + specifier.length, specifier });
    }
  }
  ranges.sort((left, right) => left.start - right.start);
  for (let index = 1; index < ranges.length; index += 1) {
    if (ranges[index].start < ranges[index - 1].end) {
      throw new Error("Could not read a static module import without overlap.");
    }
  }
  return ranges;
}

async function collectModuleGraph() {
  const modules = new Map();

  async function visit(modulePath) {
    if (modules.has(modulePath)) return;
    assertInsideSimulation(modulePath);
    const source = await readFile(modulePath, "utf8");
    const ranges = importRanges(source);
    const dependencies = ranges.map(({ specifier }) => ({
      specifier,
      modulePath: resolveLocalImport(modulePath, specifier),
    }));
    modules.set(modulePath, { source, ranges, dependencies });
    for (const dependency of dependencies) await visit(dependency.modulePath);
  }

  await visit(ENTRY_MODULE);
  return modules;
}

function embeddedModuleSource(modulePath, module) {
  let output = "";
  let cursor = 0;
  for (const range of module.ranges) {
    output += module.source.slice(cursor, range.start);
    output += moduleToken(resolveLocalImport(modulePath, range.specifier));
    cursor = range.end;
  }
  return output + module.source.slice(cursor);
}

function dataModule(source) {
  return `data:text/javascript;base64,${Buffer.from(source, "utf8").toString("base64")}`;
}

function assertSelfContainedStyles(styles) {
  if (/@import\b/i.test(styles) || /url\s*\(\s*["']?(?!data:|#)/i.test(styles)) {
    throw new Error("Standalone page styles must not reference external or separate files.");
  }
}

function faviconDataUrl() {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#583ca4"/><path d="M8 9h16v4H8zm0 7h11v4H8zm0 7h16v2H8z" fill="#fff"/></svg>';
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

export async function renderPage() {
  const [modules, sharedStyles, localStyles] = await Promise.all([
    collectModuleGraph(),
    readFile(SHARED_STYLESHEET, "utf8"),
    readFile(LOCAL_STYLESHEET, "utf8"),
  ]);
  const styles = `${sharedStyles}\n\n${localStyles}`;
  assertSelfContainedStyles(styles);

  const importMap = Object.fromEntries(
    [...modules.entries()]
      .sort(([left], [right]) => moduleToken(left).localeCompare(moduleToken(right)))
      .map(([modulePath, module]) => [
        moduleToken(modulePath),
        dataModule(embeddedModuleSource(modulePath, module)),
      ]),
  );

  return `<!doctype html>
<html lang="ja">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="description" content="合成イベントを使ってレビュー状態をローカルで確認します。">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'">
    <link rel="icon" href="${faviconDataUrl()}">
    <title>レビュー状態の確認 | 合成レビューラボ</title>
    <style>
${styles}
    </style>
    <script type="importmap">${JSON.stringify({ imports: importMap })}</script>
  </head>
  <body class="lab-page">
    <main id="review-lab" aria-label="合成レビューの状態"></main>
    <script type="module">
      import { mountReviewLab } from "${moduleToken(ENTRY_MODULE)}";
      mountReviewLab(document.querySelector("#review-lab"));
    </script>
  </body>
</html>
`;
}

export async function buildPage() {
  const html = await renderPage();
  await writeFile(OUTPUT_PAGE, html, "utf8");
  return OUTPUT_PAGE;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildPage().then((outputPath) => {
    process.stdout.write(`Wrote ${outputPath}\n`);
  }).catch((error) => {
    process.stderr.write(`${error.stack ?? error}\n`);
    process.exitCode = 1;
  });
}
