import { describe, expect, it } from 'vitest';
import { classify } from './math.js';

describe('classify', () => {
  it('handles positive numbers', () => {
    expect(classify(3)).toBe('positive');
  });
});
