// Every element the code looks up must exist in the page, with no duplicates.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const html = readFileSync('index.html', 'utf8');
const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);

const sources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sources(join(dir, e.name)) : e.name.endsWith('.ts') && e.name !== 'viewer.ts' ? [join(dir, e.name)] : [],
  );

describe('index.html', () => {
  it('has no duplicate ids', () => {
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
  });

  it('contains every id the code asks for', () => {
    const wanted = sources('src').flatMap((file) =>
      [...readFileSync(file, 'utf8').matchAll(/(?:\$(?:<[^>]+>)?|getElementById)\('([a-z][a-z0-9-]*)'\)/g)].map((m) => m[1]),
    );
    expect(wanted.length).toBeGreaterThan(40);
    expect([...new Set(wanted)].filter((id) => !ids.includes(id))).toEqual([]);
  });
});
