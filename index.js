"use strict";

const SEARCH_URL = "https://itunes.apple.com/search";
const LOOKUP_URL = "https://itunes.apple.com/lookup";
const HOME_SONGS =
  "https://rss.applemarketingtools.com/api/v2/us/music/most-played/12/songs.json";
const HOME_ALBUMS =
  "https://rss.applemarketingtools.com/api/v2/us/music/most-played/12/albums.json";
const PAGE_SIZE = 25;
const MAX_ID = /^\d{1,20}$/;

function label(value) {
  if (typeof value !== "string" || value.length > 1024) return "";
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/g, " ")
    .trim();
}

function positiveInteger(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
}

function readJson(url) {
  let response;
  try {
    response = ciacco.http.fetch(url, {
      method: "GET",
      headers: { Accept: "application/json", "User-Agent": "Ciacco-Apple-Preview/1.0" }
    });
  } catch (_) {
    throw new Error("temporarily_unavailable");
  }
  const status = response && response.status;
  if (status === 429) throw new Error("rate_limited");
  if (status === 401 || status === 403) throw new Error("restricted");
  if (status === 404 || status === 410) throw new Error("not_available");
  if (status === 408 || (status >= 500 && status <= 599)) {
    throw new Error("temporarily_unavailable");
  }
  if (!response || response.ok !== true || status !== 200) throw new Error();
  try {
    return JSON.parse(response.body);
  } catch (_) {
    throw new Error();
  }
}

function artwork(value) {
  const url = label(value).replace(/\/100x100bb\./, "/600x600bb.");
  return /^https:\/\/is\d-ssl\.mzstatic\.com\//.test(url) ? url : undefined;
}

function releaseYear(value) {
  const match = /^(\d{4})/.exec(String(value || ""));
  return match ? Number(match[1]) : undefined;
}

function mapTrack(item) {
  const id = positiveInteger(item?.trackId ?? item?.id);
  const title = label(item?.trackName ?? item?.name);
  const artist = label(item?.artistName);
  if (!id || !title) return null;
  const duration = positiveInteger(item?.trackTimeMillis);
  const mapped = {
    kind: "track",
    remoteId: String(id),
    title,
    artists: artist ? [artist] : [],
    album: label(item?.collectionName),
    durationMs: duration > 0 && duration <= 2147483647 ? duration | 0 : 0,
    lossless: false
  };
  const image = artwork(item?.artworkUrl100);
  if (image) mapped.artworkUrl = image;
  return mapped;
}

function mapAlbum(item) {
  const id = positiveInteger(item?.collectionId ?? item?.id);
  const title = label(item?.collectionName ?? item?.name);
  if (!id || !title) return null;
  const mapped = {
    kind: "album",
    remoteId: String(id),
    title,
    artists: label(item?.artistName) ? [label(item.artistName)] : []
  };
  const year = releaseYear(item?.releaseDate);
  if (year && year <= 2147483647) mapped.year = year | 0;
  const image = artwork(item?.artworkUrl100);
  if (image) mapped.artworkUrl = image;
  return mapped;
}

function mapArtist(item) {
  const id = positiveInteger(item?.artistId);
  const name = label(item?.artistName);
  if (!id || !name) return null;
  return {
    kind: "artist",
    remoteId: String(id),
    name
  };
}

function searchRequest(term, entity, limit) {
  const params =
    "?term=" + encodeURIComponent(term) +
    "&media=music&country=US&lang=es_mx&limit=" + limit +
    "&entity=" + entity;
  return readJson(SEARCH_URL + params);
}

function mapRows(rows, mapper) {
  const output = [];
  const seen = new Set();
  if (!Array.isArray(rows)) return output;
  for (const row of rows) {
    const mapped = mapper(row);
    if (!mapped || seen.has(mapped.remoteId)) continue;
    seen.add(mapped.remoteId);
    output.push(mapped);
  }
  return output;
}

