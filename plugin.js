// Torcino Player: a list of magnet links the person keeps, shown on the Home, played by the Torcino app.
//
// The magnets live in one `list` setting (Kino syncs it between the person's phone and TV). Nothing here touches the network:
// the plugin only parses and tidies the magnets and hands the chosen one to the resolver app (`external`, protocol "magnet").
// The one outside lookup is `kino.meta` (Kino's own TMDB), best effort, to give a magnet a poster.

const RESOLVER = "com.kino.torcino";

// Used when a magnet carries no trackers (the DHT does most of the work anyway).
const DEFAULT_TRACKERS = [
  "udp://tracker.opentrackr.org:1337/announce",
  "udp://tracker.torrent.eu.org:451/announce",
  "udp://explodie.org:6969/announce",
  "udp://open.stealth.si:80/announce",
];

// A Kino `external.ref` is at most 2048 characters; leave room.
const MAX_MAGNET_CHARS = 1900;
const MAX_TRACKERS = 8;
const MAX_PEERS = 3;
const MAX_NAME_CHARS = 120;
const MAX_ROW_ITEMS = 60;
const MAX_HOME_ROWS = 20;
const MAX_ROW_NAME = 40;
const MAX_FILE_INDEX = 9999;

const DAY_MS = 24 * 60 * 60 * 1000;
const POSTER_TTL_MS = 30 * DAY_MS;
const NO_POSTER_TTL_MS = 2 * DAY_MS;
// kino.meta allows 30 calls a minute per plugin: a Home never spends more than this on lookups.
const MAX_LOOKUPS_PER_CALL = 12;
const LOOKUP_BATCH = 3;

// ---- i18n ----

const STRINGS = {
  es: {
    myMagnets: "Mis magnets",
    empty: "Agrega tu primer magnet en la configuración del plugin.",
    notFound: "Este magnet ya no es válido. Revísalo en la configuración del plugin.",
    errEmpty: "está vacío",
    errNotMagnet: "no es un magnet ni un hash",
    errBadHash: "su hash no es válido",
    errBadFile: "el número de archivo debe ser un número entero",
    errRowLong: "el nombre de la fila es demasiado largo",
    entry: "Revisa la entrada",
    summaryNone: "Todavía no hay magnets en la lista.",
    cacheCleared: "Carátulas guardadas borradas.",
    torcino: "Torcino",
  },
  en: {
    myMagnets: "My magnets",
    empty: "Add your first magnet in the plugin's settings.",
    notFound: "This magnet is no longer valid. Check it in the plugin's settings.",
    errEmpty: "is empty",
    errNotMagnet: "is not a magnet or a hash",
    errBadHash: "has an invalid hash",
    errBadFile: "the file number must be a whole number",
    errRowLong: "the row name is too long",
    entry: "Check entry",
    summaryNone: "There are no magnets in the list yet.",
    cacheCleared: "Saved posters cleared.",
    torcino: "Torcino",
  },
};

function t(key) {
  const lang = String(kino.lang || "es").startsWith("en") ? "en" : "es";
  return (STRINGS[lang] || STRINGS.es)[key] || key;
}

