// Setup's Save bar on a phone: it once stuck at the tab bar, under the docked "Chat with Director" bar, so Save
// (renaming a project, autonomy, ...) could not be seen or tapped. Inside a project it must stop above the dock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');

/** The declarations of the first top-level rule (outside any @media) with exactly this selector. */
function topRule(selector: string): string | undefined {
  let depth = 0;
  for (let i = 0; i < css.length; i++) {
    if (css[i] === '{') {
      if (depth === 0) {
        const start = Math.max(css.lastIndexOf('}', i), css.lastIndexOf('*/', i) + 1) + 1;
        const sel = css.slice(start, i).replace(/\/\*[\s\S]*?\*\//g, '').trim();
        if (sel === selector) return css.slice(i + 1, css.indexOf('}', i));
      }
      depth++;
    } else if (css[i] === '}') depth--;
  }
  return undefined;
}

test('the Save bar in a project stops above the docked chat bar on a phone', () => {
  const rule = topRule('.in-project .save-bar');
  assert.ok(rule, 'no top-level ".in-project .save-bar" rule in styles.css');
  const bottom = /bottom:\s*([^;]+);/.exec(rule!)?.[1] ?? '';
  assert.match(bottom, /var\(--chatdock\)/, `.in-project .save-bar bottom is "${bottom}": it must clear --chatdock`);
  assert.match(bottom, /var\(--chrome-bottom\)/, 'and the tab bar under the dock');
});
