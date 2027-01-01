import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { EngineSnapshot, LabEngine } from '@/lib/dj-lab/engine';
import { LabPads } from '../LabPads';

vi.mock('../KnownExits', () => ({ useKnownPair: () => undefined }));
vi.mock('@/lib/dj-lab/log', () => ({ labLog: vi.fn() }));

const snapOf = (over: Partial<EngineSnapshot> = {}) => ({ choices: {}, pinned: [], ...over }) as unknown as EngineSnapshot;
const engineOf = () => ({ setChoices: vi.fn(), togglePin: vi.fn() });
const show = (snap: EngineSnapshot, engine = engineOf()) => {
  render(<LabPads engine={engine as unknown as LabEngine} snap={snap} />);
  return engine;
};
const pad = (name: string) => screen.getByRole('button', { name: new RegExp(`^${name}:`) });

describe('LabPads', () => {
  it('has all twelve pads', () => {
    show(snapOf());
    expect(screen.getAllByRole('button')).toHaveLength(12);
  });

  it('first tap: the next transition only, as one change', () => {
    const engine = show(snapOf());
    fireEvent.click(pad('DROP STOP'));
    expect(engine.setChoices).toHaveBeenCalledTimes(1);
    expect(engine.setChoices).toHaveBeenCalledWith({ bass: 'swap', kill: 0.5, depth: 'sub' });
    expect(engine.togglePin).not.toHaveBeenCalled();
  });

  it('second tap keeps it for the set, the third clears it', () => {
    const on = show(snapOf({ choices: { bars: 16 } }));
    fireEvent.click(pad('16 BARS'));
    expect(on.togglePin).toHaveBeenCalledWith('bars');
    expect(on.setChoices).not.toHaveBeenCalled();
  });

  it('a locked pad clears', () => {
    const engine = show(snapOf({ choices: { bars: 16 }, pinned: ['bars'] }));
    fireEvent.click(pad('16 BARS'));
    expect(engine.togglePin).toHaveBeenCalledWith('bars');
    expect(engine.setChoices).toHaveBeenCalledWith({ bars: undefined });
  });

  it('nothing can be tapped once the mix is committed', () => {
    show(snapOf({ next: { state: 'committed', song: { id: 'b' } } as unknown as EngineSnapshot['next'] }));
    for (const b of screen.getAllByRole('button')) expect((b as HTMLButtonElement).disabled).toBe(true);
  });
});
