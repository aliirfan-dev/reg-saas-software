export type Check =
  | { kind: 'no_context'; question: string }
  | { kind: 'answered'; question: string; contains: string; filename?: string };
export type WorkflowStep =
  | { kind: 'agent'; bot: string; context: 'question' | 'previous'; check?: Check }
  | { kind: 'branch'; contains: string; otherwise: number }
  | { kind: 'approval' }
  | { kind: 'signal' }
  | { kind: 'delay'; seconds: number }
  | { kind: 'finish' };

export function insertWorkflowStep(steps: WorkflowStep[], step: WorkflowStep): WorkflowStep[] {
  const finishIndex = steps.length - 1;
  if (steps[finishIndex]?.kind !== 'finish') return steps;
  const insertedStep = step.kind === 'branch' ? { ...step, otherwise: finishIndex + 1 } : step;
  return [
    ...steps
      .slice(0, finishIndex)
      .map((item) =>
        item.kind === 'branch' && item.otherwise >= finishIndex
          ? { ...item, otherwise: item.otherwise + 1 }
          : item
      ),
    insertedStep,
    steps[finishIndex]!
  ];
}

export function removeWorkflowStep(steps: WorkflowStep[], index: number): WorkflowStep[] {
  const finishIndex = steps.length - 1;
  if (index < 0 || index >= finishIndex) return steps;
  const next = steps.filter((_, position) => position !== index);
  return next.map((item) => {
    if (item.kind !== 'branch') return item;
    const target =
      item.otherwise > index
        ? item.otherwise - 1
        : item.otherwise === index
          ? Math.min(index, next.length - 1)
          : item.otherwise;
    return { ...item, otherwise: target };
  });
}

export function moveWorkflowStep(
  steps: WorkflowStep[],
  index: number,
  direction: -1 | 1
): WorkflowStep[] {
  const finishIndex = steps.length - 1;
  const destination = index + direction;
  if (
    steps[finishIndex]?.kind !== 'finish' ||
    index < 0 ||
    index >= finishIndex ||
    destination < 0 ||
    destination >= finishIndex
  )
    return steps;

  const order = Array.from({ length: finishIndex }, (_, position) => position);
  const [moved] = order.splice(index, 1);
  order.splice(destination, 0, moved!);
  const remap = new Map(order.map((oldIndex, newIndex) => [oldIndex, newIndex]));
  remap.set(finishIndex, finishIndex);
  const reordered = [...order.map((oldIndex) => steps[oldIndex]!), steps[finishIndex]!].map(
    (item) =>
      item.kind === 'branch'
        ? { ...item, otherwise: remap.get(item.otherwise) ?? item.otherwise }
        : item
  );
  return reordered.some(
    (item, position) =>
      item.kind === 'branch' && (item.otherwise <= position || item.otherwise > finishIndex)
  )
    ? steps
    : reordered;
}
