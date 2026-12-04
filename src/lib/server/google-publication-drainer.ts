import { getAppContext, type AppContext } from "./context.ts";
import { drainGooglePublications, maintainGoogleWatches } from "./sync-service.ts";
import { nextPublicationDelay } from "./google-publication-queue.ts";

type DrainRuntime = typeof globalThis & { __timetuckGoogleDrain?: true };

export function startGooglePublicationDrainer() {
  const runtime = globalThis as DrainRuntime;
  if (runtime.__timetuckGoogleDrain) return;
  runtime.__timetuckGoogleDrain = true;
  const maxIdle = 5_000;
  async function tick() {
    let delay = maxIdle;
    try {
      const ctx = await getAppContext();
      if (!ctx?.google?.clientId || !ctx.google.clientSecret) return;
      const request = new Request("http://localhost");
      await drainGooglePublications(ctx, request);
      delay = await nextPublicationDelay(ctx, maxIdle);
    } catch {
      console.warn("[timetuck] No se pudo drenar la cola de publicaciones de Google.");
    }
    setTimeout(() => { void tick(); }, delay).unref();
  }
  void tick();
  startGoogleWatchMaintenance();
}

export function startGoogleWatchMaintenance(
  loadContext: () => Promise<AppContext | null> = getAppContext,
  schedule: (run: () => Promise<void>, delay: number) => void = (run, delay) => {
    setTimeout(() => { void run(); }, delay).unref();
  },
) {
  async function tick() {
    try {
      const ctx = await loadContext();
      if (!ctx?.google?.publicUrl) return;
      await maintainGoogleWatches(ctx);
    } catch {
      console.warn("[timetuck] No se pudo comprobar el vencimiento de los webhooks de Google.");
    }
    schedule(tick, 60_000);
  }
  void tick();
}
