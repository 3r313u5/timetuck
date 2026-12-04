type DrainRuntime = typeof globalThis & { __timetuckGoogleDrain?: true };

export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs" || process.env.NEXT_PHASE === "phase-production-build") return;
  if (!process.env.GOOGLE_CLIENT_ID?.trim() || !process.env.GOOGLE_CLIENT_SECRET?.trim()) return;
  const runtime = globalThis as DrainRuntime;
  if (runtime.__timetuckGoogleDrain) return;
  runtime.__timetuckGoogleDrain = true;
  const { getAppContext } = await import("./lib/server/context");
  const { drainGooglePublications } = await import("./lib/server/sync-service");
  const { nextPublicationDelay } = await import("./lib/server/google-publication-queue");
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
