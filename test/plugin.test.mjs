// node --test test/plugin.test.mjs
// Offline: a stub of the `kino` object. Checks how magnets are parsed and tidied, what the Home shows, and what is handed to Torcino.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { validateManifest } from "../sdk/contract.mjs";

let config = {};
let lang = "es";
let store = new Map();
const metaCalls = [];
let metaImpl = async () => null;
const meta = async (q) => { metaCalls.push(q); return metaImpl(q); };
meta.byTitle = true;
globalThis.kino = {
  get lang() { return lang; },
  config: { get: (k) => config[k] },
  storage: {
    get: (k) => (store.has(k) ? store.get(k) : null),
    set: (k, v) => { store.set(k, String(v)); },
    keys: () => [...store.keys()],
    remove: (k) => { store.delete(k); },
  },
  meta,
  log() {},
  error: (code, message, opts = {}) => Object.assign(new Error(message), { code, ...opts }),
};
const plugin = await import("../plugin.js");

beforeEach(() => { config = {}; lang = "es"; store = new Map(); metaCalls.length = 0; metaImpl = async () => null; });

const hash = (n) => String(n).padStart(40, "a");
const mg = (n, extra = "") => `magnet:?xt=urn:btih:${hash(n)}${extra}`;
const entry = (n, o = {}) => ({ magnet: mg(n, o.extra || ""), title: o.title || "", row: o.row || "", file: o.file || "" });
const external = (answer) => answer.external;
const parts = (magnet) => new Map(magnet.slice(magnet.indexOf("?") + 1).split("&").map((p) => [p.split("=")[0], p.split("=").slice(1).join("=")]));

test("the manifest is valid for Kino, names Torcino and its release APK, and holds the magnet list", () => {
  const raw = readFileSync(new URL("../kino-plugin.json", import.meta.url), "utf8");
  const out = validateManifest(raw);
  assert.ok(!out.errors?.length, JSON.stringify(out.errors));
  const m = JSON.parse(raw);
  assert.equal(m.externalResolver.package, "com.kino.torcino");
  assert.match(m.externalResolver.apk.url, /^https:\/\/github\.com\/torcino\/torcino\/releases\/download\/v[\d.]+\/torcino-[\d.]+-universal\.apk$/);
  assert.match(m.externalResolver.apk.sha256, /^[0-9a-f]{64}$/);
  assert.ok(m.capabilities.includes("externalResolve") && m.capabilities.includes("home") && m.capabilities.includes("resolve"));
  const list = m.settings.find((s) => s.key === "magnets");
  assert.equal(list.type, "list");
  assert.ok(list.max >= 50);
});

// ---- parsing ----

test("a plain magnet gives its hash in lowercase, its name, trackers, peers and file number", () => {
  const upper = hash(7).toUpperCase().replace(/A/g, "B");
  config = { magnets: [{ magnet: `magnet:?xt=urn:btih:${upper}&dn=Big+Buck+Bunny%20%281080p%29&tr=udp%3A%2F%2Ftracker.example.org%3A1337&x.pe=192.168.1.5:6881&so=3` }] };
  return plugin.home().then((rows) => {
    const ref = rows[0].items[0].ref;
    assert.ok(ref.startsWith("m:magnet:?xt=urn:btih:" + upper.toLowerCase()));
    const p = parts(ref.slice(2));
    assert.equal(p.get("so"), "3");
    assert.equal(decodeURIComponent(p.get("dn")), "Big Buck Bunny (1080p)");
    assert.equal(decodeURIComponent(p.get("tr")), "udp://tracker.example.org:1337");
    assert.equal(decodeURIComponent(p.get("x.pe")), "192.168.1.5:6881");
    assert.equal(rows[0].items[0].title, "Big Buck Bunny (1080p)");
  });
});

test("a bare 40-hex hash, a bare base32 hash and a hash with quotes or brackets are all accepted", async () => {
  const hex = "0123456789abcdef0123456789abcdef01234567";
  // 20 bytes of 0x00..0x13 in base32
  const bytes = Uint8Array.from({ length: 20 }, (_, i) => i);
  let bits = ""; for (const b of bytes) bits += b.toString(2).padStart(8, "0");
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let b32 = ""; for (let i = 0; i < bits.length; i += 5) b32 += A[parseInt(bits.slice(i, i + 5), 2)];
  const b32hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  assert.equal(b32.length, 32);
  config = { magnets: [{ magnet: hex }, { magnet: b32 }, { magnet: `  "<${hex.replace("0", "1")}>"\n` }, { magnet: `magnet:?xt=urn:btih:${b32}` }] };
  const items = (await plugin.home())[0].items;
  const hashes = items.map((i) => /btih:([0-9a-f]{40})/.exec(i.ref)[1]);
  assert.deepEqual(hashes, [hex, b32hex, hex.replace("0", "1")]); // the 4th is the same torrent as the 2nd
});

