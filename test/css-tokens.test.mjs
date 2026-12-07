import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkCss, checkOverviewCss } from '../scripts/check-css-tokens.mjs';

test('共有トークン、テーマ宣言、色ではない文字列を許可する', () => {
  const css = `
    @theme static { --color-accent: #583ca4; }
    @layer components {
      #fade {
        color: var(--color-accent, currentColor);
        background: color-mix(in srgb, var(--color-accent), transparent);
        mask-image: url(#fade);
        content: "#fff red rgb(20 10 30)";
        grid-area: red;
        /* background: #001122; */
      }
    }`;
  assert.deepEqual(checkCss(css, 'tailwind.css'), []);
});

test('ネストとフォールバック内の色をファイルと位置付きで報告する', () => {
  const css = [
    '@media (hover: hover) {',
    '  .badge {',
    '    color: var(--color-ink, #1234);',
    '    background: linear-gradient(RebeccaPurple, RGB(10 20 30 / .5));',
    '    border: 1px solid #abcdef99;',
    '    --color-badge: oklch(60% .2 30);',
    '  }',
    '}',
  ].join('\n');
  const errors = checkCss(css, 'ui/badge.css');
  assert.equal(errors.length, 4);
  assert.match(errors[0], /^ui\/badge\.css:3:5 .*#1234/);
  assert.match(errors[1], /RebeccaPurple, RGB\(10 20 30 \/ \.5\)/);
  assert.match(errors[2], /#abcdef99/);
  assert.match(errors[3], /oklch\(60% \.2 30\)/);
  assert.equal(checkCss('@theme { --color-accent: #fff; }', 'ui/badge.css').length, 1);
  assert.equal(checkCss('@theme { --badge: #fff; }', 'tailwind.css').length, 1);
});

test('既存例外を同じ宣言に一度だけ使い、未使用の例外を報告する', () => {
  const baseline = [['.legacy', 'color', '#fff']];
  assert.deepEqual(checkCss('.legacy { color: #fff; }', 'ui/badge.css', baseline), []);
  assert.equal(checkCss('.legacy { color: #fff; color: #fff; }', 'ui/badge.css', baseline).length, 1);
  assert.equal(checkCss('@media print { .legacy { color: #fff; } }', 'ui/badge.css', baseline).length, 2);
  assert.match(checkCss('.legacy { color: var(--color-paper); }', 'ui/badge.css', baseline)[0], /未使用/);
});

test('Project Overview の現行 CSS が既存例外の範囲内に収まる', () => {
  assert.deepEqual(checkOverviewCss(fileURLToPath(new URL('../project-overview/', import.meta.url))), []);
});
