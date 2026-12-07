import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import colorNames from 'color-name';
import postcss from 'postcss';
import parseValue from 'postcss-value-parser';

const hexColor = /^#(?:[\da-f]{3}|[\da-f]{4}|[\da-f]{6}|[\da-f]{8})$/i;
const colorFunction = /^(?:rgba?|hsla?|hwb|(?:ok)?lab|(?:ok)?lch|color|device-cmyk)$/i;
const colorProperty = /^(?:--color-.+|color|.+-color|background(?:-image)?|border(?:-[\w-]+)?|outline|(?:box|text)-shadow|text-decoration|text-emphasis|column-rule|fill|stroke|filter|backdrop-filter|mask(?:-image)?)$/i;

function literalColors(declaration) {
  const literals = [];
  const allowNamed = colorProperty.test(declaration.prop);
  parseValue(declaration.value).walk(node => {
    if (node.type === 'function') {
      if (node.value.toLowerCase() === 'url') return false;
      if (colorFunction.test(node.value)) {
        literals.push(parseValue.stringify(node));
        return false;
      }
    }
    if (node.type === 'word' && (hexColor.test(node.value)
      || (allowNamed && Object.hasOwn(colorNames, node.value.toLowerCase())))) {
      literals.push(node.value);
    }
  });
  return literals;
}

function declarationScope(declaration) {
  const scope = [];
  for (let node = declaration.parent; node.type !== 'root'; node = node.parent) {
    scope.unshift(node.type === 'atrule' ? `@${node.name} ${node.params}`.trimEnd() : node.selector);
  }
  return scope.join(' > ');
}

export function checkCss(source, file, baseline = []) {
  const remaining = baseline.map(entry => JSON.stringify(entry));
  const errors = [];
  postcss.parse(source, { from: file }).walkDecls(declaration => {
    const parent = declaration.parent;
    if (file === 'tailwind.css' && parent.type === 'atrule' && parent.name === 'theme'
      && parent.parent.type === 'root' && declaration.prop.startsWith('--color-')) return;
    const literals = literalColors(declaration);
    if (literals.length === 0) return;

    const entry = [declarationScope(declaration), declaration.prop, declaration.value];
    const allowed = remaining.indexOf(JSON.stringify(entry));
    if (allowed !== -1) {
      remaining.splice(allowed, 1);
      return;
    }
    const { line, column } = declaration.source.start;
    errors.push(`${file}:${line}:${column} ${declaration.prop}: ${literals.join(', ')} → var(--color-…) を参照してください。`);
  });
  for (const entry of remaining) {
    errors.push(`${file}: 未使用の既存例外を削除してください。 ${entry}`);
  }
  return errors;
}

export function checkOverviewCss(directory) {
  const baseline = JSON.parse(readFileSync(new URL('./css-token-baseline.json', import.meta.url), 'utf8'));
  const files = ['tailwind.css', ...readdirSync(resolve(directory, 'ui'), { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.css') && !/\.(?:test|fixture)\.css$/.test(entry.name))
    .map(entry => `ui/${entry.name}`).sort()];
  const errors = files.flatMap(file => checkCss(readFileSync(resolve(directory, file), 'utf8'), file, baseline[file]));
  for (const file of Object.keys(baseline)) {
    if (!files.includes(file)) errors.push(`${file}: 検査対象から外れたファイルの既存例外を削除してください。`);
  }
  return errors;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const errors = checkOverviewCss(fileURLToPath(new URL('../project-overview/', import.meta.url)));
  if (errors.length > 0) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
  }
}