test("a magnet pasted percent-encoded as a whole is understood", async () => {
  config = { magnets: [{ magnet: encodeURIComponent(mg(1, "&dn=Pelicula")) }] };
  const item = (await plugin.home())[0].items[0];
  assert.match(item.ref, new RegExp("btih:" + hash(1)));
  assert.equal(item.title, "Pelicula");
});

test("a magnet with several xt keeps the btih one; a v2-only (btmh) magnet is refused", async () => {
  const two = `magnet:?xt=urn:btmh:1220${"b".repeat(64)}&xt=urn:btih:${hash(2)}`;
  config = { magnets: [{ magnet: two }] };
  assert.match((await plugin.home())[0].items[0].ref, new RegExp("btih:" + hash(2)));
  const out = await plugin.validateSettings({ magnets: [{ magnet: `magnet:?xt=urn:btmh:1220${"b".repeat(64)}` }] });
  assert.match(out.magnets, /^Revisa la entrada 1: /);
});

test("trackers are deduplicated, only udp/http(s)/ws are kept, at most 8; peers at most 3", async () => {
  const trs = Array.from({ length: 12 }, (_, i) => `&tr=${encodeURIComponent("udp://t" + i + ".example.org:80")}`).join("");
  const bad = "&tr=" + encodeURIComponent("javascript:alert(1)") + "&tr=" + encodeURIComponent("file:///etc/passwd");
  const dup = `&tr=${encodeURIComponent("udp://t0.example.org:80")}`;
  const peers = ["1.1.1.1:1", "2.2.2.2:2", "3.3.3.3:3", "4.4.4.4:4"].map((p) => "&x.pe=" + p).join("");
  config = { magnets: [{ magnet: mg(3, bad + dup + trs + peers) }] };
  const ref = (await plugin.home())[0].items[0].ref.slice(2);
  const list = ref.split("&").filter((p) => p.startsWith("tr=")).map((p) => decodeURIComponent(p.slice(3)));
  assert.equal(list.length, 8);
  assert.equal(new Set(list).size, 8);
  assert.ok(list.every((u) => /^udp:\/\//.test(u)));
  assert.equal(ref.split("&").filter((p) => p.startsWith("x.pe=")).length, 3);
});

test("a magnet without trackers gets the defaults, and the clean magnet always fits Kino's 2048-character ref", async () => {
  config = { magnets: [{ magnet: mg(4) }, { magnet: mg(5, "&dn=" + "x".repeat(400) + Array.from({ length: 30 }, (_, i) => "&tr=" + encodeURIComponent("udp://tracker-with-a-long-name-" + i + ".example.org:6969/announce")).join("")) }] };
  const items = (await plugin.home())[0].items;
  assert.ok(items[0].ref.includes("tracker.opentrackr.org"));
  for (const it of items) assert.ok(it.ref.length <= 2048, it.ref.length);
  assert.ok(items[1].title.length <= 120);
});

test("so= with a range keeps the first number; the file-number field wins over so=", async () => {
  config = { magnets: [{ magnet: mg(6, "&so=2-5") }, { magnet: mg(7, "&so=1"), file: "4" }] };
  const items = (await plugin.home())[0].items;
  assert.equal(parts(items[0].ref.slice(2)).get("so"), "2");
  assert.equal(parts(items[1].ref.slice(2)).get("so"), "4");
});

// ---- the Home ----

test("an empty list asks the person to add a magnet: the settings button, in their language", async () => {
  await assert.rejects(plugin.home(), (e) => e.code === "auth_required" && /primer magnet/.test(e.userMessage));
  lang = "en";
  await assert.rejects(plugin.home(), (e) => e.code === "auth_required" && /first magnet/.test(e.userMessage));
  config = { magnets: [{ magnet: "not a magnet" }] };
  await assert.rejects(plugin.home(), (e) => e.code === "auth_required");
});

test("magnets are grouped in rows by name, in the order the person added them, with the default row for the rest", async () => {
  config = { magnets: [entry(1, { row: "Series" }), entry(2), entry(3, { row: "Series" }), entry(4, { row: "Cine" }), entry(5)] };
  const rows = await plugin.home();
  assert.deepEqual(rows.map((r) => r.title), ["Series", "Mis magnets", "Cine"]);
  assert.deepEqual(rows.map((r) => r.items.length), [2, 2, 1]);
  assert.equal(new Set(rows.map((r) => r.id)).size, 3);
  assert.ok(rows.every((r) => typeof r.genre === "string"));
  lang = "en";
  assert.equal((await plugin.home())[1].title, "My magnets");
});

test("every item is a playable movie with a stable unique id; the same magnet twice shows once; the same torrent with another file shows twice", async () => {
  config = { magnets: [entry(1), entry(1), entry(1, { file: "0" }), entry(1, { file: "1" }), entry(2)] };
  const items = (await plugin.home())[0].items;
  assert.equal(items.length, 4);
  assert.equal(new Set(items.map((i) => i.id)).size, 4);
  for (const it of items) { assert.equal(it.kind, "movie"); assert.ok(it.ref.startsWith("m:magnet:?xt=urn:btih:")); }
});

test("an entry that does not parse is skipped, the rest still shows", async () => {
  config = { magnets: [entry(1), { magnet: "https://example.org/x" }, { magnet: "" }, { magnet: hash(2), file: "x" }, entry(3)] };
  const items = (await plugin.home())[0].items;
  assert.equal(items.length, 2);
});

test("a row holds at most 60 items and the Home at most 20 rows", async () => {
  config = { magnets: Array.from({ length: 70 }, (_, i) => entry(i + 1)) };
  assert.equal((await plugin.home())[0].items.length, 60);
  config = { magnets: Array.from({ length: 30 }, (_, i) => entry(i + 1, { row: "Fila " + i })) };
  assert.equal((await plugin.home()).length, 20);
});

test("the title is the person's, else the magnet's name tidied, else the start of the hash", async () => {
  config = { magnets: [entry(1, { title: "  Mi   película " }), { magnet: mg(2, "&dn=The.Movie.2020.1080p.mkv") }, entry(3)] };
  const items = (await plugin.home())[0].items;
  assert.equal(items[0].title, "Mi película");
  assert.equal(items[1].title, "The Movie 2020 1080p");
  assert.equal(items[2].title, "Magnet " + hash(3).slice(0, 8));
});

test("each row says which Kino genre it belongs to: the one its name spells, else what its titles look like, else otros", async () => {
  const named = (name, ...n) => n.map((i) => ({ ...entry(i, { row: name }) }));
  const dn = (n, dnName) => ({ magnet: mg(n, "&dn=" + encodeURIComponent(dnName)) , row: "Mi fila" });
  config = { magnets: [...named("Películas", 1), ...named("ANIME", 2), ...named("Niños", 3), ...named("Documentales", 4), ...named("Deportes", 5), ...named("Música", 6), ...named("Otros", 7)] };
  assert.deepEqual((await plugin.home()).map((r) => r.genre), ["peliculas", "anime", "infantil", "documentales", "deportes", "musica", "otros"]);
  // a name that is not a genre: by what the titles look like
  config = { magnets: [dn(1, "The.Matrix.1999.1080p"), dn(2, "Sintel.2010")] };
  assert.equal((await plugin.home())[0].genre, "peliculas");
  config = { magnets: [dn(1, "Show.Name.S01E01.720p"), dn(2, "Show.Name.S01E02.720p"), dn(3, "Some.Movie.2020")] };
  assert.equal((await plugin.home())[0].genre, "series");
  // nothing to go on
  config = { magnets: [{ magnet: hash(1), row: "Mi fila" }] };
  assert.equal((await plugin.home())[0].genre, "otros");
  // the helper field `kinds` never leaks into what Kino reads
  assert.deepEqual(Object.keys((await plugin.home())[0]).sort(), ["genre", "id", "items", "title"]);
});

// ---- titles ----

test("a release name gives its title, year and kind (seen through the poster lookup it feeds)", () => {
  const cases = [
    ["The.Matrix.1999.1080p.BluRay.x264-GRP", "The Matrix", 1999, "movie"],
    ["Blade.Runner.2049.2017.2160p.WEB-DL.H.265", "Blade Runner 2049", 2017, "movie"],
    ["Show.Name.S02E05.720p.HDTV.x264", "Show Name", null, "series"],
    ["Another Show S01 Complete 1080p", "Another Show", null, "series"],
    ["Una Serie Temporada 2 Latino", "Una Serie", null, "series"],
    ["Sintel (2010)", "Sintel", 2010, "movie"],
    ["Big_Buck_Bunny_1080p.mp4", "Big Buck Bunny", null, "movie"],
  ];
  return (async () => {
    for (const [name, title, year, kind] of cases) {
      metaCalls.length = 0; store = new Map();
      config = { magnets: [{ magnet: mg(1, "&dn=" + encodeURIComponent(name)) }] };
      await plugin.home();
      assert.deepEqual(metaCalls[0], { type: kind, title, ...(year ? { year } : {}) }, name);
    }
  })();
});

// ---- posters ----

test("a poster comes from kino.meta by title and year, is cached, and is not asked for again", async () => {
  metaImpl = async () => ({ poster: "https://image.tmdb.org/t/p/w500/a.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/b.jpg", overview: "Sinopsis", year: "1999" });
  config = { magnets: [{ magnet: mg(1, "&dn=The.Matrix.1999.1080p") }] };
  let item = (await plugin.home())[0].items[0];
  assert.equal(item.poster, "https://image.tmdb.org/t/p/w500/a.jpg");
  assert.equal(item.overview, "Sinopsis");
  assert.equal(item.title, "The Matrix 1999 1080p");
  assert.equal(metaCalls.length, 1);
  item = (await plugin.home())[0].items[0];
  assert.equal(item.poster, "https://image.tmdb.org/t/p/w500/a.jpg");
  assert.equal(metaCalls.length, 1);
});

test("a title nobody knows is remembered for a while and shown without a poster", async () => {
  config = { magnets: [{ magnet: mg(1, "&dn=Some.Home.Video") }] };
  const item = (await plugin.home())[0].items[0];
  assert.equal(item.poster, undefined);
  await plugin.home();
  assert.equal(metaCalls.length, 1);
});

test("a failing lookup never breaks the Home; a rate limit stops the lookups", async () => {
  metaImpl = async () => { throw kino.error("rate_limited", "slow down"); };
  config = { magnets: Array.from({ length: 9 }, (_, i) => ({ magnet: mg(i + 1, "&dn=Movie.Number." + i) })) };
  const items = (await plugin.home())[0].items;
  assert.equal(items.length, 9);
  assert.equal(metaCalls.length, 3); // the first batch only
});

test("at most 12 lookups per call; the next call goes on with the rest", async () => {
  config = { magnets: Array.from({ length: 30 }, (_, i) => ({ magnet: mg(i + 1, "&dn=Movie.Number." + i) })) };
  await plugin.home();
  assert.equal(metaCalls.length, 12);
  await plugin.home();
  assert.equal(metaCalls.length, 24);
});

test("with the poster switch off, or on a Kino without kino.meta by title, nothing is looked up", async () => {
  config = { posters: false, magnets: [{ magnet: mg(1, "&dn=The.Matrix.1999") }] };
  await plugin.home();
  assert.equal(metaCalls.length, 0);
  config = { magnets: [{ magnet: mg(1, "&dn=The.Matrix.1999") }] };
  meta.byTitle = false;
  try { await plugin.home(); } finally { meta.byTitle = true; }
  assert.equal(metaCalls.length, 0);
});

test("only an http(s) poster is used", async () => {
  metaImpl = async () => ({ poster: "file:///etc/passwd" });
  config = { magnets: [{ magnet: mg(1, "&dn=The.Matrix.1999") }] };
  assert.equal((await plugin.home())[0].items[0].poster, undefined);
});

// ---- search ----

test("a magnet pasted in the search box plays as it is, saved or not", async () => {
  const out = await plugin.search({ q: mg(9, "&dn=Pasted+Movie"), type: "any" });
  assert.equal(out.length, 1);
  assert.equal(out[0].title, "Pasted Movie");
  assert.match(out[0].ref, new RegExp("btih:" + hash(9)));
  assert.equal((await plugin.search({ q: hash(9), type: "movie" })).length, 1);
});

test("other text filters the saved list by every word, without accents or case", async () => {
  config = { magnets: [entry(1, { title: "Pelicula de Acción", row: "Cine" }), entry(2, { title: "Otra cosa" }), entry(3, { title: "Acción 2", row: "Cine" })] };
  assert.deepEqual((await plugin.search({ q: "accion", type: "any" })).map((i) => i.title), ["Pelicula de Acción", "Acción 2"]);
  assert.deepEqual((await plugin.search({ q: "ACCIÓN 2", type: "any" })).map((i) => i.title), ["Acción 2"]);
  assert.deepEqual(await plugin.search({ q: "nada", type: "any" }), []);
  assert.deepEqual(await plugin.search({ q: "   ", type: "any" }), []);
  assert.deepEqual(await plugin.search({ q: "accion", type: "music" }), []);
});

// ---- resolve ----

test("resolve hands a clean magnet to Torcino and names the app", async () => {
  config = { magnets: [entry(1, { extra: "&dn=Peli&tr=" + encodeURIComponent("udp://t.example.org:1") })] };
  const ref = (await plugin.home())[0].items[0].ref;
  const ans = await plugin.resolve(ref);
  assert.equal(external(ans).protocol, "magnet");
  assert.equal(external(ans).resolver, "com.kino.torcino");
  assert.match(external(ans).ref, new RegExp("^magnet:\\?xt=urn:btih:" + hash(1)));
  assert.ok(external(ans).ref.length <= 2048);
  assert.equal(ans.url, undefined);
});

test("resolve refuses a ref that is not one of ours, with a sentence the person can read", async () => {
  for (const bad of ["", "m:", "m:nonsense", "x:" + mg(1), undefined, "m:magnet:?xt=urn:btih:zzzz"]) {
    await assert.rejects(plugin.resolve(bad), (e) => e.code === "not_found" && /ya no es válido/.test(e.userMessage), String(bad));
  }
  lang = "en";
  await assert.rejects(plugin.resolve("m:"), (e) => /no longer valid/.test(e.userMessage));
});

// ---- settings ----

test("saving a list with a wrong entry says which one and why; a good list is accepted", async () => {
  assert.equal(await plugin.validateSettings({ magnets: [entry(1), entry(2)] }), null);
  assert.equal(await plugin.validateSettings({}), null);
  assert.deepEqual(await plugin.validateSettings({ magnets: [entry(1), { magnet: "hola" }] }), { magnets: "Revisa la entrada 2: no es un magnet ni un hash" });
  assert.deepEqual(await plugin.validateSettings({ magnets: [{ magnet: "a".repeat(40).replace(/a/g, "g") }] }), { magnets: "Revisa la entrada 1: no es un magnet ni un hash".replace("no es un magnet ni un hash", "su hash no es válido") });
  assert.deepEqual(await plugin.validateSettings({ magnets: [{ magnet: mg(1), file: "uno" }] }), { magnets: "Revisa la entrada 1: el número de archivo debe ser un número entero" });
  assert.match((await plugin.validateSettings({ magnets: [{ magnet: mg(1), row: "x".repeat(41) }] })).magnets, /demasiado largo/);
  lang = "en";
  assert.deepEqual(await plugin.validateSettings({ magnets: [{ magnet: "" }] }), { magnets: "Check entry 1: is empty" });
});

test("the status line counts what is ready, repeated and wrong, in the person's language", async () => {
  assert.deepEqual(await plugin.settingsStatus(), { summary: "Todavía no hay magnets en la lista." });
  config = { magnets: [entry(1)] };
  assert.deepEqual(await plugin.settingsStatus(), { summary: "1 magnet listo" });
  config = { magnets: [entry(1), entry(1), entry(2), { magnet: "nope" }, entry(3)] };
  assert.deepEqual(await plugin.settingsStatus(), { summary: "3 magnets listos · 1 repetido · con error: #4" });
  lang = "en";
  assert.deepEqual(await plugin.settingsStatus(), { summary: "3 magnets ready · 1 duplicate · with errors: #4" });
});

test("clearing the posters removes only the poster cache", async () => {
  store = new Map([["poster:x", "-"], ["poster:y", "{}"], ["other", "1"]]);
  const out = await plugin.action("clearPosters");
  assert.match(out.message, /borradas/);
  assert.deepEqual([...store.keys()], ["other"]);
});
