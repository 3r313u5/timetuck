// Utilidades HTTP sobre Request y Response estándar. Sin dependencias de Next para poder probarlas con node:test.
export class HttpError extends Error {
  status: number;
  code: string;
  details?: Record<string, unknown>;
  constructor(status: number, message: string, code = "error", details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function json(data: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

export function errorResponse(error: unknown) {
  if (error instanceof HttpError) return json({ error: error.message, code: error.code, ...error.details }, error.status);
  // El detalle queda en el registro del servidor. El cliente recibe un mensaje genérico.
  console.error("[timetuck] error interno:", error instanceof Error ? error.message : error);
  return json({ error: "No se pudo completar la operación. Inténtalo de nuevo.", code: "internal" }, 500);
}

const MAX_BODY_BYTES = 512 * 1024;
export async function readJson(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) throw new HttpError(413, "La petición es demasiado grande.", "too_large");
  let data: unknown;
  try { data = text ? JSON.parse(text) : {}; }
  catch { throw new HttpError(400, "El cuerpo de la petición no es JSON válido.", "invalid_json"); }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new HttpError(400, "Se esperaba un objeto JSON.", "invalid_json");
  return data as Record<string, unknown>;
}

function firstValue(header: string | null) { return header?.split(",")[0]?.trim().toLowerCase() || ""; }

export function isHttps(request: Request) {
  return firstValue(request.headers.get("x-forwarded-proto")) === "https" || request.url.startsWith("https:");
}

export function clientAddress(request: Request) {
  return firstValue(request.headers.get("x-forwarded-for")) || firstValue(request.headers.get("x-real-ip")) || "local";
}

// Protección CSRF ligera: una petición mutadora con cabecera Origin debe venir del mismo host.
export function assertSameOrigin(request: Request) {
  if (["GET", "HEAD", "OPTIONS"].includes(request.method.toUpperCase())) return;
  const forbidden = new HttpError(403, "Origen de la petición no permitido.", "bad_origin");
  if (firstValue(request.headers.get("sec-fetch-site")) === "cross-site") throw forbidden;
  const origin = request.headers.get("origin");
  if (origin === null) return;
  let originHost = "";
  try { originHost = new URL(origin).host.toLowerCase(); } catch { throw forbidden; }
  let urlHost = "";
  try { urlHost = new URL(request.url).host.toLowerCase(); } catch { /* Se usan solo las cabeceras. */ }
  const forwarded = firstValue(request.headers.get("x-forwarded-host"));
  const host = firstValue(request.headers.get("host"));
  // Un navegador no deja que la página atacante fije Host ni X-Forwarded-Host.
  if (!originHost || ![forwarded, host, urlHost].includes(originHost)) throw forbidden;
}
