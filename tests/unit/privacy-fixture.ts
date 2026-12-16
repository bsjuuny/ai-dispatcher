import { beforeEach, afterEach, vi } from 'vitest';
import * as http from '../../src/providers/local/local-http-client.js';

export const fixtureResponse = (json: unknown) => ({ status: 200, ok: true, text: '', json });
export const reply = (content: string, finish = 'stop') =>
  fixtureResponse({ choices: [{ finish_reason: finish, message: { content } }] });

export function mockPrivacyReviewer() {
  beforeEach(() => {
    vi.stubEnv('AI_DISPATCHER_PRIVACY_MODEL', 'test-reviewer');
    vi.stubEnv('AI_DISPATCHER_PRIVACY_PORT', '8080');
    vi.spyOn(http, 'localFetch').mockImplementation(async (_host, path) => {
      if (path === '/v1/models') return fixtureResponse({ data: [{ id: 'test-reviewer' }] });
      if (path === '/v1/chat/completions') return reply('{"verdict":"PASS","findings":[]}');
      throw new Error('Unexpected endpoint');
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });
}
