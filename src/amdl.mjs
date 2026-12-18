import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

const REQUEST_TIMEOUT_MS = 10_000;
const HEALTH_TIMEOUT_MS = 12_000;
const AUTH_PENDING_MS = 10 * 60 * 1000;
const BACKGROUND_BUDGET_MS = 10 * 60 * 1000;
const MAX_CACHE_ENTRIES = 512;
const MAX_JSON_BYTES = 4 * 1024 * 1024;

export class AmdlError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "AmdlError";
    this.status = status;
    this.code = code;
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const socket = net.createServer();
    socket.once("error", reject);
    socket.listen(0, "127.0.0.1", () => {
      const { port } = socket.address();
      socket.close(() => resolve(port));
    });
  });
}

function wait(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function openBrowser(url) {
  const child =
    process.platform === "win32"
      ? spawn("explorer.exe", [url], { detached: true, stdio: "ignore" })
      : process.platform === "darwin"
        ? spawn("open", [url], { detached: true, stdio: "ignore" })
        : spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
  child.unref?.();
}

async function readJson(response, maxBytes = MAX_JSON_BYTES) {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new AmdlError(502, "response_too_large", "AMDL devolvió una respuesta demasiado grande.");
  }
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new AmdlError(502, "response_too_large", "AMDL devolvió una respuesta demasiado grande.");
  }
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new AmdlError(502, "invalid_json", "AMDL devolvió JSON inválido.");
  }
}

function codecDetails(file) {
  const codec = String(file?.codec || "").toLowerCase();
  if (codec === "flac") return { mime: "audio/flac", label: "FLAC" };
  if (codec === "alac") return { mime: "audio/mp4", label: "ALAC" };
  if (codec.includes("aac")) return { mime: "audio/mp4", label: "AAC" };
  if (codec === "mp3") return { mime: "audio/mpeg", label: "MP3" };
  const lower = String(file?.path || "").toLowerCase();
  if (lower.endsWith(".flac")) return { mime: "audio/flac", label: "FLAC" };
  if (lower.endsWith(".m4a") || lower.endsWith(".mp4")) {
    return { mime: "audio/mp4", label: "M4A" };
  }
  return { mime: "application/octet-stream", label: "Apple Music" };
}

function albumFileFor(album, songId) {
  const tracks = Array.isArray(album?.tracks) ? album.tracks : [];
  const track = tracks.find((entry) => String(entry?.song_id || "") === String(songId));
  if (!track) return null;
  const files = Array.isArray(track.files) ? track.files : [];
  const main = files.find((file) => file?.slot === "main" && file?.audio_state === "done");
  return main && typeof main.path === "string" ? main : null;
}

function mapLibraryTrack(item) {
  const id = String(item?.catalog_id || item?.song_id || item?.id || "").trim();
  const title = String(item?.name || "").trim();
  if (!id || !title) return null;
  const artist = String(item?.artist_name || "").trim();
  const duration = Number(item?.duration_ms || 0);
  const mapped = {
    kind: "track",
    remoteId: id,
    title,
    artists: artist ? [artist] : [],
    album: String(item?.album_name || "").trim(),
    durationMs: Number.isFinite(duration) && duration > 0 ? Math.round(duration) : 0,
    lossless: true,
  };
  if (typeof item?.artwork_url === "string" && item.artwork_url.startsWith("https://")) {
    mapped.artworkUrl = item.artwork_url;
  }
  return mapped;
}

function mapLibraryPlaylist(item) {
  const id = String(item?.id || "").trim();
  const title = String(item?.name || "").trim();
  if (!id || !title) return null;
  const mapped = {
    kind: "playlist",
    remoteId: id,
    title,
  };
  const count = Number(item?.track_count);
  if (Number.isFinite(count) && count >= 0) mapped.trackCount = Math.round(count);
  if (typeof item?.artwork_url === "string" && item.artwork_url.startsWith("https://")) {
    mapped.artworkUrl = item.artwork_url;
  }
  return mapped;
}

function mapLibraryArtist(item) {
  const id = String(item?.catalog_id || item?.id || "").trim();
  const name = String(item?.name || "").trim();
  if (!id || !name) return null;
  const mapped = {
    kind: "artist",
    remoteId: id,
    name,
  };
  if (typeof item?.artwork_url === "string" && item.artwork_url.startsWith("https://")) {
    mapped.artworkUrl = item.artwork_url;
  }
  return mapped;
}

