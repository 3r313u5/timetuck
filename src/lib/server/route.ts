// Adaptador entre los manejadores de api.ts y los Route Handlers de Next.
import { dispatch, dispatchExternal } from "./api.ts";
import type { Handler, Params } from "./api.ts";
import { getAppContext } from "./context.ts";
import { errorResponse, json } from "./http.ts";

type RouteContext = { params: Promise<Params> };
export function route(handler: Handler, whenUnconfigured?: () => Response, options: { external?: boolean } = {}) {
  return async (request: Request, context: RouteContext): Promise<Response> => {
    try {
      const ctx = await getAppContext();
      if (!ctx) {
        return whenUnconfigured?.() ?? json({ error: "Este despliegue funciona solo en modo demo local.", code: "backend_not_configured" }, 503);
      }
      return await (options.external ? dispatchExternal : dispatch)(ctx, handler, request, await context.params);
    } catch (error) { return errorResponse(error); }
  };
}
// Rutas que recibe otro servidor (webhooks): sin comprobación de origen de navegador.
export function externalRoute(handler: Handler) { return route(handler, undefined, { external: true }); }
