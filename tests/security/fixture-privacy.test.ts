import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const FIXTURES = join(process.cwd(), 'docs', 'fixtures', 'raw-probes');
// Matches both real paths (Users\\name, /home/name) and flattened ones (Users-name).
const HOME_PATH = /(?:Users|home)(?:[\\/]+|-)(?!example-user\b)[A-Za-z0-9._]+/;

describe('captured provider fixtures are pseudonymised before publication', () => {
  it.each(readdirSync(FIXTURES))('%s carries no personal home-directory path', (file) => {
    // latin1 keeps non-UTF-8 console noise in the captures readable as bytes.
    expect(readFileSync(join(FIXTURES, file), 'latin1')).not.toMatch(HOME_PATH);
  });
});
