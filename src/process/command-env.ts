/**
 * Variables for commands that run repository or AI-written code. Only what a
 * build or test tool needs to start is passed on; keys and tokens are not.
 */
const ALLOWED = [
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'OS',
  'TEMP', 'TMP', 'TMPDIR',
  'HOME', 'HOMEDRIVE', 'HOMEPATH', 'USERPROFILE', 'USERNAME', 'USER', 'LOGNAME', 'SHELL',
  'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'ALLUSERSPROFILE',
  'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)', 'COMMONPROGRAMW6432',
  'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TERM', 'CI', 'NO_COLOR', 'FORCE_COLOR',
  'PNPM_HOME', 'COREPACK_HOME', 'JAVA_HOME', 'GOPATH', 'GOROOT', 'CARGO_HOME', 'RUSTUP_HOME', 'ANDROID_HOME', 'DOTNET_ROOT',
];

export function commandEnvironment(extra: readonly string[] = [], source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  // Windows variable names are case-insensitive, so compare in upper case and keep the original spelling.
  const allowed = new Set([...ALLOWED, ...extra].map((name) => name.toUpperCase()));
  const environment = Object.fromEntries(Object.entries(source).filter(([name]) => allowed.has(name.toUpperCase())));
  // A file in the worktree must not stand in for a tool on PATH.
  if (process.platform === 'win32') environment['NoDefaultCurrentDirectoryInExePath'] = '1';
  return environment;
}

/** Project wrappers are meant to run from the working directory, so name them by path. */
export function projectWrapper(file: string): string {
  return process.platform === 'win32' && /^(?:gradlew|mvnw)(?:\.bat|\.cmd)?$/i.test(file) ? `.\\${file}` : file;
}
