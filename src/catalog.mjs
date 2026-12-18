import { ProviderError, readLimitedJson } from "@ciacco/provider-kit";

const SEARCH_URL = "https://itunes.apple.com/search";
const LOOKUP_URL = "https://itunes.apple.com/lookup";
const HOME_SONGS =
  "https://rss.marketingtools.apple.com/api/v2/us/music/most-played/12/songs.json";
const HOME_ALBUMS =
  "https://rss.marketingtools.apple.com/api/v2/us/music/most-played/12/albums.json";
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

function artwork(value) {
  const url = label(value).replace(/\/100x100bb\./, "/600x600bb.");
  return /^https:\/\/is\d-ssl\.mzstatic\.com\//.test(url) ? url : undefined;
}

function releaseYear(value) {
  const match = /^(\d{4})/.exec(String(value || ""));
  return match ? Number(match[1]) : undefined;
}

export function mapTrack(item) {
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
    durationMs: duration > 0 && duration <= 2147483647 ? duration : 0,
    lossless: false,
  };
  const image = artwork(item?.artworkUrl100);
  if (image) mapped.artworkUrl = image;
  return mapped;
}

export function mapAlbum(item) {
  const id = positiveInteger(item?.collectionId ?? item?.id);
  const title = label(item?.collectionName ?? item?.name);
  if (!id || !title) return null;
  const mapped = {
    kind: "album",
    remoteId: String(id),
    title,
    artists: label(item?.artistName) ? [label(item.artistName)] : [],
  };
  const year = releaseYear(item?.releaseDate);
  if (year && year <= 2147483647) mapped.year = year;
  const image = artwork(item?.artworkUrl100);
  if (image) mapped.artworkUrl = image;
  return mapped;
}

export function mapArtist(item) {
  const id = positiveInteger(item?.artistId);
  const name = label(item?.artistName);
  if (!id || !name) return null;
  const mapped = {
    kind: "artist",
    remoteId: String(id),
    name,
  };
  const image = artwork(item?.artworkUrl100);
  if (image) mapped.artworkUrl = image;
  return mapped;
}

function rowsOf(payload) {
  return Array.isArray(payload?.results) ? payload.results : [];
}

function mapRows(rows, mapper) {
  const output = [];
  const seen = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    const mapped = mapper(row);
    if (!mapped || seen.has(mapped.remoteId)) continue;
    seen.add(mapped.remoteId);
    output.push(mapped);
  }
  return output;
}

function storefrontFrom(env) {
  const value = String(env.APPLE_STOREFRONT || "US").trim().toUpperCase();
  return /^[A-Z]{2}$/.test(value) ? value : "US";
}

export class AppleCatalog {
  constructor({ fetch: fetchImpl = globalThis.fetch, env = process.env } = {}) {
    this.fetch = fetchImpl;
    this.storefront = storefrontFrom(env);
  }

  async json(url) {
    let response;
    try {
      response = await this.fetch(url, {
        headers: {
          Accept: "application/json",
          "User-Agent": "Ciacco-Apple-Music-Sidecar/0.2.0",
        },
        redirect: "manual",
        signal: AbortSignal.timeout(12_000),
      });
    } catch {
      throw new ProviderError(
        502,
        "temporarily_unavailable",
        "No se pudo contactar con el catálogo de Apple Music",
      );
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new ProviderError(
        response.status === 404 ? 404 : response.status === 429 ? 429 : 502,
        response.status === 404
          ? "not_available"
          : response.status === 429
            ? "rate_limited"
            : "upstream_error",
        `Apple Music respondió HTTP ${response.status}`,
      );
    }
    return readLimitedJson(response, 4 * 1024 * 1024);
  }

