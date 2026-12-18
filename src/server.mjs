import { createServer as createHttpServer } from "node:http";
import { createReadStream, promises as fs } from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import {
  bearerToken,
  loadOrCreateSidecarToken,
  ManagedYoutubeBridge,
  methodNotAllowed,
  parseRangeHeader,
  pluginDataDir,
  ProviderError,
  readJsonBody,
  sendError,
  sendJson,
  tokensMatch,
  YoutubeError,
} from "@ciacco/provider-kit";
import { AmdlBridge, AmdlError } from "./amdl.mjs";
import { AppleCatalog } from "./catalog.mjs";

const PLUGIN_ID = "apple-music";
const DEFAULT_ORIGIN = "http://127.0.0.1:7410";

async function serveNativeFile(request, response, record) {
  let stat;
  try {
    stat = await fs.stat(record.path);
  } catch {
    stat = null;
  }
  if (!stat?.isFile() || stat.size <= 0) {
    sendError(response, 404, "not_available", "El archivo nativo ya no está disponible.");
    return;
  }
  const total = stat.size;
  let requested;
  try {
    requested = parseRangeHeader(request.headers.range);
  } catch (error) {
    response.writeHead(error.statusCode || 416, { "Accept-Ranges": "bytes" });
    response.end(error.message);
    return;
  }
  let start = 0;
  let end = total - 1;
  if (requested?.kind === "suffix") {
    start = Math.max(0, total - requested.length);
  } else if (requested?.kind === "bounded") {
    start = requested.start;
    end = requested.end === null ? total - 1 : Math.min(requested.end, total - 1);
  }
  if (!Number.isSafeInteger(start) || start < 0 || start >= total || end < start) {
    response.writeHead(416, { "Content-Range": `bytes */${total}` });
    response.end();
    return;
  }
  const headers = {
    "Content-Type": record.mime || "application/octet-stream",
    "Content-Length": String(end - start + 1),
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
  };
  if (requested) headers["Content-Range"] = `bytes ${start}-${end}/${total}`;
  response.writeHead(requested ? 206 : 200, headers);
  if (request.method === "HEAD") {
    response.end();
    return;
  }
  await pipeline(createReadStream(record.path, { start, end }), response);
}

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
  const amdl = options.amdl || new AmdlBridge({ dataDir: directory, env });
  const expectedHost = new URL(origin).host;
  const guestAuthStatus = () => ({
    authenticated: false,
    libraryImportAvailable: false,
    method: "guest",
    state: "idle",
    error:
      "Modo invitado: no hace falta cuenta para el catálogo ni para el audio por YouTube Music.",
  });
  const pageParam = (value) => {
    const page = Number(value ?? 0);
    if (!Number.isSafeInteger(page) || page < 0 || page > 100_000) {
      throw new ProviderError(400, "invalid_argument", "La página no es válida.");
    }
    return page;
  };
  const requireAmdlAccount = async () => {
    const account = await amdl.activeAccount?.();
    if (!account) {
      throw new ProviderError(
        401,
        "auth_required",
        "Conecta una cuenta Apple Music con suscripción activa para importar tu biblioteca.",
      );
    }
    return account;
  };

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
      const nativePath = /^\/v1\/native\/(\d{1,20})$/.exec(url.pathname);
      if (nativePath) {
        if (!["GET", "HEAD"].includes(method)) {
          return methodNotAllowed(response, "GET, HEAD");
        }
        const record = amdl.getNativeFile?.(nativePath[1]) || null;
        if (!record) {
          sendError(response, 404, "not_available", "Stream nativo no encontrado.");
          return;
        }
        if (!tokensMatch(presented, record.secret)) {
          sendError(response, 401, "invalid_token", "Credencial de stream inválida");
          return;
        }
        await serveNativeFile(request, response, record);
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
        sendJson(
          response,
          200,
          (await amdl.authStatus?.().catch(() => null)) || guestAuthStatus(),
        );
        return;
      }
      if (url.pathname === "/v1/auth/device") {
        if (method !== "POST") return methodNotAllowed(response, "POST");
        await readJsonBody(request).catch(() => ({}));
        sendJson(
          response,
          200,
          (await amdl.beginAuth?.().catch(() => null)) || guestAuthStatus(),
        );
        return;
      }
      if (url.pathname === "/v1/auth/logout") {
        if (method !== "POST") return methodNotAllowed(response, "POST");
        await readJsonBody(request).catch(() => ({}));
        sendJson(
          response,
          200,
          (await amdl.logout?.().catch(() => null)) || guestAuthStatus(),
        );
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
        const native = await amdl.resolveNative?.(remoteId, quality).catch(() => null);
        if (native) {
          sendJson(response, 200, {
            url: `${origin}/v1/native/${remoteId}`,
            headers: { Authorization: `Bearer ${native.secret}` },
            mime: native.mime,
            ...(native.bitrate ? { bitrate: native.bitrate } : {}),
            source: native.source,
          });
          return;
        }
        const track = await catalog.getTrack(remoteId);
        sendJson(response, 200, await youtube.resolveTrack(track, quality));
        return;
      }
      if (url.pathname === "/v1/user/playlists") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        await requireAmdlAccount();
        sendJson(
          response,
          200,
          await amdl.listUserPlaylists(pageParam(url.searchParams.get("page"))),
        );
        return;
      }
      if (url.pathname === "/v1/user/likes") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        await requireAmdlAccount();
        sendJson(
          response,
          200,
          await amdl.getLikes(pageParam(url.searchParams.get("page"))),
        );
        return;
      }
      if (url.pathname === "/v1/user/subscriptions") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        await requireAmdlAccount();
        sendJson(
          response,
          200,
          await amdl.getSubscriptions(pageParam(url.searchParams.get("page"))),
        );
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
      if (parts.length === 3 && parts[0] === "v1" && parts[1] === "playlists") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        await requireAmdlAccount();
        const detail = await amdl.getPlaylist?.(parts[2]);
        if (!detail) {
          sendError(response, 404, "not_available", "Playlist de Apple Music no encontrada.");
          return;
        }
        sendJson(response, 200, detail);
        return;
      }
      sendError(response, 404, "not_found", "Operación no disponible en Apple Music.");
    } catch (error) {
      if (response.headersSent) return response.destroy();
      if (
        error instanceof ProviderError ||
        error instanceof YoutubeError ||
        error instanceof AmdlError
      ) {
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
    Promise.resolve(amdl.close?.()).catch(() => {});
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