globalThis.plugin = {
  getHome() {
    const songs = readJson(HOME_SONGS);
    const albums = readJson(HOME_ALBUMS);
    const shelves = [];
    const tracks = mapRows(songs?.feed?.results, mapTrack);
    if (tracks.length > 0) {
      shelves.push({
        id: "apple-most-played-songs",
        title: "Más escuchadas",
        subtitle: "Apple Music · previews de 30 segundos",
        items: tracks
      });
    }
    const albumItems = mapRows(albums?.feed?.results, mapAlbum);
    if (albumItems.length > 0) {
      shelves.push({
        id: "apple-most-played-albums",
        title: "Álbumes populares",
        items: albumItems
      });
    }
    return { shelves };
  },

  search(query, kind, page) {
    const term = String(query || "").trim();
    const selectedKind = String(kind || "track").toLowerCase();
    const pageNumber = page == null ? 0 : Number(page);
    if (!Number.isInteger(pageNumber) || pageNumber < 0 || pageNumber > 10000) {
      throw new Error();
    }
    if (!term) return { items: [], nextPage: null };
    if (pageNumber > 0) return { items: [], nextPage: null };
    if (selectedKind === "playlist") return { items: [], nextPage: null };
    if (selectedKind === "album") {
      return {
        items: mapRows(searchRequest(term, "album", PAGE_SIZE)?.results, mapAlbum),
        nextPage: null
      };
    }
    if (selectedKind === "artist") {
      return {
        items: mapRows(searchRequest(term, "musicArtist", PAGE_SIZE)?.results, mapArtist),
        nextPage: null
      };
    }

    const rows = searchRequest(term, "song", PAGE_SIZE)?.results;
    const tracks = mapRows(rows, mapTrack);
    if (selectedKind === "track") {
      return { items: tracks, nextPage: null };
    }
    if (selectedKind !== "all") throw new Error();

    const albums = [];
    const artists = [];
    const seenAlbums = new Set();
    const seenArtists = new Set();
    for (const row of Array.isArray(rows) ? rows : []) {
      const album = mapAlbum(row);
      if (album && !seenAlbums.has(album.remoteId) && albums.length < 10) {
        seenAlbums.add(album.remoteId);
        albums.push(album);
      }
      const artist = mapArtist(row);
      if (artist && !seenArtists.has(artist.remoteId) && artists.length < 10) {
        seenArtists.add(artist.remoteId);
        artists.push(artist);
      }
    }
    return { items: tracks.concat(albums, artists), nextPage: null };
  },

  getAlbum(remoteId) {
    const id = String(remoteId || "");
    if (!MAX_ID.test(id)) throw new Error();
    const payload = readJson(
      LOOKUP_URL + "?id=" + id + "&entity=song&country=US&limit=200"
    );
    const rows = Array.isArray(payload?.results) ? payload.results : [];
    const albumRow = rows.find((row) => row.wrapperType === "collection");
    const album = mapAlbum(albumRow);
    if (!album) throw new Error("not_available");
    return {
      album,
      tracks: rows
        .filter((row) => row.wrapperType === "track")
        .map((row) => mapTrack(row))
        .filter(Boolean)
    };
  },

  resolveStream(remoteId) {
    const id = String(remoteId || "");
    if (!MAX_ID.test(id)) throw new Error();
    const payload = readJson(
      LOOKUP_URL + "?id=" + id + "&entity=song&country=US"
    );
    const rows = Array.isArray(payload?.results) ? payload.results : [];
    const track = rows.find((row) => row.wrapperType === "track" && row.kind === "song");
    const preview = label(track?.previewUrl);
    if (!preview || !/^https:\/\/[a-z0-9.-]+\.apple\.com\//i.test(preview)) {
      throw new Error("not_available");
    }
    return {
      url: preview,
      headers: {},
      mime: "audio/mp4",
      bitrate: null
    };
  }
};
