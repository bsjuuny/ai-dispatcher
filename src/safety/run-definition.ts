import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

/**
 * What decides what an approved command really does: package scripts, lock files,
 * tool settings and wrappers. Test sources and helpers are not included.
 */
export interface RunDefinition {
  scripts?: Record<string, string>;
  files: Record<string, string>;
}

const FILES = [
  // Read instead of package.json by some package managers.
  'package.yaml', 'package.json5', 'deno.json', 'deno.jsonc', 'bunfig.toml', '.yarnrc', '.pnpmfile.mjs',
  'GNUmakefile', '.justfile', 'Taskfile.yaml', 'Taskfile.dist.yml', 'Taskfile.dist.yaml', '.cargo/config.toml', '.cargo/config',
  'rust-toolchain', 'rust-toolchain.toml', 'go.work', 'gradle.properties', 'gradle/wrapper/gradle-wrapper.properties',
  'gradle/wrapper/gradle-wrapper.jar', '.mvn/maven.config', '.mvn/jvm.config', '.mvn/wrapper/maven-wrapper.properties',
  '.pytest.ini', 'pytest.toml', 'tox.toml', '.eslintrc.yaml', 'vitest.workspace.ts', 'vitest.workspace.js', 'vitest.workspace.json',
  '.mocharc.js', '.mocharc.cjs', '.mocharc.json', '.mocharc.yml',
  'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb',
  'poetry.lock', 'uv.lock', 'Pipfile.lock', 'Cargo.lock', 'go.sum',
  '.npmrc', '.yarnrc.yml', '.pnpmfile.cjs', 'pnpm-workspace.yaml', 'tsconfig.json', 'tsup.config.ts',
  ...['vitest.config', 'vite.config', 'jest.config', 'eslint.config', 'babel.config'].flatMap((name) =>
    ['js', 'mjs', 'cjs', 'ts', 'mts', 'cts', 'json'].map((extension) => `${name}.${extension}`)),
  '.eslintrc', '.eslintrc.js', '.eslintrc.cjs', '.eslintrc.json', '.eslintrc.yml',
  'Makefile', 'makefile', 'justfile', 'Taskfile.yml', 'pyproject.toml', 'setup.py', 'setup.cfg', 'tox.ini',
  'pytest.ini', 'conftest.py', 'Cargo.toml', 'build.rs', 'go.mod', 'gradlew', 'gradlew.bat', 'build.gradle',
  'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts', 'mvnw', 'mvnw.cmd', 'pom.xml',
];
// Windows looks in the working directory first, so a file named like the tool replaces it.
const WRAPPER_EXTENSIONS = ['', '.cmd', '.bat', '.exe', '.com', '.js', '.jse', '.vbs', '.vbe', '.wsf', '.wsh', '.msc', '.ps1'];
/** package.json keys besides `scripts` that can make a tool load code. */
const TOOL_KEYS = ['jest', 'eslintConfig', 'babel', 'mocha'];
const MANIFEST = 'package.json';
const SKIPPED_DIRECTORIES = new Set(['node_modules', 'dist', 'build', 'coverage']);

export function runDefinition(directory: string, commands: string[][]): RunDefinition {
  const root = resolve(directory);
  const files: Record<string, string> = {};
  const add = (path: string): void => {
    const absolute = resolve(root, path);
    const name = relative(root, absolute).replace(/\\/g, '/');
    if (!name || name.startsWith('..') || isAbsolute(name)) return;
    const content = readIfFile(absolute);
    if (content !== undefined) files[name] = digest(content);
  };

  for (const name of FILES) add(name);
  for (const [file, ...args] of commands) {
    if (!file) continue;
    if (!/[\\/]/.test(file)) for (const extension of WRAPPER_EXTENSIONS) add(`${file}${extension}`);
    add(file);
    for (const argument of args) add(argument.replace(/^--?[\w-]+=/, ''));
  }

  const scripts: Record<string, string> = {};
  let hasScripts = false;
  const readManifest = (directoryName: string): Record<string, unknown> | undefined => {
    const name = directoryName ? `${directoryName}/${MANIFEST}` : MANIFEST;
    const content = readIfFile(join(root, name));
    if (content === undefined) return undefined;
    try {
      const manifest = JSON.parse(content) as Record<string, unknown>;
      const prefix = directoryName ? `${directoryName}: ` : '';
      for (const [key, body] of Object.entries((manifest['scripts'] ?? {}) as Record<string, string>)) scripts[`${prefix}${key}`] = body;
      for (const key of TOOL_KEYS) if (manifest[key] !== undefined) scripts[`${prefix}[${key}]`] = JSON.stringify(manifest[key]);
      hasScripts = true;
      return manifest;
    } catch {
      files[name] = digest(content);
      return undefined;
    }
  };

  const manifest = readManifest('');
  // A workspace runs the scripts of its member packages too.
  if (manifest?.['workspaces'] !== undefined || /^packages\s*:/m.test(readIfFile(join(root, 'pnpm-workspace.yaml')) ?? '')) {
    for (const member of memberDirectories(root)) {
      readManifest(member);
      for (const other of ['package.yaml', 'package.json5']) add(`${member}/${other}`);
    }
  }
  return hasScripts ? { scripts, files } : { files };
}

function memberDirectories(root: string, directory = '', depth = 0): string[] {
  if (depth >= 4) return [];
  let entries;
  try {
    entries = readdirSync(join(root, directory), { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !SKIPPED_DIRECTORIES.has(entry.name))
    .flatMap((entry) => {
      const member = directory ? `${directory}/${entry.name}` : entry.name;
      return [member, ...memberDirectories(root, member, depth + 1)];
    });
}

/**
 * Names that are new or differ compared with `approved`. A removed package.json
 * counts too: the package manager would then read another definition.
 */
export function changedSince(approved: RunDefinition, current: RunDefinition): string[] {
  const hasManifest = (definition: RunDefinition): boolean => definition.scripts !== undefined || definition.files[MANIFEST] !== undefined;
  return [
    ...(hasManifest(approved) && !hasManifest(current) ? [`${MANIFEST} (removed)`] : []),
    ...Object.entries(current.scripts ?? {}).filter(([name, body]) => approved.scripts?.[name] !== body).map(([name]) => `package.json script "${name}"`),
    ...Object.entries(current.files).filter(([name, hash]) => approved.files[name] !== hash).map(([name]) => name),
  ];
}

function readIfFile(path: string): string | undefined {
  try {
    // Line endings differ between a checkout and a worktree on Windows.
    return statSync(path).isFile() ? readFileSync(path, 'latin1').replace(/\r\n/g, '\n') : undefined;
  } catch {
    return undefined;
  }
}

function digest(content: string): string {
  return createHash('sha256').update(content, 'latin1').digest('hex').slice(0, 16);
}
