import { describe, expect, it } from 'vitest';
import { runMockDemo } from '../../examples/mock-demo.js';

describe('offline mock demo', () => {
  it('blocks a change that fails quality, and commits only what the reviewer saw', async () => {
    const { blocked, reviewed } = await runMockDemo(() => undefined);

    expect(blocked.status).toBe('FAILED');
    expect(blocked.committed).toEqual([]);
    expect(blocked.reviewPrompts).toEqual([]);

    expect(reviewed.phase).toBe('WAITING_HUMAN');
    expect(reviewed.committed).toEqual(['discount.mjs']);
    expect(reviewed.reviewPrompts).toHaveLength(2);
    expect(reviewed.reviewPrompts[1]).toContain('Math.min');
  }, 120_000);
});