  async search(queryValue, kindValue, pageValue) {
    const term = String(queryValue || "").trim();
    if (!term) return { items: [], nextPage: null };
    if (term.length > 240) {
      throw new ProviderError(400, "invalid_argument", "La consulta es demasiado larga");
    }
    const page = Number(pageValue ?? 0);
    if (!Number.isSafeInteger(page) || page < 0 || page > 10_000) {
      throw new ProviderError(400, "invalid_argument", "La página no es válida");
    }
    if (page > 0) return { items: [], nextPage: null };
    const kind = String(kindValue || "track").toLowerCase();
    if (!["all", "track", "album", "artist", "playlist"].includes(kind)) {
      throw new ProviderError(400, "invalid_argument", "Tipo de búsqueda Apple Music no válido");
    }
    if (kind === "playlist") return { items: [], nextPage: null };
    const params = new URLSearchParams({
      term,
      media: "music",
      country: this.storefront,
      lang: "es_mx",
      limit: String(PAGE_SIZE),
      entity: kind === "album" ? "album" : kind === "artist" ? "musicArtist" : "song",
    });
    const rows = rowsOf(await this.json(`${SEARCH_URL}?${params}`));
    if (kind === "album") return { items: mapRows(rows, mapAlbum), nextPage: null };
    if (kind === "artist") return { items: mapRows(rows, mapArtist), nextPage: null };
    const tracks = mapRows(rows, mapTrack);
    if (kind === "track") return { items: tracks, nextPage: null };

    const albums = [];
    const artists = [];
    const seenAlbums = new Set();
    const seenArtists = new Set();
    for (const row of rows) {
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
  }

  async lookup(idValue, entity, limit = 200) {
    const id = String(idValue || "").trim();
    if (!MAX_ID.test(id)) {
      throw new ProviderError(400, "invalid_argument", "Identificador de Apple Music no válido");
    }
    const params = new URLSearchParams({
      id,
      entity,
      country: this.storefront,
      limit: String(limit),
    });
    return rowsOf(await this.json(`${LOOKUP_URL}?${params}`));
  }

  async getTrack(remoteId) {
    const rows = await this.lookup(remoteId, "song", 10);
    const track = rows
      .filter((row) => row.wrapperType === "track" && row.kind === "song")
      .map(mapTrack)
      .find(Boolean);
    if (!track) {
      throw new ProviderError(404, "not_available", "Apple Music no devolvió esa pista");
    }
    return track;
  }

  async getAlbum(remoteId) {
    const rows = await this.lookup(remoteId, "song", 200);
    const album = mapAlbum(rows.find((row) => row.wrapperType === "collection"));
    if (!album) {
      throw new ProviderError(404, "not_available", "Apple Music no devolvió ese álbum");
    }
    return {
      album,
      tracks: mapRows(
        rows.filter((row) => row.wrapperType === "track"),
        mapTrack,
      ),
      incomplete: false,
    };
  }

  async getArtist(remoteId) {
    const rows = await this.lookup(remoteId, "album", 50);
    const artist = mapArtist(rows.find((row) => row.wrapperType === "artist"));
    if (!artist) {
      throw new ProviderError(404, "not_available", "Apple Music no devolvió ese artista");
    }
    let tracks = [];
    try {
      const search = await this.search(artist.name, "track", 0);
      tracks = search.items.filter((item) => item.kind === "track").slice(0, 25);
    } catch {}
    return {
      artist,
      tracks,
      albums: mapRows(
        rows.filter((row) => row.wrapperType === "collection"),
        mapAlbum,
      ),
      playlists: [],
      similarArtists: [],
      radioId: null,
    };
  }

  async getHome() {
    const [songsResult, albumsResult] = await Promise.allSettled([
      this.json(HOME_SONGS),
      this.json(HOME_ALBUMS),
    ]);
    const shelves = [];
    if (songsResult.status === "fulfilled") {
      const tracks = mapRows(songsResult.value?.feed?.results, mapTrack);
      if (tracks.length > 0) {
        shelves.push({
          id: "apple-most-played-songs",
          title: "Más escuchadas",
          subtitle: "Apple Music · audio completo por coincidencia",
          items: tracks,
        });
      }
    }
    if (albumsResult.status === "fulfilled") {
      const albums = mapRows(albumsResult.value?.feed?.results, mapAlbum);
      if (albums.length > 0) {
        shelves.push({
          id: "apple-most-played-albums",
          title: "Álbumes populares",
          items: albums,
        });
      }
    }
    if (shelves.length === 0) {
      throw new ProviderError(
        502,
        "upstream_error",
        "Apple Music no devolvió catálogo para Inicio",
      );
    }
    return { shelves };
  }
}
