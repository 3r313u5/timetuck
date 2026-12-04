export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    if (process.env.NEXT_PHASE === "phase-production-build") return;
    if (!process.env.GOOGLE_CLIENT_ID?.trim() || !process.env.GOOGLE_CLIENT_SECRET?.trim()) return;
    const { startGooglePublicationDrainer } = await import("./lib/server/google-publication-drainer.ts");
    startGooglePublicationDrainer();
  }
}
