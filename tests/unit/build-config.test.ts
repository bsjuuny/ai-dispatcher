import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import config from '../../tsup.config.js';

const NATIVE = '@vscode/windows-process-tree';

function nativeBinaryBuilt(): boolean {
  try {
    const manifest = createRequire(import.meta.url).resolve(`${NATIVE}/package.json`);
    return existsSync(join(dirname(manifest), 'build', 'Release', 'windows_process_tree.node'));
  } catch {
    return false;
  }
}

describe('build configuration', () => {
  it('leaves the optional native module out of the bundle only when it was not compiled', () => {
    // Without C++ build tools the optional dependency installs but has no binary;
    // bundling it then fails the whole build.
    const external = (config as { external?: Array<string | RegExp> }).external ?? [];
    expect(external.includes(NATIVE)).toBe(!nativeBinaryBuilt());
  });
});
