import { describe, expect, it } from 'vitest';
import {
  insertWorkflowStep,
  moveWorkflowStep,
  removeWorkflowStep,
  type WorkflowStep
} from './workflow-editor.js';

const start: WorkflowStep[] = [
  { kind: 'approval' },
  { kind: 'branch', contains: 'refund', otherwise: 3 },
  { kind: 'delay', seconds: 30 },
  { kind: 'finish' }
];

describe('visual workflow step editing', () => {
  it('keeps branch destinations stable when placing a notification before finish', () => {
    const steps = insertWorkflowStep(start, { kind: 'signal' });
    expect(steps[3]).toEqual({ kind: 'signal' });
    expect(steps[1]).toMatchObject({ otherwise: 4 });
    expect(removeWorkflowStep(steps, 3)).toEqual(start);
  });
  it('inserts before the terminal node and keeps existing branches aimed at that node', () => {
    expect(insertWorkflowStep(start, { kind: 'approval' })).toEqual([
      { kind: 'approval' },
      { kind: 'branch', contains: 'refund', otherwise: 4 },
      { kind: 'delay', seconds: 30 },
      { kind: 'approval' },
      { kind: 'finish' }
    ]);
    expect(
      insertWorkflowStep(start, { kind: 'branch', contains: 'approved', otherwise: 2 })
    ).toEqual([
      { kind: 'approval' },
      { kind: 'branch', contains: 'refund', otherwise: 4 },
      { kind: 'delay', seconds: 30 },
      { kind: 'branch', contains: 'approved', otherwise: 4 },
      { kind: 'finish' }
    ]);
  });

  it('removes a node without corrupting branch destinations', () => {
    expect(removeWorkflowStep(start, 0)).toEqual([
      { kind: 'branch', contains: 'refund', otherwise: 2 },
      { kind: 'delay', seconds: 30 },
      { kind: 'finish' }
    ]);
    expect(removeWorkflowStep(start, 2)).toEqual([
      { kind: 'approval' },
      { kind: 'branch', contains: 'refund', otherwise: 2 },
      { kind: 'finish' }
    ]);
  });

  it('moves nodes and remaps branches, refusing to create a backward edge', () => {
    const branch: WorkflowStep[] = [
      { kind: 'approval' },
      { kind: 'branch', contains: 'refund', otherwise: 2 },
      { kind: 'delay', seconds: 30 },
      { kind: 'finish' }
    ];
    expect(moveWorkflowStep(branch, 1, 1)).toEqual(branch);
    expect(moveWorkflowStep(start, 2, -1)).toEqual([
      { kind: 'approval' },
      { kind: 'delay', seconds: 30 },
      { kind: 'branch', contains: 'refund', otherwise: 3 },
      { kind: 'finish' }
    ]);
    expect(moveWorkflowStep(start, 0, -1)).toBe(start);
  });

  it('keeps the terminal node last and does not mutate source definitions', () => {
    const source = structuredClone(start);
    const next = insertWorkflowStep(start, { kind: 'delay', seconds: 60 });
    expect(next.at(-1)).toEqual({ kind: 'finish' });
    expect(start).toEqual(source);
  });
});
