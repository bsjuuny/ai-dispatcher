/**
 * Matching for the Harness `pull_request.protected_paths` setting. Patterns are
 * anchored at the repository root. `*` stays within one path segment, `**` crosses
 * segments, and a pattern naming a directory covers everything below it. Matching
 * ignores case so that `Auth/` cannot slip past `auth/**` on a case-insensitive
 * file system.
 */
export function matchesProtectedPath(file: string, pattern: string): boolean {
  const path = normalize(file);
  const glob = normalize(pattern).replace(/(\/\*\*)+$/, '').replace(/\/+$/, '');
  if (!glob) return false;
  const source = glob
    .split(/(\*\*\/|\*\*|\*)/)
    .map((part) => {
      if (part === '**/') return '(?:.*/)?';
      if (part === '**') return '.*';
      if (part === '*') return '[^/]*';
      return part.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('');
  return new RegExp(`^${source}(?:/.*)?$`, 'i').test(path);
}

export function findProtectedPaths(files: string[], patterns: string[]): string[] {
  return [...new Set(files.filter((file) => patterns.some((pattern) => matchesProtectedPath(file, pattern))))];
}

function normalize(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\.\//, '');
}
