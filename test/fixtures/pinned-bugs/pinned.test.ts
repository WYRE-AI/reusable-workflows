import { expect, it } from 'vitest';

// Pinned bug: fails today, and fails CI as an unexpected pass once fixed.
it.fails('WYREAI-9999: fixture bug still open', () => {
  expect(1).toBe(2);
});

it('normal test', () => {
  expect(true).toBe(true);
});
