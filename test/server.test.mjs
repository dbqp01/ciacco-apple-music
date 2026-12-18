import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createPluginServer } from "../src/server.mjs";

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

test("Apple Music resolve endpoint never returns the iTunes preview", async () => {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ciacco-apple-server-"));
  const resolvedCalls = [];
  const server = createPluginServer({
    origin,
    dataDir: directory,
    sidecarToken: "apm_test",
    env: {},
    catalog: {
      async getTrack(remoteId) {
        return {
          kind: "track",
          remoteId,
          title: "One More Time",
          artists: ["Daft Punk"],
          durationMs: 320_357,
          previewUrl: "https://audio-ssl.itunes.apple.com/preview.m4a",
        };
      },
    },
    youtube: {
      async resolveTrack(track, quality) {
        resolvedCalls.push({ track, quality });
        return {
          url: "http://127.0.0.1:47910/v1/audio/video1",
          headers: { Authorization: "Bearer ytm_test" },
          mime: "audio/webm",
          source: "YouTube Music (coincidencia)",
        };
      },
    },
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  try {
    const response = await fetch(`${origin}/v1/streams/resolve`, {
      method: "POST",
      headers: {
        Authorization: "Bearer apm_test",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ remoteId: "123", quality: "normal" }),
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(
      body.url,
      "http://127.0.0.1:47910/v1/audio/video1",
    );
    assert.notEqual(
      body.url,
      "https://audio-ssl.itunes.apple.com/preview.m4a",
    );
    assert.equal(body.source, "YouTube Music (coincidencia)");
    assert.equal(resolvedCalls[0].track.remoteId, "123");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("Apple Music exposes guest auth for local credential discovery without a fake account", async () => {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ciacco-apple-auth-"));
  const server = createPluginServer({
    origin,
    dataDir: directory,
    sidecarToken: "apm_test",
    env: {},
    youtube: { async close() {} },
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  try {
    const response = await fetch(`${origin}/v1/auth/status`, {
      headers: { Authorization: "Bearer apm_test" },
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.authenticated, false);
    assert.equal(body.method, "guest");
    assert.match(body.error, /Modo invitado/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("Apple Music serves a verified native file with HTTP Range", async () => {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ciacco-apple-native-"));
  const filePath = path.join(directory, "native.flac");
  fs.writeFileSync(filePath, Buffer.alloc(8192, 3));
  const nativeRecord = {
    path: filePath,
    mime: "audio/flac",
    bitrate: 1022,
    source: "Apple Music nativo (FLAC)",
    secret: "native_secret",
  };
  const server = createPluginServer({
    origin,
    dataDir: directory,
    sidecarToken: "apm_test",
    env: {},
    catalog: {
      async getTrack() {
        throw new Error("guest catalog should not be called for native playback");
      },
    },
    youtube: {
      async resolveTrack() {
        throw new Error("guest fallback should not be called for native playback");
      },
      async close() {},
    },
    amdl: {
      async resolveNative() {
        return nativeRecord;
      },
      getNativeFile(id) {
        return id === "697195462" ? nativeRecord : null;
      },
      async close() {},
    },
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  try {
    const resolvedResponse = await fetch(`${origin}/v1/streams/resolve`, {
      method: "POST",
      headers: {
        Authorization: "Bearer apm_test",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ remoteId: "697195462", quality: "lossless" }),
    });
    assert.equal(resolvedResponse.status, 200);
    const resolved = await resolvedResponse.json();
    assert.equal(resolved.mime, "audio/flac");
    assert.equal(resolved.source, "Apple Music nativo (FLAC)");
    assert.equal(resolved.headers.Authorization, "Bearer native_secret");
    const rangeResponse = await fetch(resolved.url, {
      headers: {
        Authorization: resolved.headers.Authorization,
        Range: "bytes=0-1023",
      },
    });
    assert.equal(rangeResponse.status, 206);
    assert.equal(rangeResponse.headers.get("content-range"), "bytes 0-1023/8192");
    assert.equal((await rangeResponse.arrayBuffer()).byteLength, 1024);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("Apple Music library routes require AMDL auth and return playlists when connected", async () => {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ciacco-apple-import-"));
  const server = createPluginServer({
    origin,
    dataDir: directory,
    sidecarToken: "apm_test",
    env: {},
    youtube: { async close() {} },
    amdl: {
      async activeAccount() {
        return { id: "acct1", state: "active" };
      },
      async listUserPlaylists() {
        return {
          playlists: [{ kind: "playlist", remoteId: "p.own", title: "Mi lista" }],
        };
      },
      async getPlaylist(id) {
        return {
          playlist: { kind: "playlist", remoteId: id, title: "Mi lista" },
          tracks: [
            {
              kind: "track",
              remoteId: "901",
              title: "One More Time",
              artists: ["Daft Punk"],
              album: "Discovery",
              durationMs: 320000,
              lossless: true,
            },
          ],
        };
      },
      async close() {},
    },
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  try {
    const headers = { Authorization: "Bearer apm_test" };
    const playlists = await fetch(`${origin}/v1/user/playlists?page=0`, { headers });
    assert.equal(playlists.status, 200);
    assert.equal((await playlists.json()).playlists[0].title, "Mi lista");
    const detail = await fetch(`${origin}/v1/playlists/p.own`, { headers });
    assert.equal(detail.status, 200);
    assert.equal((await detail.json()).tracks[0].remoteId, "901");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("Apple Music import without an AMDL account reports auth_required", async () => {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ciacco-apple-guest-import-"));
  const server = createPluginServer({
    origin,
    dataDir: directory,
    sidecarToken: "apm_test",
    env: {},
    youtube: { async close() {} },
    amdl: {
      async activeAccount() {
        return null;
      },
      async close() {},
    },
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  try {
    const response = await fetch(`${origin}/v1/user/likes?page=0`, {
      headers: { Authorization: "Bearer apm_test" },
    });
    assert.equal(response.status, 401);
    assert.equal((await response.json()).error.code, "auth_required");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
