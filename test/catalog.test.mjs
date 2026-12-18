import assert from "node:assert/strict";
import test from "node:test";
import { AppleCatalog } from "../src/catalog.mjs";

const song = {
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
  previewUrl: "https://audio-ssl.itunes.apple.com/preview.m4a",
};

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("catalog search maps songs and derives albums and artists for Todo", async () => {
  const catalog = new AppleCatalog({
    env: { APPLE_STOREFRONT: "US" },
    fetch: async (input) => {
      const url = new URL(String(input));
      assert.equal(url.hostname, "itunes.apple.com");
      assert.equal(url.searchParams.get("entity"), "song");
      return jsonResponse({ resultCount: 1, results: [song] });
    },
  });
  const result = await catalog.search("daft punk", "all", 0);
  assert.deepEqual(
    result.items.map((item) => item.kind),
    ["track", "album", "artist"],
  );
  assert.equal(
    result.items[0].artworkUrl,
    "https://is1-ssl.mzstatic.com/image/600x600bb.jpg",
  );
  assert.equal(result.items[0].durationMs, 320357);
  assert.equal(result.items[1].year, 2001);
  assert.equal(result.items[2].remoteId, "27");
});

test("catalog never returns the iTunes preview as the stream", async () => {
  const catalog = new AppleCatalog({
    fetch: async () =>
      jsonResponse({
        resultCount: 1,
        results: [song],
      }),
  });
  const track = await catalog.getTrack("1");
  assert.equal(track.remoteId, "1");
  assert.equal("url" in track, false);
  assert.equal(track.lossless, false);
});

test("catalog pagination and identifiers stay bounded", async () => {
  const catalog = new AppleCatalog({
    fetch: async () => jsonResponse({ results: [] }),
  });
  assert.deepEqual(await catalog.search("", "track", 0), {
    items: [],
    nextPage: null,
  });
  assert.deepEqual(await catalog.search("daft", "track", 1), {
    items: [],
    nextPage: null,
  });
  await assert.rejects(
    catalog.getTrack("https://evil.example"),
    /Identificador de Apple Music no válido/,
  );
});

test("home uses the canonical Apple RSS host without a redirect", async () => {
  const seen = [];
  const catalog = new AppleCatalog({
    fetch: async (input) => {
      const url = new URL(String(input));
      seen.push(url.hostname);
      assert.equal(url.hostname, "rss.marketingtools.apple.com");
      if (url.pathname.endsWith("/songs.json")) {
        return jsonResponse({
          feed: {
            results: [
              {
                id: "1",
                name: "One More Time",
                artistName: "Daft Punk",
                artworkUrl100: "https://is1-ssl.mzstatic.com/image/100x100bb.jpg",
              },
            ],
          },
        });
      }
      return jsonResponse({
        feed: {
          results: [
            {
              id: "302127",
              name: "Discovery",
              artistName: "Daft Punk",
            },
          ],
        },
      });
    },
  });
  const home = await catalog.getHome();
  assert.deepEqual(
    home.shelves.map((shelf) => [shelf.id, shelf.items.length]),
    [
      ["apple-most-played-songs", 1],
      ["apple-most-played-albums", 1],
    ],
  );
  assert.deepEqual(seen.sort(), [
    "rss.marketingtools.apple.com",
    "rss.marketingtools.apple.com",
  ]);
});
