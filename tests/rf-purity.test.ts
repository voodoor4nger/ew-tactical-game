/**
 * Static guard for the hard requirements on src/rf/: pure physics that runs unchanged
 * on the main thread, in a Web Worker and under Vitest.
 *  - imports only from src/data/types, src/terrain/sample and other src/rf files;
 *  - no DOM, PixiJS or worker globals, no Math.random(), no clocks.
 * The sources are read as raw text through Vite's import.meta.glob.
 */
import { describe, expect, it } from 'vitest';

const RF_SOURCES = import.meta.glob<string>('../src/rf/*.ts', {
  query: '?raw',
  import: 'default',
  eager: true,
});

const EXPECTED_FILES = [
  'antenna.ts',
  'diffraction.ts',
  'fresnel.ts',
  'fspl.ts',
  'linkBudget.ts',
  'noise.ts',
  'profile.ts',
  'shadowing.ts',
  'vegetation.ts',
];

const FORBIDDEN_TOKENS = [
  'Math.random',
  'Date.now',
  'new Date',
  'performance.',
  'window',
  'document',
  'navigator',
  'globalThis',
  'self.',
  'postMessage',
  'importScripts',
  'pixi',
  'console.',
  'setTimeout',
  'setInterval',
  'requestAnimationFrame',
  'localStorage',
  'fetch(',
];

function fileName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

/** Source with block comments, line comments and string contents removed. */
function codeOnly(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '')
    .replace(/`(?:\\.|[^`\\])*`/g, '``')
    .replace(/'(?:\\.|[^'\\])*'/g, "''");
}

describe('src/rf purity', () => {
  const files = Object.keys(RF_SOURCES).map(fileName).sort();

  it('contains the eight physics modules', () => {
    for (const expected of EXPECTED_FILES) expect(files).toContain(expected);
  });

  it('imports only from data/types, terrain/sample and other rf files', () => {
    for (const [path, source] of Object.entries(RF_SOURCES)) {
      const withoutComments = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      const specifiers = [...withoutComments.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
      const bareImports = [...withoutComments.matchAll(/\bimport\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
      const dynamicImports = [...withoutComments.matchAll(/\bimport\s*\(/g)];
      expect(dynamicImports.length, `${path}: dynamic import`).toBe(0);
      for (const specifier of [...specifiers, ...bareImports]) {
        const allowed =
          specifier === '../data/types' ||
          specifier === '../terrain/sample' ||
          (specifier.startsWith('./') && files.includes(`${specifier.slice(2)}.ts`));
        expect(allowed, `${path} imports "${specifier}"`).toBe(true);
      }
    }
  });

  it('uses no DOM, rendering, worker, clock or random globals', () => {
    for (const [path, source] of Object.entries(RF_SOURCES)) {
      const code = codeOnly(source);
      for (const token of FORBIDDEN_TOKENS) {
        expect(code.includes(token), `${path} uses "${token}"`).toBe(false);
      }
    }
  });

  it('has no "any" types and no mutable module-level state', () => {
    for (const [path, source] of Object.entries(RF_SOURCES)) {
      const code = codeOnly(source);
      expect(/(:\s*any\b|\bas\s+any\b|<any>)/.test(code), `${path} uses any`).toBe(false);
      // module-level bindings must be const (no let / var at column 0)
      expect(/^(export\s+)?(let|var)\s/m.test(code), `${path} has module-level let/var`).toBe(false);
    }
  });
});