export class AmdlBridge {
  constructor({
    dataDir,
    env = process.env,
    fetch: fetchImpl = globalThis.fetch,
    externalOrigin = "",
    openBrowser: browserOpener = openBrowser,
    nativeWaitMs,
  }) {
    this.dataDir = dataDir;
    this.env = env;
    this.fetch = fetchImpl;
    this.browserOpener = browserOpener;
    this.explicitOrigin = String(externalOrigin || "").replace(/\/+$/, "");
    this.origin = "";
    this.child = null;
    this.starting = null;
    this.closed = false;
    this.authPendingSince = 0;
    this.fileCache = new Map();
    this.albumIds = new Map();
    this.queuedAt = new Map();
    this.backgroundPolls = new Map();
    this.libraryReadyAt = new Map();
    this.playlistMeta = new Map();
    this.controlDir = path.join(dataDir, "amdl");
    this.downloadsDir = path.join(this.controlDir, "downloads");
    this.tempDir = path.join(this.controlDir, "temp");
    const configuredWait = Number(nativeWaitMs ?? env.CIACCO_APPLE_NATIVE_WAIT_MS ?? 10_000);
    this.nativeWaitMs = Number.isFinite(configuredWait)
      ? Math.max(0, Math.min(20_000, Math.round(configuredWait)))
      : 10_000;
  }

  binaryCandidates() {
    const values = [
      this.env.CIACCO_AMDL_BIN,
      this.env.AMDL_BIN,
    ].map((value) => String(value || "").trim()).filter(Boolean);
    const executable = process.platform === "win32" ? "amdl.exe" : "amdl";
    values.push(path.join(path.dirname(process.execPath), executable));
    return values;
  }

  binaryPath() {
    return this.binaryCandidates().find((candidate) => fs.existsSync(candidate)) || null;
  }

