import { describe, it, expect } from 'vitest';
import { shouldRestartOnPrevious } from '../previous';

describe('shouldRestartOnPrevious', () => {
  it('restarts a song that has played more than 3 s', () => {
    expect(shouldRestartOnPrevious(3.5)).toBe(true);
    expect(shouldRestartOnPrevious(120)).toBe(true);
  });
  it('goes back a song in the first 3 s', () => {
    expect(shouldRestartOnPrevious(0)).toBe(false);
    expect(shouldRestartOnPrevious(3)).toBe(false);
  });
  it('goes back a song when the position is unknown', () => {
    expect(shouldRestartOnPrevious(NaN)).toBe(false);
  });
});
