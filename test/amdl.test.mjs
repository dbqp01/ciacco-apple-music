import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AmdlBridge, amdlHelpers } from "../src/amdl.mjs";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function nativeFileFixture() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ciacco-amdl-"));
  const downloads = path.join(dataDir, "amdl", "downloads", "library", "Daft Punk", "Discovery");
  fs.mkdirSync(downloads, { recursive: true });
  const filePath = path.join(downloads, "01. One More Time.flac");
  fs.writeFileSync(filePath, Buffer.alloc(8192, 7));
  return { dataDir, filePath };
}

test("AMDL native resolve maps a completed lossless slot into a local stream record", async () => {
  const { dataDir, filePath } = nativeFileFixture();
  const calls = [];
  try {
    const bridge = new AmdlBridge({
      dataDir,
      env: {},
      externalOrigin: "http://amdl.test",
      nativeWaitMs: 1000,
      fetch: async (input, init = {}) => {
        const url = new URL(String(input));
        calls.push({ path: url.pathname, method: init.method || "GET" });
        if (url.pathname === "/api/v1/accounts") {
          return jsonResponse({
            accounts: [{ id: "acct1", name: "user@example.test", region: "us", state: "active" }],
          });
        }
        if (url.pathname === "/api/v1/lookup") {
          const body = JSON.parse(init.body);
          assert.match(body.url, /\/us\/song\/x\/697195462$/);
          return jsonResponse({ id: "697195462", album_id: "697194953" });
        }
        if (url.pathname === "/api/v1/library/albums/697194953") {
          return jsonResponse({
            id: "697194953",
            tracks: [
              {
                song_id: "697195462",
                files: [
                  {
                    slot: "main",
                    audio_state: "done",
                    codec: "flac",
                    bitrate: 1_021_991,
                    path: filePath,
                  },
                ],
              },
            ],
          });
        }
        throw new Error(`Unexpected AMDL URL ${url}`);
      },
    });
    const record = await bridge.resolveNative("697195462", "lossless");
    assert.equal(record.path, filePath);
    assert.equal(record.mime, "audio/flac");
    assert.equal(record.bitrate, 1022);
    assert.equal(record.source, "Apple Music nativo (FLAC)");
    assert.match(record.secret, /^[a-f0-9]{48}$/);
    assert.equal(bridge.getNativeFile("697195462"), record);
    assert.equal(
      calls.some((call) => call.path === "/api/v1/downloads"),
      false,
    );
    await bridge.close();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("AMDL native resolve starts a FLAC download when the track is not cached", async () => {
  const { dataDir, filePath } = nativeFileFixture();
  let libraryReads = 0;
  let downloadBody = null;
  try {
    const bridge = new AmdlBridge({
      dataDir,
      env: {},
      externalOrigin: "http://amdl.test",
      nativeWaitMs: 3000,
      fetch: async (input, init = {}) => {
        const url = new URL(String(input));
        if (url.pathname === "/api/v1/accounts") {
          return jsonResponse({
            accounts: [{ id: "acct1", region: "us", state: "active" }],
          });
        }
        if (url.pathname === "/api/v1/lookup") {
          return jsonResponse({ album_id: "697194953" });
        }
        if (url.pathname === "/api/v1/library/albums/697194953") {
          libraryReads += 1;
          if (libraryReads === 1) return jsonResponse({ error: { code: "not_found" } }, 404);
          return jsonResponse({
            tracks: [
              {
                song_id: "697195462",
                files: [
                  {
                    slot: "main",
                    audio_state: "done",
                    codec: "flac",
                    path: filePath,
                  },
                ],
              },
            ],
          });
        }
        if (url.pathname === "/api/v1/downloads") {
          downloadBody = JSON.parse(init.body);
          return jsonResponse({ accepted: 1, rejected: 0, results: [{ status: "accepted" }] }, 202);
        }
        throw new Error(`Unexpected AMDL URL ${url}`);
      },
    });
    const record = await bridge.resolveNative("697195462", "lossless");
    assert.equal(record.source, "Apple Music nativo (FLAC)");
    assert.equal(downloadBody.urls[0], "https://music.apple.com/us/song/x/697195462");
    assert.deepEqual(downloadBody.overrides, {
      quality_priority: ["alac", "aac"],
      lossless_format: "flac",
    });
    assert.ok(libraryReads >= 2);
    await bridge.close();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("AMDL auth opens the local console and follows account readiness", async () => {
  const { dataDir } = nativeFileFixture();
  let accounts = [];
  let opened = "";
  let loggedOut = null;
  try {
    const bridge = new AmdlBridge({
      dataDir,
      env: {},
      externalOrigin: "http://amdl.test",
      openBrowser(url) {
        opened = url;
      },
      fetch: async (input, init = {}) => {
        const url = new URL(String(input));
        if (url.pathname === "/api/v1/accounts") {
          return jsonResponse({ accounts });
        }
        if (url.pathname === "/api/v1/wrapper/logout") {
          loggedOut = JSON.parse(init.body);
          accounts = [];
          return jsonResponse({ status: "logged_out" });
        }
        throw new Error(`Unexpected AMDL URL ${url}`);
      },
    });
    const idle = await bridge.authStatus();
    assert.equal(idle.method, "browser");
    assert.equal(idle.state, "idle");
    const pending = await bridge.beginAuth();
    assert.equal(pending.state, "pending");
    assert.equal(opened, "http://amdl.test/console/");
    accounts = [{ id: "acct1", name: "user@example.test", region: "us", state: "active" }];
    const connected = await bridge.authStatus();
    assert.equal(connected.authenticated, true);
    assert.equal(connected.state, "connected");
    const loggedOutStatus = await bridge.logout();
    assert.equal(loggedOutStatus.authenticated, false);
    assert.deepEqual(loggedOut, { account_id: "acct1" });
    await bridge.close();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("AMDL remains guest-only when there is no active account", async () => {
  const { dataDir } = nativeFileFixture();
  try {
    const bridge = new AmdlBridge({
      dataDir,
      env: {},
      externalOrigin: "http://amdl.test",
      fetch: async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/api/v1/accounts") return jsonResponse({ accounts: [] });
        throw new Error(`Unexpected AMDL URL ${url}`);
      },
    });
    assert.equal(await bridge.resolveNative("697195462", "lossless"), null);
    assert.equal(amdlHelpers.codecDetails({ codec: "alac" }).mime, "audio/mp4");
    await bridge.close();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("AMDL imports favorites, playlists and followed artists from the Apple library cache", async () => {
  const { dataDir } = nativeFileFixture();
  const calls = [];
  const rawTrack = (id, name) => ({
    song_id: id,
    catalog_id: `90${id}`,
    name,
    artist_name: "Daft Punk",
    album_name: "Discovery",
    duration_ms: 320000,
    artwork_url: "https://is1-ssl.mzstatic.com/image/100x100bb.jpg",
  });
  try {
    const bridge = new AmdlBridge({
      dataDir,
      env: {},
      externalOrigin: "http://amdl.test",
      fetch: async (input, init = {}) => {
        const url = new URL(String(input));
        calls.push(`${init.method || "GET"} ${url.pathname}`);
        if (url.pathname === "/api/v1/accounts") {
          return jsonResponse({
            accounts: [{ id: "acct1", region: "us", state: "active" }],
          });
        }
        if (url.pathname === "/api/v1/accounts/acct1") {
          return jsonResponse({ id: "acct1", apple_library: true });
        }
        if (url.pathname === "/api/v1/apple-library/sync") {
          return jsonResponse({ state: "running" }, 202);
        }
        if (url.pathname === "/api/v1/apple-library/status") {
          return jsonResponse({
            accounts: [{ account_id: "acct1", state: "idle", counts: { songs: 5 } }],
          });
        }
        if (url.pathname === "/api/v1/apple-library/playlists") {
          return jsonResponse({
            total: 2,
            items: [
              { id: "p.fav", name: "Favoritos", playlist_kind: "favorites" },
              {
                id: "p.own",
                name: "Mi lista",
                track_count: 2,
                artwork_url: "https://is1-ssl.mzstatic.com/image/100x100bb.jpg",
              },
            ],
          });
        }
        if (url.pathname === "/api/v1/apple-library/playlists/p.fav/tracks") {
          return jsonResponse({
            items: [rawTrack("1", "One More Time"), rawTrack("2", "Aerodynamic")],
          });
        }
        if (url.pathname === "/api/v1/apple-library/playlists/p.own/tracks") {
          return jsonResponse({
            items: [rawTrack("1", "One More Time"), rawTrack("3", "Digital Love")],
          });
        }
        if (url.pathname === "/api/v1/apple-library/artists") {
          assert.equal(url.searchParams.get("sort"), "name");
          assert.equal(url.searchParams.get("order"), "asc");
          return jsonResponse({
            total: 1,
            items: [
              {
                id: "r.1",
                catalog_id: "5468295",
                name: "Daft Punk",
                artwork_url: "https://is1-ssl.mzstatic.com/image/100x100bb.jpg",
              },
            ],
          });
        }
        throw new Error(`Unexpected AMDL URL ${url}`);
      },
    });
    const auth = await bridge.authStatus();
    assert.equal(auth.authenticated, true);
    assert.equal(auth.libraryImportAvailable, true);
    const playlists = await bridge.listUserPlaylists(0);
    assert.deepEqual(
      playlists.playlists.map((playlist) => playlist.title),
      ["Favoritos", "Mi lista"],
    );
    const detail = await bridge.getPlaylist("p.own");
    assert.equal(detail.playlist.title, "Mi lista");
    assert.equal(detail.tracks.length, 2);
    assert.equal(detail.tracks[0].remoteId, "901");
    assert.equal(detail.tracks[0].lossless, true);
    const likes = await bridge.getLikes(0);
    assert.equal(likes.tracks.length, 2);
    const subscriptions = await bridge.getSubscriptions(0);
    assert.equal(subscriptions.artists[0].remoteId, "5468295");
    assert.ok(calls.includes("PATCH /api/v1/accounts/acct1"));
    assert.ok(calls.includes("POST /api/v1/apple-library/sync"));
    await bridge.close();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
