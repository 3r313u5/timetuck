import { MINUTE, length } from "./intervals.ts";
import type { Span } from "./intervals.ts";

export function positiveMinutes(value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError("Los minutos deben ser enteros positivos.");
}

export function allocate(slots: readonly Span[], requested: number, minimum: number): Span[] {
  if (requested <= 0) return [];
  const continuous = slots.find(slot => length(slot) >= requested * MINUTE);
  if (continuous) return [{ start: continuous.start, end: continuous.start + requested * MINUTE }];

  const eligible = slots.filter(slot => length(slot) >= minimum * MINUTE);
  const maxCount = Math.min(eligible.length, Math.floor(requested / minimum));
  if (maxCount < 1) return [];
  const capacities = eligible.map(slot => length(slot) / MINUTE);

  // capacitiesByCount[n][i] is the maximum capacity of exactly n slots at or after i.
  const capacitiesByCount = [Array<number>(eligible.length + 1).fill(0)];
  let bestCount = 0;
  let bestMinutes = 0;
  for (let count = 1; count <= maxCount; count++) {
    const previous = capacitiesByCount[count - 1];
    const current = Array<number>(eligible.length + 1).fill(-Infinity);
    for (let i = eligible.length - 1; i >= 0; i--) {
      current[i] = Math.max(current[i + 1], capacities[i] + previous[i + 1]);
    }
    capacitiesByCount.push(current);
    const placed = Math.min(requested, current[0]);
    if (placed > bestMinutes) {
      bestMinutes = placed;
      bestCount = count;
    }
    if (placed === requested) break;
  }

  const result: Span[] = [];
  let remaining = bestMinutes;
  for (let i = 0; bestCount > 0 && i < eligible.length; i++) {
    if (capacities[i] + capacitiesByCount[bestCount - 1][i + 1] < remaining) continue;
    const minutes = Math.min(capacities[i], remaining - (bestCount - 1) * minimum);
    const start = eligible[i].start;
    result.push({ start, end: start + minutes * MINUTE });
    remaining -= minutes;
    bestCount--;
  }
  return result;
}
