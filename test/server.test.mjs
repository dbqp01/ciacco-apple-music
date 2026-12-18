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
