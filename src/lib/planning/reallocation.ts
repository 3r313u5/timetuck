import { allocate } from "./allocate.ts";
import { MINUTE, byStart, compareId, freeSlots, length, overlaps } from "./intervals.ts";
import type { Span } from "./intervals.ts";

export type Job = {
  id: string;
  duration: number;
  deadline: number;
  original: Span | null;
};

export type Board = {
  working: Span[];
  start: number;
  end: number;
  dayEnds: number[];
  minimum: number;
  fixed: Span[];
  positions: Map<Job, Span>;
};

export type Budget = { remaining: number; exhausted: boolean };
type Assignment = { job: Job; span: Span };
type Placement = { spans: Span[]; moves: Assignment[] };

export function byPriority(a: Job, b: Job): number {
  return a.deadline - b.deadline
    || (a.original?.start ?? Infinity) - (b.original?.start ?? Infinity)
    || compareId(a.id, b.id);
}

function slotsFor(job: Job, board: Board, busy: Span[]): Span[] {
  return freeSlots(board.working, busy, board.start, Math.min(board.end, job.deadline));
}

function place(job: Job, board: Board, busy: Span[]): Span[] {
  const slots = slotsFor(job, board, busy);
  if (!job.original) {
    const requested = job.duration / MINUTE;
    let best = allocate(slots, requested, board.minimum);
    if (placedTime(best) < job.duration || best.length === 0) return best;
    let first = 0;
    let last = board.dayEnds.findIndex(end => end >= best.at(-1)!.end);
    // Feasibility grows with each day. Find the earliest successful civil
    // prefix, applying the usual fragment preferences within that prefix.
    while (first < last) {
      const mid = Math.floor((first + last) / 2);
      const spans = allocate(slots.filter(slot => slot.end <= board.dayEnds[mid]), requested, board.minimum);
      if (placedTime(spans) === job.duration) {
        best = spans;
        last = mid;
      } else first = mid + 1;
    }
    return best;
  }
  const original = job.original;
  if (slots.some(slot => slot.start <= original.start && original.end <= slot.end)) return [original];
  const slot = slots.find(slot => length(slot) >= job.duration);
  return slot ? [{ start: slot.start, end: slot.start + job.duration }] : [];
}

function minimumSpan(job: Job, board: Board): number {
  return job.original ? job.duration : Math.min(job.duration, board.minimum * MINUTE);
}

export function potentialSlots(job: Job, board: Board): Span[] {
  return slotsFor(job, board, board.fixed).filter(span => length(span) >= minimumSpan(job, board));
}

export function componentBudgets(potential: Map<Job, Span[]>): Map<Job, Budget> {
  const parent = new Map([...potential.keys()].map(job => [job, job]));
  function find(job: Job): Job {
    let root = job;
    while (parent.get(root) !== root) root = parent.get(root)!;
    while (job !== root) {
      const next = parent.get(job)!;
      parent.set(job, root);
      job = next;
    }
    return root;
  }
  const ranges = [...potential].flatMap(([job, spans]) => {
    const intervals = job.original ? [...spans, job.original] : spans;
    return intervals.map(span => ({ job, span }));
  }).sort((a, b) => byStart(a.span, b.span));
  let furthest: typeof ranges[number] | undefined;
  for (const range of ranges) {
    if (furthest && overlaps(furthest.span, range.span)) parent.set(find(range.job), find(furthest.job));
    if (!furthest || range.span.end > furthest.span.end) furthest = range;
  }
  const budgets = new Map<Job, Budget>();
  const result = new Map<Job, Budget>();
  for (const job of potential.keys()) {
    const root = find(job);
    let budget = budgets.get(root);
    if (!budget) {
      budget = { remaining: 1000, exhausted: false };
      budgets.set(root, budget);
    }
    result.set(job, budget);
  }
  return result;
}

const placedTime = (spans: Span[]) => spans.reduce((total, span) => total + length(span), 0);

function chronological(a: Placement, b: Placement, dayEnds: number[], full: boolean): number {
  const lastDay = (placement: Placement) => dayEnds.findIndex(end => end >= (placement.spans.at(-1)?.end ?? Infinity));
  const dayOrder = full ? lastDay(a) - lastDay(b) : 0;
  if (dayOrder) return dayOrder;
  if (a.spans.length !== b.spans.length) return a.spans.length - b.spans.length;
  for (let i = 0; i < a.spans.length; i++) {
    const order = byStart(a.spans[i], b.spans[i]);
    if (order) return order;
  }
  for (let i = 0; i < a.moves.length; i++) {
    const order = byStart(a.moves[i].span, b.moves[i].span) || compareId(a.moves[i].job.id, b.moves[i].job.id);
    if (order) return order;
  }
  return 0;
}