  async request(pathname, { method = "GET", body, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
    if (!this.origin) {
      throw new AmdlError(503, "wrapper_unavailable", "AMDL no está iniciado.");
    }
    let response;
    try {
      response = await this.fetch(`${this.origin}${pathname}`, {
        method,
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new AmdlError(503, "wrapper_unavailable", "No se pudo contactar con AMDL.");
    }
    const payload = await readJson(response);
    if (!response.ok) {
      const error = payload?.error || {};
      const failure = new AmdlError(
        response.status,
        String(error.code || "upstream_error"),
        String(error.message || `AMDL respondió HTTP ${response.status}`),
      );
      failure.details = error.details;
      throw failure;
    }
    return payload;
  }

  async ensureStarted() {
    if (this.closed) return null;
    if (this.explicitOrigin) {
      this.origin = this.explicitOrigin;
      return this.origin;
    }
    if (this.origin && (this.child === null || this.child.exitCode === null)) {
      return this.origin;
    }
    if (this.starting) return this.starting;
    const binary = this.binaryPath();
    if (!binary) return null;
    this.starting = this.startPrivate(binary).finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  async startPrivate(binary) {
    try {
      fs.mkdirSync(this.downloadsDir, { recursive: true, mode: 0o700 });
      fs.mkdirSync(this.tempDir, { recursive: true, mode: 0o700 });
    } catch {
      return null;
    }
    const port = await freePort();
    const origin = `http://127.0.0.1:${port}`;
    const args = [
      "serve",
      "--listen",
      `127.0.0.1:${port}`,
      "--db",
      path.join(this.controlDir, "amdl.db"),
      "--init",
      `download.downloads_dir=${this.downloadsDir}`,
      "--init",
      `download.temp_dir=${this.tempDir}`,
      "--quiet",
    ];
    if (this.env.CIACCO_AMDL_SIMULATE === "1") {
      args.push("--init", "simulate.enabled=true");
    }
    const child = spawn(binary, args, {
      env: this.env,
      stdio: "ignore",
      windowsHide: true,
    });
    let spawnFailed = false;
    child.once("error", () => {
      spawnFailed = true;
    });
    this.child = child;
    this.origin = origin;
    const deadline = Date.now() + HEALTH_TIMEOUT_MS;
    while (Date.now() < deadline && !this.closed) {
      if (spawnFailed || child.exitCode !== null) {
        this.origin = "";
        this.child = null;
        return null;
      }
      try {
        const health = await this.request("/api/v1/health", { timeoutMs: 1500 });
        if (health?.status === "ok") return origin;
      } catch {}
      await wait(180);
    }
    await this.closeChild();
    this.origin = "";
    return null;
  }

  async accounts() {
    const origin = await this.ensureStarted();
    if (!origin) return [];
    try {
      const payload = await this.request("/api/v1/accounts", { timeoutMs: 3000 });
      return Array.isArray(payload.accounts) ? payload.accounts : [];
    } catch {
      return [];
    }
  }

  async activeAccount() {
    const accounts = await this.accounts();
    return (
      accounts.find(
        (account) => account?.state === "active" && account?.needs_login !== true,
      ) || null
    );
  }

  async authStatus() {
    const origin = await this.ensureStarted();
    if (!origin) {
      return {
        authenticated: false,
        libraryImportAvailable: false,
        method: "guest",
        state: "idle",
        error:
          "Modo invitado: AMDL no está disponible, así que se usa el audio completo por YouTube Music.",
      };
    }
    const account = await this.activeAccount();
    if (account) {
      this.authPendingSince = 0;
      return {
        authenticated: true,
        libraryImportAvailable: true,
        method: "browser",
        state: "connected",
        account: String(account.name || ""),
      };
    }
    if (
      this.authPendingSince > 0 &&
      Date.now() - this.authPendingSince < AUTH_PENDING_MS
    ) {
      return {
        authenticated: false,
        libraryImportAvailable: false,
        method: "browser",
        state: "pending",
        error:
          "Completa el inicio de sesión con tu Apple ID y el código de dos pasos en la consola de AMDL abierta en el navegador.",
      };
    }
    this.authPendingSince = 0;
    return {
      authenticated: false,
      libraryImportAvailable: false,
      method: "browser",
      state: "idle",
      error:
        "Conecta una cuenta Apple Music con suscripción activa para ALAC/FLAC nativo. Sin cuenta se reproduce el audio completo invitado por YouTube Music.",
    };
  }

  async beginAuth() {
    const origin = await this.ensureStarted();
    if (!origin) return this.authStatus();
    const account = await this.activeAccount();
    if (account) return this.authStatus();
    this.authPendingSince = Date.now();
    this.browserOpener(`${origin}/console/`);
    return {
      authenticated: false,
      libraryImportAvailable: false,
      method: "browser",
      state: "pending",
      error:
        "Completa el inicio de sesión con tu Apple ID y el código de dos pasos en la consola de AMDL abierta en el navegador.",
    };
  }

  async logout() {
    this.authPendingSince = 0;
    const origin = await this.ensureStarted();
    if (origin) {
      const accounts = await this.accounts();
      for (const account of accounts) {
        if (!account?.id) continue;
        try {
          await this.request("/api/v1/wrapper/logout", {
            method: "POST",
            body: { account_id: account.id },
            timeoutMs: 8000,
          });
        } catch {}
      }
    }
    return this.authStatus();
  }

  rememberFile(remoteId, record) {
    if (this.fileCache.size >= MAX_CACHE_ENTRIES) {
      const first = this.fileCache.keys().next().value;
      if (first !== undefined) this.fileCache.delete(first);
    }
    this.fileCache.set(remoteId, record);
    return record;
  }

  validCachedFile(remoteId) {
    const record = this.fileCache.get(remoteId);
    if (!record) return null;
    try {
      const stat = fs.statSync(record.path);
      if (stat.isFile() && stat.size > 0) {
        return record;
      }
    } catch {}
    this.fileCache.delete(remoteId);
    return null;
  }

  fileRecord(remoteId, file) {
    if (!file?.path) return null;
    let root;
    let candidate;
    try {
      root = path.resolve(this.downloadsDir);
      candidate = path.resolve(file.path);
      const rootKey = process.platform === "win32" ? root.toLowerCase() : root;
      const candidateKey =
        process.platform === "win32" ? candidate.toLowerCase() : candidate;
      const relative = path.relative(rootKey, candidateKey);
      if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
        return null;
      }
      const stat = fs.statSync(candidate);
      if (!stat.isFile() || stat.size <= 0) return null;
    } catch {
      return null;
    }
    const details = codecDetails(file);
    const bitrate = Number(file.bitrate);
    return this.rememberFile(remoteId, {
      path: candidate,
      mime: details.mime,
      label: details.label,
      source: `Apple Music nativo (${details.label})`,
      bitrate: Number.isFinite(bitrate) && bitrate > 0 ? Math.round(bitrate / 1000) : undefined,
      secret: randomBytes(24).toString("hex"),
      size: fs.statSync(candidate).size,
    });
  }

  async albumForSong(remoteId, storefront) {
    if (this.albumIds.has(remoteId)) return this.albumIds.get(remoteId);
    const url = `https://music.apple.com/${storefront || "us"}/song/x/${remoteId}`;
    const lookup = await this.request("/api/v1/lookup", {
      method: "POST",
      body: { url },
      timeoutMs: 10_000,
    });
    const albumId = String(lookup?.album_id || "").trim();
    if (!/^\d{1,20}$/.test(albumId)) return null;
    this.albumIds.set(remoteId, albumId);
    return albumId;
  }

  async findDownloadedFile(remoteId, albumId) {
    const cached = this.validCachedFile(remoteId);
    if (cached) return cached;
    let album;
    try {
      album = await this.request(
        `/api/v1/library/albums/${encodeURIComponent(albumId)}`,
        { timeoutMs: 5000 },
      );
    } catch (error) {
      if (error instanceof AmdlError && error.status === 404) return null;
      return null;
    }
    const file = albumFileFor(album, remoteId);
    return file ? this.fileRecord(remoteId, file) : null;
  }

  async queueDownload(remoteId, storefront) {
    this.queuedAt.set(remoteId, Date.now());
    const url = `https://music.apple.com/${storefront || "us"}/song/x/${remoteId}`;
    try {
      await this.request("/api/v1/downloads", {
        method: "POST",
        body: {
          urls: [url],
          overrides: {
            quality_priority: ["alac", "aac"],
            lossless_format: "flac",
          },
        },
        timeoutMs: 15_000,
      });
    } catch (error) {
      if (!(error instanceof AmdlError) || error.code !== "no_urls_accepted") {
        throw error;
      }
      const results = Array.isArray(error.details?.results) ? error.details.results : [];
      const alreadyQueued =
        results.length > 0 &&
        results.every((result) =>
          ["accepted", "pending", "already_downloaded", "duplicate_active"].includes(
            result?.status,
          ),
        );
      if (!alreadyQueued) throw error;
    }
  }

  startBackgroundPoll(remoteId, albumId) {
    if (this.backgroundPolls.has(remoteId)) return;
    const poll = (async () => {
      const deadline = Date.now() + BACKGROUND_BUDGET_MS;
      while (!this.closed && Date.now() < deadline) {
        await wait(2000);
        const record = await this.findDownloadedFile(remoteId, albumId);
        if (record) return record;
      }
      return null;
    })().finally(() => {
      this.backgroundPolls.delete(remoteId);
    });
    this.backgroundPolls.set(remoteId, poll);
  }

  async resolveNative(remoteId, quality = null) {
    const id = String(remoteId || "").trim();
    if (!/^\d{1,20}$/.test(id)) return null;
    const cached = this.validCachedFile(id);
    if (cached) return cached;
    const account = await this.activeAccount();
    if (!account) return null;
    const deadline = Date.now() + this.nativeWaitMs;
    let albumId;
    try {
      albumId = await this.albumForSong(id, account.region || "us");
    } catch {
      return null;
    }
    if (!albumId) return null;
    const existing = await this.findDownloadedFile(id, albumId);
    if (existing) return existing;
    try {
      if (
        !this.queuedAt.has(id) ||
        Date.now() - this.queuedAt.get(id) > 5 * 60 * 1000
      ) {
        await this.queueDownload(id, account.region || "us");
      }
    } catch {
      return null;
    }
    while (Date.now() < deadline && !this.closed) {
      const record = await this.findDownloadedFile(id, albumId);
      if (record) return record;
      await wait(650);
    }
    this.startBackgroundPoll(id, albumId);
    return null;
  }

  async ensureLibrary(account) {
    if (!account?.id) return null;
    const last = this.libraryReadyAt.get(account.id) || 0;
    if (Date.now() - last < 30_000) return account;
    try {
      await this.request(`/api/v1/accounts/${encodeURIComponent(account.id)}`, {
        method: "PATCH",
        body: { apple_library: true },
        timeoutMs: 5000,
      });
    } catch {}
    let running = false;
    try {
      await this.request("/api/v1/apple-library/sync", {
        method: "POST",
        body: { mode: "incremental", account: account.id },
        timeoutMs: 8000,
      });
      running = true;
    } catch (error) {
      if (error instanceof AmdlError && error.code === "apple_library_sync_running") {
        running = true;
      }
    }
    const deadline = Date.now() + 7000;
    while (running && Date.now() < deadline && !this.closed) {
      try {
        const status = await this.request("/api/v1/apple-library/status", {
          timeoutMs: 4000,
        });
        const entries = Array.isArray(status?.accounts) ? status.accounts : [];
        const current =
          entries.find((entry) => entry?.account_id === account.id) || entries[0] || null;
        if (!current || current.state !== "running") break;
      } catch {
        break;
      }
      await wait(600);
    }
    this.libraryReadyAt.set(account.id, Date.now());
    return account;
  }

  async libraryPage(account, kind, page, pageSize = 50) {
    await this.ensureLibrary(account);
    const offset = Math.max(0, Number(page) || 0) * pageSize;
    const params = new URLSearchParams({
      account: account.id,
      limit: String(pageSize),
      offset: String(offset),
      sort: kind === "artists" ? "name" : "added",
      order: kind === "artists" ? "asc" : "desc",
    });
    const payload = await this.request(`/api/v1/apple-library/${kind}?${params}`);
    return {
      items: Array.isArray(payload?.items) ? payload.items : [],
      total: Number.isFinite(Number(payload?.total)) ? Number(payload.total) : 0,
    };
  }

  async listUserPlaylists(page = 0) {
    const account = await this.activeAccount();
    if (!account) return { playlists: [] };
    const { items, total } = await this.libraryPage(account, "playlists", page, 50);
    const playlists = [];
    for (const item of items) {
      const mapped = mapLibraryPlaylist(item);
      if (!mapped) continue;
      playlists.push(mapped);
      this.playlistMeta.set(mapped.remoteId, {
        name: mapped.title,
        artworkUrl: mapped.artworkUrl,
      });
    }
    const response = { playlists };
    const offset = Math.max(0, Number(page) || 0) * 50;
    if (total > offset + items.length) response.nextPage = Number(page) + 1;
    return response;
  }

  async playlistTracks(account, playlistId) {
    const params = new URLSearchParams({ account: account.id });
    const payload = await this.request(
      `/api/v1/apple-library/playlists/${encodeURIComponent(playlistId)}/tracks?${params}`,
      { timeoutMs: 15_000 },
    );
    return Array.isArray(payload?.items) ? payload.items : [];
  }

  async getPlaylist(playlistId) {
    const id = String(playlistId || "").trim();
    if (!id) return null;
    const account = await this.activeAccount();
    if (!account) return null;
    await this.ensureLibrary(account);
    let meta = this.playlistMeta.get(id);
    if (!meta) {
      const { items } = await this.libraryPage(account, "playlists", 0, 200);
      for (const item of items) {
        const mapped = mapLibraryPlaylist(item);
        if (!mapped) continue;
        this.playlistMeta.set(mapped.remoteId, {
          name: mapped.title,
          artworkUrl: mapped.artworkUrl,
        });
        if (mapped.remoteId === id) {
          meta = this.playlistMeta.get(id);
        }
      }
    }
    const rawTracks = await this.playlistTracks(account, id);
    const tracks = rawTracks.map(mapLibraryTrack).filter(Boolean);
    const playlist = {
      kind: "playlist",
      remoteId: id,
      title: meta?.name || "Lista de Apple Music",
      trackCount: tracks.length,
      ...(meta?.artworkUrl ? { artworkUrl: meta.artworkUrl } : {}),
    };
    return { playlist, tracks, incomplete: false };
  }

  async getLikes(page = 0) {
    const account = await this.activeAccount();
    if (!account) return { tracks: [] };
    await this.ensureLibrary(account);
    const { items } = await this.libraryPage(account, "playlists", 0, 200);
    const favorites = items.find((item) => item?.playlist_kind === "favorites");
    if (!favorites?.id) return { tracks: [] };
    const rawTracks = await this.playlistTracks(account, favorites.id);
    const all = rawTracks.map(mapLibraryTrack).filter(Boolean);
    const offset = Math.max(0, Number(page) || 0) * 50;
    const tracks = all.slice(offset, offset + 50);
    return all.length > offset + tracks.length
      ? { tracks, nextPage: Number(page) + 1 }
      : { tracks };
  }

  async getSubscriptions(page = 0) {
    const account = await this.activeAccount();
    if (!account) return { artists: [], tracks: [] };
    const { items, total } = await this.libraryPage(account, "artists", page, 50);
    const artists = items.map(mapLibraryArtist).filter(Boolean);
    const offset = Math.max(0, Number(page) || 0) * 50;
    const response = { artists, tracks: [] };
    if (total > offset + items.length) response.nextPage = Number(page) + 1;
    return response;
  }

  getNativeFile(remoteId) {
    return this.validCachedFile(String(remoteId || ""));
  }

  async closeChild() {
    const child = this.child;
    this.child = null;
    if (!child || child.exitCode !== null) return;
    child.kill();
    await Promise.race([
      new Promise((resolve) => child.once("exit", resolve)),
      wait(1500),
    ]);
  }

  async close() {
    this.closed = true;
    await this.closeChild();
    this.fileCache.clear();
    this.backgroundPolls.clear();
  }
}

export const amdlHelpers = {
  albumFileFor,
  codecDetails,
  mapLibraryArtist,
  mapLibraryPlaylist,
  mapLibraryTrack,
};
