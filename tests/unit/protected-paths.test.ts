import { describe, expect, it } from 'vitest';
import { findProtectedPaths, matchesProtectedPath } from '../../src/safety/protected-paths.js';

describe('protected path matching', () => {
  it('covers everything under a directory pattern but not look-alike names', () => {
    expect(matchesProtectedPath('auth/session.ts', 'auth/**')).toBe(true);
    expect(matchesProtectedPath('Auth/deep/session.ts', 'auth/**')).toBe(true);
    expect(matchesProtectedPath('authors.md', 'auth/**')).toBe(false);
    expect(matchesProtectedPath('.githubx/a', '.github/**')).toBe(false);
    expect(matchesProtectedPath('database\\migrations\\1.sql', 'database/migrations/')).toBe(true);
  });

  it('supports exact files and wildcards anchored at the repository root', () => {
    expect(matchesProtectedPath('production.yml', 'production.yml')).toBe(true);
    expect(matchesProtectedPath('app/production.yml', 'production.yml')).toBe(false);
    expect(matchesProtectedPath('app/production.yml', '**/production.yml')).toBe(true);
    expect(matchesProtectedPath('production.yml', '**/production.yml')).toBe(true);
    expect(matchesProtectedPath('keys/a.pem', 'keys/*.pem')).toBe(true);
    expect(matchesProtectedPath('keys/sub/a.pem', 'keys/*.pem')).toBe(false);
    expect(findProtectedPaths(['a.ts', 'payment/x', 'payment/x'], ['payment/**'])).toEqual(['payment/x']);
  });
});
