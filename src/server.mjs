import { createServer as createHttpServer } from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  bearerToken,
  loadOrCreateSidecarToken,
  ManagedYoutubeBridge,
  methodNotAllowed,
  pluginDataDir,
  ProviderError,
  readJsonBody,
  sendError,
  sendJson,
  tokensMatch,
  YoutubeError,
} from "@ciacco/provider-kit";
import { AppleCatalog } from "./catalog.mjs";

const PLUGIN_ID = "apple-music";
const DEFAULT_ORIGIN = "http://127.0.0.1:7410";

export function createPluginServer(options = {}) {
  const origin = options.origin || DEFAULT_ORIGIN;
  const directory = options.dataDir || pluginDataDir(PLUGIN_ID, options.env);
  const token =
    options.sidecarToken ||
    loadOrCreateSidecarToken({
      dataDir: directory,
      origin,
      pluginId: PLUGIN_ID,
      prefix: "apm",
    });
  const env = options.env || process.env;
  const catalog =
    options.catalog || new AppleCatalog({ fetch: options.fetch, env });
  const youtube =
    options.youtube ||
    new ManagedYoutubeBridge({
      dataDir: directory,
      env,
      ...(options.fetch ? { client: undefined } : {}),
    });
  const expectedHost = new URL(origin).host;
  const guestAuthStatus = () => ({
    authenticated: false,
    libraryImportAvailable: false,
    method: "guest",
    state: "idle",
    error:
      "Modo invitado: no hace falta cuenta para el catálogo ni para el audio por YouTube Music.",
  });

  const server = createHttpServer(async (request, response) => {
    try {
      if (request.headers.host !== expectedHost) {
        sendError(response, 403, "invalid_host", "Host no permitido");
        return;
      }
      const url = new URL(request.url || "/", origin);
      const method = request.method || "GET";
      const presented = bearerToken(request);
      if (url.pathname === "/v1/health") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        sendJson(response, 200, { status: "ok" });
        return;
      }
      if (!tokensMatch(presented, token)) {
        sendError(response, 401, "invalid_token", "Credencial del sidecar inválida");
        return;
      }
      if (url.pathname === "/v1/home") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        sendJson(response, 200, await catalog.getHome());
        return;
      }
      if (url.pathname === "/v1/search") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        sendJson(
          response,
          200,
          await catalog.search(
            url.searchParams.get("q"),
            url.searchParams.get("kind") || "track",
            url.searchParams.get("page") || 0,
          ),
        );
        return;
      }
      if (url.pathname === "/v1/auth/status") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        sendJson(response, 200, guestAuthStatus());
        return;
      }
      if (url.pathname === "/v1/auth/device") {
        if (method !== "POST") return methodNotAllowed(response, "POST");
        await readJsonBody(request).catch(() => ({}));
        sendJson(response, 200, guestAuthStatus());
        return;
      }
      if (url.pathname === "/v1/auth/logout") {
        if (method !== "POST") return methodNotAllowed(response, "POST");
        await readJsonBody(request).catch(() => ({}));
        sendJson(response, 200, guestAuthStatus());
        return;
      }
      if (url.pathname === "/v1/streams/resolve") {
        if (method !== "POST") return methodNotAllowed(response, "POST");
        const body = await readJsonBody(request);
        const remoteId = String(body?.remoteId || "").trim();
        const quality = body?.quality == null ? null : String(body.quality);
        if (!remoteId) {
          throw new ProviderError(400, "invalid_argument", "Falta remoteId de la pista.");
        }
        const track = await catalog.getTrack(remoteId);
        sendJson(response, 200, await youtube.resolveTrack(track, quality));
        return;
      }
      const parts = url.pathname
        .split("/")
        .filter(Boolean)
        .map(decodeURIComponent);
      if (parts.length === 3 && parts[0] === "v1" && parts[1] === "albums") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        sendJson(response, 200, await catalog.getAlbum(parts[2]));
        return;
      }
      if (parts.length === 3 && parts[0] === "v1" && parts[1] === "artists") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        sendJson(response, 200, await catalog.getArtist(parts[2]));
        return;
      }
      sendError(response, 404, "not_found", "Operación no disponible en Apple Music.");
    } catch (error) {
      if (response.headersSent) return response.destroy();
      if (error instanceof ProviderError || error instanceof YoutubeError) {
        sendError(response, error.status, error.code, error.message);
      } else {
        sendError(
          response,
          500,
          "internal_error",
          "No se pudo completar la operación en Apple Music",
        );
      }
    }
  });
  server.on("close", () => {
    Promise.resolve(youtube.close?.()).catch(() => {});
  });
  return server;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const origin = DEFAULT_ORIGIN;
  const directory = pluginDataDir(PLUGIN_ID);
  const token = loadOrCreateSidecarToken({
    dataDir: directory,
    origin,
    pluginId: PLUGIN_ID,
    prefix: "apm",
  });
  const server = createPluginServer({
    origin,
    dataDir: directory,
    sidecarToken: token,
  });
  const port = new URL(origin).port;
  server.on("error", (error) => {
    console.error(`No se pudo iniciar Apple Music: ${error.message}`);
    process.exitCode = 1;
  });
  server.listen(Number(port), "127.0.0.1", () =>
    console.log(`Plugin Apple Music escuchando en ${origin}`),
  );
}