function better(a: Placement, b: Placement, dayEnds: number[], requested: number): boolean {
  const placed = placedTime(a.spans);
  return (placed - placedTime(b.spans) || b.moves.length - a.moves.length
    || -chronological(a, b, dayEnds, placed === requested)) > 0;
}

export function findPlacement(
  root: Job, board: Board, potential: Map<Job, Span[]>, budget: Budget,
): Placement {
  const existing = [...board.positions].filter(([job]) => job !== root)
    .sort(([a, first], [b, second]) => byStart(first, second) || compareId(a.id, b.id));
  const busy = board.fixed.concat(existing.map(([, span]) => span));
  let best: Placement = { spans: place(root, board, busy), moves: [] };
  if (placedTime(best.spans) === root.duration || !potential.get(root)?.length) return best;

  const candidates = existing.filter(([job]) => byPriority(root, job) < 0 && potential.get(job)?.length)
    .sort(([a, first], [b, second]) => byStart(first, second) || compareId(a.id, b.id));
  const neighbors = new Map<Job, number[]>();
  function adjacent(job: Job): number[] {
    let indices = neighbors.get(job);
    if (!indices) {
      const windows = potential.get(job)!;
      indices = candidates.flatMap(([, origin], i) => windows.some(window => overlaps(window, origin)) ? [i] : []);
      neighbors.set(job, indices);
    }
    return indices;
  }

  // Subsets expand outward from the root, in increasing numbers of displaced reservations.
  const visited = new Set<string>();
  function takeState(key: string) {
    if (visited.has(key)) return false;
    if (budget.remaining === 0) {
      budget.exhausted = true;
      return false;
    }
    visited.add(key);
    budget.remaining--;
    return true;
  }
  let level: number[][] = [[]];
  while (level.length && !budget.exhausted) {
    const next: number[][] = [];
    for (const subset of level) {
      const indices = new Set([root, ...subset.map(i => candidates[i][0])].flatMap(adjacent));
      for (const index of indices) {
        if (subset.includes(index)) continue;
        const expanded = [...subset, index].sort((a, b) => a - b);
        const key = expanded.join(",");
        if (!takeState(key)) {
          if (budget.exhausted) return best;
          continue;
        }
        next.push(expanded);
        evaluate(expanded, key);
        if (budget.exhausted) return best;
      }
    }
    if (placedTime(best.spans) === root.duration) break;
    level = next;
  }
  return best;

  function evaluate(subset: number[], key: string) {
    const displaced = subset.map(i => candidates[i]);
    const removed = new Set(displaced.map(([job]) => job));
    const baseBusy = board.fixed.concat(existing.filter(([job]) => !removed.has(job)).map(([, span]) => span));
    const optimistic = place(root, board, baseBusy);
    const maximum = placedTime(optimistic);
    if (maximum < placedTime(best.spans) || maximum === 0
      || (maximum === placedTime(best.spans) && subset.length > best.moves.length)) return;

    // Try the root's preferred placement first. If it leaves no packing of all
    // displaced reservations, backtrack through their placements with the root free.
    const assigned: Assignment[] = [];
    if (pack(optimistic, baseBusy.concat(optimistic), "/preferred", 0)) return;
    if (!budget.exhausted) pack(null, baseBusy, "/repack", 0);

    function pack(rootSpans: Span[] | null, busy: Span[], phase: string, index: number): boolean {
      if (index === displaced.length) {
        const spans = rootSpans ?? place(root, board, busy);
        const moves = assigned.slice().sort((a, b) => byStart(a.span, b.span) || compareId(a.job.id, b.job.id));
        if (better({ spans, moves }, best, board.dayEnds, root.duration)) best = { spans, moves };
        return rootSpans !== null;
      }
      const [job, origin] = displaced[index];
      for (const slot of slotsFor(job, board, busy)) {
        for (let start = slot.start; start + job.duration <= slot.end; start += MINUTE) {
          const span = { start, end: start + job.duration };
          if (start === origin.start) continue;
          const state = key + phase + "/" + assigned.map(move => move.span.start).join(",") + ":" + start;
          if (!takeState(state)) {
            if (budget.exhausted) return false;
            continue;
          }
          assigned.push({ job, span });
          const found = pack(rootSpans, [...busy, span], phase, index + 1);
          assigned.pop();
          if (found || budget.exhausted) return found;
        }
      }
      return false;
    }
  }
}
