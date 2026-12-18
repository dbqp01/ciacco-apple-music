import assert from "node:assert/strict";
import test from "node:test";

let fetchHandler;
globalThis.ciacco = {
  sessionOnly: true,
  http: {
    fetch(url, options) {
      return fetchHandler(url, options);
    }
  }
};
await import("../index.js");
const plugin = globalThis.plugin;

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, body: JSON.stringify(body) };
}

test.beforeEach(() => {
  fetchHandler = () => jsonResponse({ resultCount: 0, results: [] });
});

test("search maps iTunes songs and derives album and artist for Todo", () => {
  fetchHandler = () =>
    jsonResponse({
      resultCount: 1,
      results: [
        {
          wrapperType: "track",
          kind: "song",
          trackId: 1,
          trackName: "One More Time",
          artistName: "Daft Punk",
          artistId: 27,
          collectionId: 302127,
          collectionName: "Discovery",
          trackTimeMillis: 320357,
          releaseDate: "2001-03-12T08:00:00Z",
          artworkUrl100: "https://is1-ssl.mzstatic.com/image/100x100bb.jpg",
          previewUrl: "https://audio-ssl.itunes.apple.com/preview.m4a"
        }
      ]
    });
  const result = plugin.search("daft punk", "all", 0);
  assert.deepEqual(result.items.map((item) => item.kind), ["track", "album", "artist"]);
  assert.equal(result.items[0].artworkUrl, "https://is1-ssl.mzstatic.com/image/600x600bb.jpg");
  assert.equal(result.items[2].remoteId, "27");
});

test("resolveStream returns only a validated HTTPS Apple preview", () => {
  fetchHandler = () =>
    jsonResponse({
      results: [
        {
          wrapperType: "track",
          kind: "song",
          trackId: 1,
          previewUrl: "https://audio-ssl.itunes.apple.com/itunes-assets/preview.m4a"
        }
      ]
    });
  assert.deepEqual(plugin.resolveStream("1"), {
    url: "https://audio-ssl.itunes.apple.com/itunes-assets/preview.m4a",
    headers: {},
    mime: "audio/mp4",
    bitrate: null
  });
});

test("search is pagination-safe and rejects empty or invalid ids", () => {
  assert.deepEqual(plugin.search("", "track", 0), { items: [], nextPage: null });
  assert.deepEqual(plugin.search("daft", "track", 1), { items: [], nextPage: null });
  assert.throws(() => plugin.resolveStream("https://evil.example"), /not_available|Error/);
});
