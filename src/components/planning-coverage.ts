import type { Interval, SourceCoverage } from "@/lib/planning-model";

export function incompleteCoverage(sources: SourceCoverage[], interval: Interval) {
  return sources.filter(source => source.selected && source.active !== false && source.countsForAvailability
    && (!source.lastSyncedAt || source.lastError || source.refreshPending || !source.coverage
      || Date.parse(source.coverage.start) > Date.parse(interval.start) || Date.parse(source.coverage.end) < Date.parse(interval.end)));
}
