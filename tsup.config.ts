import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { defineConfig } from 'tsup';

// Optional Windows fallback for killing a process tree (taskkill is the primary
// path). Its binary is compiled at install time and is absent without Visual Studio
// C++ build tools. When compiled, it is bundled into dist/ so the portable kit
// carries it; when not, it stays an external dynamic import that fails softly.
const NATIVE_PROCESS_TREE = '@vscode/windows-process-tree';

function nativeProcessTreeBuilt(): boolean {
  try {
    const manifest = createRequire(import.meta.url).resolve(`${NATIVE_PROCESS_TREE}/package.json`);
    return existsSync(join(dirname(manifest), 'build', 'Release', 'windows_process_tree.node'));
  } catch {
    return false;
  }
}

// The CLI is bundled with its JavaScript dependencies so a portable USB kit does
// not inherit pnpm's source-tree symlinks or require a package manager. The
// optional pino-pretty transport is not used by Dispatcher; Node built-ins stay
// external, including node:sqlite below.
export default defineConfig({
  entry: {
    cli: 'src/cli/index.ts',
    'harness-cli': 'src/harness/cli.ts',
    index: 'src/index.ts',
  },
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  dts: true,
  sourcemap: true,
  clean: true,
  skipNodeModulesBundle: false,
  noExternal: ['commander', 'execa', 'js-yaml', 'pino', 'zod'],
  // esbuild has been observed to rewrite `node:sqlite` to the bare specifier
  // `sqlite` (which does not exist as an npm package) despite `platform: 'node'` -
  // explicitly listing it external, with the exact prefixed spelling, works around
  // that rewrite. Verified by inspecting dist/cli.js after build - see
  // docs/architecture.md.
  external: ['node:sqlite', ...(nativeProcessTreeBuilt() ? [] : [NATIVE_PROCESS_TREE])],
  banner: {
    js: '#!/usr/bin/env node',
  },
});