// ---- magnets ----

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** A 32-character base32 info hash as 40 lowercase hex characters, or null. */
function base32ToHex(s) {
  let bits = "";
  for (const ch of s.toUpperCase()) {
    const v = B32.indexOf(ch);
    if (v < 0) return null;
    bits += v.toString(2).padStart(5, "0");
  }
  let hex = "";
  for (let i = 0; i + 4 <= bits.length && hex.length < 40; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  return hex.length === 40 ? hex : null;
}

function safeDecode(s) {
  const plus = String(s).replace(/\+/g, " ");
  try {
    return decodeURIComponent(plus);
  } catch (_) {
    return plus;
  }
}

/** The info hash of a `btih` value (40 hex or 32 base32), lowercase hex, or null. */
function normalizeHash(v) {
  const s = String(v || "").trim();
  if (/^[0-9a-fA-F]{40}$/.test(s)) return s.toLowerCase();
  if (/^[A-Za-z2-7]{32}$/.test(s)) return base32ToHex(s);
  return null;
}

/**
 * What a person pastes, as one thing: a magnet link, a bare 40-hex or 32-base32 info hash, with the quotes, angle brackets and
 * stray whitespace a copy-paste brings. `fileIdx` comes from `so=` (a single number; a range or list keeps the first number).
 * @returns {{ok: true, infoHash: string, name: string, trackers: string[], peers: string[], fileIdx: number|null}
 *   | {ok: false, reason: "errEmpty"|"errNotMagnet"|"errBadHash"}}
 */
function parseMagnet(input) {
  let s = String(input == null ? "" : input).replace(/[\r\n\t]+/g, "").trim();
  s = s.replace(/^[<"'`\s]+|[>"'`\s]+$/g, "");
  if (!s) return { ok: false, reason: "errEmpty" };

  // A link that was pasted percent-encoded as a whole ("magnet%3A%3Fxt%3D…")
  if (/^magnet%3A/i.test(s)) s = safeDecode(s);

  const bare = normalizeHash(s);
  if (bare) return { ok: true, infoHash: bare, name: "", trackers: [], peers: [], fileIdx: null };

  if (!/^magnet:\?/i.test(s)) return { ok: false, reason: /^[0-9a-zA-Z]{32,40}$/.test(s) ? "errBadHash" : "errNotMagnet" };

  let infoHash = null;
  let name = "";
  let fileIdx = null;
  const trackers = [];
  const peers = [];
  let sawHash = false;
  for (const pair of s.slice(s.indexOf("?") + 1).split("&")) {
    if (!pair) continue;
    const eq = pair.indexOf("=");
    const key = (eq < 0 ? pair : pair.slice(0, eq)).toLowerCase();
    const val = eq < 0 ? "" : pair.slice(eq + 1);
    if (key === "xt") {
      const v = safeDecode(val);
      const m = /^urn:btih:(.+)$/i.exec(v);
      if (m) {
        sawHash = true;
        if (!infoHash) infoHash = normalizeHash(m[1]);
      }
    } else if (key === "dn") {
      if (!name) name = safeDecode(val).replace(/\s+/g, " ").trim().slice(0, MAX_NAME_CHARS);
    } else if (key === "tr") {
      const tr = safeDecode(val).trim();
      if (/^(udp|https?|wss?):\/\/[^\s]+$/i.test(tr) && !trackers.includes(tr) && trackers.length < MAX_TRACKERS) trackers.push(tr);
    } else if (key === "x.pe") {
      const pe = safeDecode(val).trim();
      if (/^[A-Za-z0-9.\-\[\]:]+:\d{1,5}$/.test(pe) && !peers.includes(pe) && peers.length < MAX_PEERS) peers.push(pe);
    } else if (key === "so") {
      const m = /^(\d+)/.exec(safeDecode(val).trim());
      if (m && fileIdx == null && Number(m[1]) <= MAX_FILE_INDEX) fileIdx = Number(m[1]);
    }
  }
  if (!infoHash) return { ok: false, reason: sawHash ? "errBadHash" : "errNotMagnet" };
  return { ok: true, infoHash, name, trackers, peers, fileIdx };
}

/** A clean magnet within the ref limit: the file index only when known, the trackers it came with (else the defaults), trimmed to fit. */
function buildMagnet(p, fileIdx) {
  const idx = fileIdx != null ? fileIdx : p.fileIdx;
  let m = "magnet:?xt=urn:btih:" + p.infoHash + (idx != null ? "&so=" + idx : "");
  if (p.name) m += "&dn=" + encodeURIComponent(p.name.slice(0, MAX_NAME_CHARS));
  const add = (param, list) => {
    for (const v of list) {
      const next = m + "&" + param + "=" + encodeURIComponent(v);
      if (next.length > MAX_MAGNET_CHARS) return;
      m = next;
    }
  };
  add("x.pe", p.peers);
  add("tr", p.trackers.length ? p.trackers : DEFAULT_TRACKERS);
  return m;
}

// ---- titles ----

const QUALITY_RE = /^(?:480p|576p|720p|1080p|1440p|2160p|4k|uhd|blu|bluray|bdrip|brrip|web|webdl|webrip|hdtv|hdrip|dvdrip|dvdscr|dvd|remux|hdr|hdr10|x264|x265|hevc|avc|xvid|10bit|proper|repack|extended|unrated|imax|multi|dual|latino|castellano|subs?)$/i;
const SEASON_RE = /^(?:S\d{1,2}(?:E\d{1,3})?|\d{1,2}x\d{2,3})$/i;
const YEAR_RE = /^(?:19[2-9]\d|20[0-4]\d)$/;

/** A release name as people read it: no extension, dots and underscores as spaces. */
function cleanName(name) {
  return String(name || "")
    .replace(/\.(mkv|mp4|avi|mov|m4v|ts|webm|wmv)$/i, "")
    .replace(/[._]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_NAME_CHARS);
}

/**
 * Title, year and kind out of a release name ("The.Matrix.1999.1080p.BluRay.x264-GRP", "Show.Name.S02E05.720p"): what a
 * poster lookup needs. The title ends at the first season marker or quality word; the year is the last one before that
 * ("Blade Runner 2049 2017" is the 2017 film). Anything with a season marker is a series, the rest a movie.
 * @returns {{title: string, year: number|null, kind: "movie"|"series"}|null}
 */
function guessTitle(name) {
  const tokens = cleanName(name).split(" ").filter(Boolean);
  const bare = (tok) => tok.replace(/^[(\[]+|[)\]]+$/g, "");
  let end = tokens.length;
  let kind = "movie";
  for (let i = 1; i < tokens.length; i++) {
    const tok = bare(tokens[i]);
    const next = bare(tokens[i + 1] || "");
    if (SEASON_RE.test(tok) || (/^(season|temporada)$/i.test(tok) && /^\d+$/.test(next))) {
      kind = "series";
      end = i;
      break;
    }
    if (QUALITY_RE.test(tok) || (/^h$/i.test(tok) && /^26[45]$/.test(next))) {
      end = i;
      break;
    }
  }
  let year = null;
  for (let i = end - 1; i >= 1; i--) {
    if (YEAR_RE.test(bare(tokens[i]))) {
      year = Number(bare(tokens[i]));
      end = i;
      break;
    }
  }
  const title = tokens.slice(0, end).join(" ").replace(/[\s(\[\-–]+$/g, "").trim();
  if (title.length < 2) return null;
  return { title: title.slice(0, 200), year: kind === "movie" ? year : null, kind };
}

// ---- the person's list ----

/**
 * Every entry of the `magnets` list that holds a usable magnet, once per magnet and file (the first wins), in the person's order.
 * `bad` lists the ones that do not parse (1-based position and why), for the settings status.
 */
function readEntries() {
  const raw = kino.config.get("magnets");
  const list = Array.isArray(raw) ? raw : [];
  const seen = new Set();
  const entries = [];
  const bad = [];
  list.forEach((e, i) => {
    const p = parseMagnet(e && e.magnet);
    if (!p.ok) {
      bad.push({ n: i + 1, reason: p.reason });
      return;
    }
    const file = fileNumber(e.file);
    if (file === "bad") {
      bad.push({ n: i + 1, reason: "errBadFile" });
      return;
    }
    const fileIdx = file != null ? file : p.fileIdx;
    const key = p.infoHash + ":" + (fileIdx == null ? "-" : fileIdx);
    if (seen.has(key)) return;
    seen.add(key);
    entries.push(entryOf(e, p, fileIdx));
  });
  return { entries, bad, total: list.length };
}

/** The optional "file number" field: null when blank, "bad" when it is not a whole number. */
function fileNumber(v) {
  const s = String(v == null ? "" : v).trim();
  if (!s) return null;
  if (!/^\d{1,4}$/.test(s)) return "bad";
  return Number(s);
}

function entryOf(e, p, fileIdx) {
  const given = String((e && e.title) || "").replace(/\s+/g, " ").trim().slice(0, MAX_NAME_CHARS);
  const shown = given || cleanName(p.name) || "Magnet " + p.infoHash.slice(0, 8);
  const row = String((e && e.row) || "").replace(/\s+/g, " ").trim().slice(0, MAX_ROW_NAME);
  return {
    key: p.infoHash + ":" + (fileIdx == null ? "-" : fileIdx),
    parsed: p,
    fileIdx,
    title: shown,
    row,
    guess: guessTitle(given || p.name),
  };
}

function itemOf(entry, extra) {
  const x = extra || {};
  return {
    id: "mg" + entry.parsed.infoHash + (entry.fileIdx == null ? "" : "-" + entry.fileIdx),
    ref: "m:" + buildMagnet(entry.parsed, entry.fileIdx),
    title: entry.title,
    kind: "movie",
    ...(x.year || entry.guess?.year ? { year: String(x.year || entry.guess.year) } : {}),
    ...(x.poster ? { poster: x.poster } : {}),
    ...(x.backdrop ? { backdrop: x.backdrop } : {}),
    ...(x.overview ? { overview: x.overview } : {}),
    ...(x.rating ? { rating: x.rating } : {}),
  };
}

// ---- posters (best effort) ----

const isHttpUrl = (u) => typeof u === "string" && /^https?:\/\//i.test(u);

function posterKey(entry) {
  return "poster:" + entry.key;
}

function readCache(entry) {
  try {
    const v = kino.storage.get(posterKey(entry));
    if (!v) return undefined;
    if (v === "-") return null;
    return JSON.parse(v);
  } catch (_) {
    return undefined;
  }
}

async function lookup(entry) {
  const g = entry.guess;
  if (!g) return null;
  const q = { type: g.kind, title: g.title, ...(g.year ? { year: g.year } : {}) };
  const m = await kino.meta(q);
  if (!m || !isHttpUrl(m.poster)) {
    kino.storage.set(posterKey(entry), "-", { ttlMs: NO_POSTER_TTL_MS });
    return null;
  }
  const found = {
    poster: m.poster,
    ...(isHttpUrl(m.backdrop) ? { backdrop: m.backdrop } : {}),
    ...(m.overview ? { overview: String(m.overview).slice(0, 1000) } : {}),
    ...(m.year ? { year: m.year } : {}),
  };
  kino.storage.set(posterKey(entry), JSON.stringify(found), { ttlMs: POSTER_TTL_MS });
  return found;
}

/** The art of every entry that can have some: from the cache, and from Kino for a few that are not cached yet. */
async function artFor(entries) {
  const art = new Map();
  if (kino.config.get("posters") === false) return art;
  if (typeof kino.meta !== "function" || kino.meta.byTitle !== true) return art;
  const todo = [];
  for (const e of entries) {
    const hit = readCache(e);
    if (hit) art.set(e.key, hit);
    else if (hit === undefined && e.guess) todo.push(e);
  }
  let spent = 0;
  for (let i = 0; i < todo.length && spent < MAX_LOOKUPS_PER_CALL; i += LOOKUP_BATCH) {
    const batch = todo.slice(i, i + Math.min(LOOKUP_BATCH, MAX_LOOKUPS_PER_CALL - spent));
    spent += batch.length;
    const res = await Promise.allSettled(batch.map(lookup));
    let limited = false;
    res.forEach((r, j) => {
      if (r.status === "fulfilled" && r.value) art.set(batch[j].key, r.value);
      else if (r.status === "rejected") {
        kino.log("poster lookup failed", r.reason && r.reason.code ? r.reason.code : "error");
        if (r.reason && r.reason.code === "rate_limited") limited = true;
      }
    });
    if (limited) break;
  }
  return art;
}

// ---- home ----

/** What a person calls a Kino genre, by the genre's id. Compared without accents or case. */
const GENRE_NAMES = {
  peliculas: ["peliculas", "pelicula", "cine", "movies", "movie", "films", "film"],
  series: ["series", "serie", "tv", "shows", "show", "television"],
  anime: ["anime"],
  infantil: ["infantil", "ninos", "kids", "children", "familia", "family"],
  documentales: ["documentales", "documental", "documentary", "documentaries", "docs"],
  deportes: ["deportes", "deporte", "sports", "sport"],
  noticias: ["noticias", "news"],
  musica: ["musica", "music", "conciertos", "concerts"],
  entretenimiento: ["entretenimiento", "entertainment"],
  otros: ["otros", "other", "others"],
};

/** The genre of a row: the one its name spells; else series or películas when most of its titles look like that; else otros. */
function genreOf(name, kinds) {
  const n = norm(name);
  for (const id of Object.keys(GENRE_NAMES)) if (GENRE_NAMES[id].includes(n)) return id;
  const known = kinds.filter(Boolean);
  if (!known.length) return "otros";
  const series = known.filter((k) => k === "series").length;
  return series * 2 > known.length ? "series" : "peliculas";
}

export async function home() {
  const { entries } = readEntries();
  if (!entries.length) throw kino.error("auth_required", "no magnets in the list", { userMessage: t("empty") });

  const art = await artFor(entries);
  const rows = [];
  const byName = new Map();
  for (const e of entries) {
    const name = e.row || t("myMagnets");
    let row = byName.get(name);
    if (!row) {
      if (rows.length >= MAX_HOME_ROWS) continue;
      row = { id: "row" + rows.length, title: name, genre: "otros", items: [], kinds: [] };
      byName.set(name, row);
      rows.push(row);
    }
    if (row.items.length < MAX_ROW_ITEMS) {
      row.items.push(itemOf(e, art.get(e.key)));
      row.kinds.push(e.guess ? e.guess.kind : null);
    }
  }
  // Kino's Home lines every plugin's rows up by genre (the row's title only shows on the plugin's own page), so each row
  // says where it belongs: the genre its name spells, else what its titles look like, else "otros".
  return rows.map(({ kinds, ...row }) => ({ ...row, genre: genreOf(row.title, kinds) }));
}

// ---- search ----

function norm(s) {
  return String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
}

/** A magnet pasted into the search box plays as it is, saved or not; any other text filters the saved list by title. */
export async function search(query) {
  const q = String(query.q || "").trim();
  if (!q) return [];
  if (query.type === "music" || query.type === "podcast") return [];

  const pasted = parseMagnet(q);
  if (pasted.ok && (/^magnet:/i.test(q) || /^[0-9a-zA-Z]{32,40}$/.test(q))) {
    const entry = entryOf({}, pasted, pasted.fileIdx);
    return [itemOf(entry, (await artFor([entry])).get(entry.key))];
  }

  const words = norm(q).split(" ").filter(Boolean);
  if (!words.length) return [];
  const { entries } = readEntries();
  const hits = entries.filter((e) => {
    const hay = norm(e.title + " " + e.row);
    return words.every((w) => hay.includes(w));
  });
  const art = await artFor(hits);
  return hits.slice(0, MAX_ROW_ITEMS).map((e) => itemOf(e, art.get(e.key)));
}

// ---- resolve ----

/** Hands the magnet to the Torcino app. The ref carries the whole clean magnet, so nothing is looked up again. */
export async function resolve(ref) {
  const raw = String(ref || "");
  const p = raw.startsWith("m:") ? parseMagnet(raw.slice(2)) : { ok: false };
  if (!p.ok) throw kino.error("not_found", "invalid magnet ref", { userMessage: t("notFound") });
  return {
    external: { protocol: "magnet", ref: buildMagnet(p, p.fileIdx), resolver: RESOLVER },
    label: t("torcino"),
  };
}

// ---- settings ----

export async function validateSettings(values) {
  const list = Array.isArray(values.magnets) ? values.magnets : [];
  for (let i = 0; i < list.length; i++) {
    const e = list[i] || {};
    const where = t("entry") + " " + (i + 1);
    const p = parseMagnet(e.magnet);
    if (!p.ok) return { magnets: where + ": " + t(p.reason) };
    if (fileNumber(e.file) === "bad") return { magnets: where + ": " + t("errBadFile") };
    if (String(e.row || "").trim().length > MAX_ROW_NAME) return { magnets: where + ": " + t("errRowLong") };
  }
  return null;
}

export async function settingsStatus() {
  const { entries, bad, total } = readEntries();
  if (!total) return { summary: t("summaryNone") };
  const es = !String(kino.lang || "es").startsWith("en");
  const ok = entries.length;
  const parts = [es ? ok + (ok === 1 ? " magnet listo" : " magnets listos") : ok + (ok === 1 ? " magnet ready" : " magnets ready")];
  const dup = total - ok - bad.length;
  if (dup > 0) parts.push(es ? dup + " repetido" + (dup === 1 ? "" : "s") : dup + " duplicate" + (dup === 1 ? "" : "s"));
  if (bad.length) parts.push((es ? "con error: " : "with errors: ") + bad.map((b) => "#" + b.n).join(", "));
  return { summary: parts.join(" · ").slice(0, 200) };
}

export async function action(key) {
  if (key === "clearPosters") {
    for (const k of kino.storage.keys()) {
      if (k.startsWith("poster:")) kino.storage.remove(k);
    }
    return { message: t("cacheCleared") };
  }
}
