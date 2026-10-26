import { esc } from './code-display.ts';
import type { Schema } from 'effect';

type Json = Schema.Json;

const OPEN_DEPTH = 2;

const LEAF_CLASSES = new Map([['"', 'js'], ['t', 'jc'], ['f', 'jc'], ['n', 'jc']]);

function leafHTML(value: string | number | boolean | null): string {
  const text = JSON.stringify(value);

  return `<span class="${LEAF_CLASSES.get(text[0] ?? '') ?? 'jnum'}">${esc(text)}</span>`;
}

/** A JSON value as a tree, like Firefox's JSON viewer: each object and array folds, the first levels open. */
export function jsonHTML(value: Json, key: string | null = null, depth = 0): string {
  const label = key == null ? '' : `<span class="jk">${esc(key)}</span>: `;

  if (!(value instanceof Object)) return `<div class="jl">${label}${leafHTML(value)}</div>`;
  const entries: (readonly [string, Json])[] = Array.isArray(value) ? value.map((item: Json, i) => [String(i), item] as const) : Object.entries(value);

  if (!entries.length) return `<div class="jl">${label}<span class="jc">${Array.isArray(value) ? '[]' : '{}'}</span></div>`;
  const size = Array.isArray(value) ? `[ ${entries.length} ]` : `{ ${entries.length} }`;

  return `<details class="jt"${depth < OPEN_DEPTH ? ' open' : ''}><summary>${label}<span class="jc">${size}</span></summary>${entries.map(([k, v]) => jsonHTML(v, k, depth + 1)).join('')}</details>`;
}

function parsed(text: string): Json | undefined {
  const trimmed = text.trim();

  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return undefined;

  try {
    const value: Json = JSON.parse(trimmed);

    return value;
  } catch {
    return undefined;
  }
}

/** Output as the page shows it: JSON as a tree, each line that is a JSON object or array as its own tree, the rest as it is. */
export function outputHTML(text: string): string {
  const whole = parsed(text);

  if (whole !== undefined) return jsonHTML(whole);
  const blocks: string[] = [];
  let plain: string[] = [];

  const flush = (): void => {
    if (plain.length) blocks.push(`<pre class="plain">${esc(plain.join('\n'))}</pre>`);
    plain = [];
  };

  for (const line of text.replace(/\n$/, '').split('\n')) {
    const value = parsed(line);

    if (value === undefined) plain.push(line);
    else { flush(); blocks.push(jsonHTML(value, null, OPEN_DEPTH - 1)); }
  }

  flush();

  return blocks.join('');
}
