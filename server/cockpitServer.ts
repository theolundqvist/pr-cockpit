import type { ServerWebSocket } from "bun";
import { setRendererInvalidationPublisher } from "./rendererInvalidation.ts";
import { recordProfile } from "./profile.ts";

type FetchHandler = (request: Request) => Response | Promise<Response>;

// A scoped client follows one PR (`owner/repo#number`) or run (`owner/repo@runId`); others follow the renderer's events.
type EventClient = { scope: string | null; upstream?: WebSocket };
const rendererEventClients = new Set<ServerWebSocket<EventClient>>();

// The stream has no replay; reconnect consumers so they refresh their current route.
export function reconnectRendererEventClients(): void {
  for (const socket of rendererEventClients) socket.close(1012, "Source event stream reconnected");
}

const UNSAFE_BROWSER_METHODS: Record<string, true> = { POST: true, PUT: true, PATCH: true, DELETE: true };

function parseAllowedOrigins(configured: string | undefined): Set<string> {
  const origins = new Set<string>();
  if (configured === undefined) return origins;
  for (const entry of configured.split(",")) {
    const value = entry.trim();
    if (value === "") continue;
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new Error(`COCKPIT_ALLOWED_ORIGINS entry is not a valid URL: ${value}`);
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error(`COCKPIT_ALLOWED_ORIGINS entry must be an HTTP(S) origin: ${value}`);
    }
    if (url.origin !== value) {
      throw new Error(`COCKPIT_ALLOWED_ORIGINS entry must be an exact origin like ${url.origin}: ${value}`);
    }
    origins.add(url.origin);
  }
  return origins;
}

export function mergeRendererOrigins(...entries: Array<string | undefined | null>): string | undefined {
  const origins = new Set<string>();
  for (const entry of entries) {
    if (!entry) continue;
    for (const origin of parseAllowedOrigins(entry)) origins.add(origin);
  }
  return origins.size === 0 ? undefined : [...origins].join(",");
}

function buildOriginPolicy(configured: string | undefined): (request: Request) => boolean {
  const allowedOrigins = parseAllowedOrigins(configured);
  return (request) => {
    const origin = request.headers.get("origin");
    if (origin === null) return request.headers.get("sec-fetch-site") !== "cross-site";
    if (allowedOrigins.has(origin)) return true;
    try {
      const url = new URL(origin);
      return (url.protocol === "http:" || url.protocol === "https:")
        && (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]");
    } catch {
      return false;
    }
  };
}

export function startCockpitServer(port: number, fetchHandler: FetchHandler, allowedOrigins?: string,
  // A replica has no run or webhook writes of its own, so its scoped clients follow the source's stream.
  sourceChangesUrl: (scope: string) => string | null = () => null) {
  const originAllowed = buildOriginPolicy(allowedOrigins ?? Bun.env.COCKPIT_ALLOWED_ORIGINS);
  let dispatch = fetchHandler;
  const server = Bun.serve<EventClient>({
    port,
    hostname: "127.0.0.1",
    fetch(request, bunServer) {
      const pathname = new URL(request.url).pathname;
      if (pathname === "/api/events") {
        if (!originAllowed(request)) return new Response("Forbidden", { status: 403 });
        return bunServer.upgrade(request, { data: { scope: new URL(request.url).searchParams.get("scope") } })
          ? undefined
          : new Response("WebSocket upgrade required", { status: 426 });
      }
      // Model discovery spends the user's provider key, so a cross-site page must not trigger it even as a GET.
      if ((UNSAFE_BROWSER_METHODS[request.method] || pathname === "/api/quick-generate/models") && !originAllowed(request)) {
        return new Response("Forbidden", { status: 403 });
      }
      // Lease bootstraps and run reconciliation download job logs one at a time; the 30s idle
      // limit below cut them off and the CLI saw an empty reply.
      if (request.method === "POST" && /^\/api\/agent\/(?:pr|repo)\/.+\/(?:actions-lease|cache)$/.test(pathname)) {
        bunServer.timeout(request, 600);
      }
      if (pathname === "/api/debug/profile" && request.method === "POST") {
        bunServer.timeout(request, 150);
        const seconds = Number(new URL(request.url).searchParams.get("seconds") ?? 20);
        return recordProfile(seconds, fetchHandler, (handler) => { dispatch = handler; })
          .then((result) => Response.json(result))
          .catch((error) => Response.json({ error: String(error) }, { status: 400 }));
      }
      return dispatch(request);
    },
    websocket: {
      open(socket) {
        rendererEventClients.add(socket);
        const { scope } = socket.data;
        if (scope === null) {
          socket.subscribe("renderer-invalidations");
          return;
        }
        const source = sourceChangesUrl(scope);
        if (!source) {
          socket.subscribe(`change:${scope}`);
          socket.send(JSON.stringify({ type: "subscribed" }));
          return;
        }
        const upstream = new WebSocket(source);
        socket.data.upstream = upstream;
        upstream.addEventListener("message", (message) => socket.send(String(message.data)));
        upstream.addEventListener("close", () => socket.close(1012, "Source event stream closed"));
      },
      message() {},
      close(socket) {
        rendererEventClients.delete(socket);
        socket.data.upstream?.close();
      },
    },
    // above Bun's 10s default - the range-diff route can wait out a bounded incremental mirror fetch
    idleTimeout: 30,
  });
  setRendererInvalidationPublisher((event) => {
    const message = JSON.stringify(event);
    if (event.type !== "change") server.publish("renderer-invalidations", message);
    if (event.type === "change") server.publish(`change:${event.scope}`, message);
    if (event.type === "pr") server.publish(`change:${event.repo}#${event.number}`, message);
  });
  return server;
}
