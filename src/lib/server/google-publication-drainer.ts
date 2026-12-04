import { getAppContext } from "./context.ts";
import { drainGooglePublications } from "./sync-service.ts";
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
}
