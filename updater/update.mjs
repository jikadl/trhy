// Stažení a aktualizace dat podle instruments.json.
//
//   node scripts/update.mjs                 běžná aktualizace (u nových titulů celá historie)
//   node scripts/update.mjs --plna          znovu stáhnout celou historii všech titulů
//   node scripts/update.mjs --jen a,b       jen vybrané tituly (odvozené se přepočítají vždy)
//
// Data:    data/<id>/<rok>.csv   (datum,hodnota)
// Přehled: summary.json          (poslední hodnoty, změny, ATH, stav stahování)

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const ROOT = process.env.TRHY_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA = path.join(ROOT, "data");
const ARCHIV = path.join(ROOT, "archiv");
const INSTRUMENTS = path.join(ROOT, "instruments.json");
const SUMMARY = path.join(ROOT, "summary.json");

const START = "2000-01-01";      // nejstarší ukládaná data
const PREKRYV_DNU = 14;          // kolik dní zpět se při běžné aktualizaci přepisuje
const UA = "Mozilla/5.0 (compatible; trhy-data/1.0)";

const args = process.argv.slice(2);
const PLNA = args.includes("--plna");
const JEN = (() => {
  const i = args.indexOf("--jen");
  return i >= 0 && args[i + 1] ? new Set(args[i + 1].split(",").map(s => s.trim()).filter(Boolean)) : null;
})();

// ---------------------------------------------------------------- pomocné

const sleep = ms => new Promise(r => setTimeout(r, ms));
const dnesPraha = () => new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Prague" }).format(new Date());
const posunDen = (iso, dny) => new Date(Date.parse(iso + "T00:00:00Z") + dny * 864e5).toISOString().slice(0, 10);
const posunMesic = (iso, mesice) => {
  const d = new Date(iso + "T00:00:00Z");
  const den = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + mesice);
  const posledni = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(den, posledni));
  return d.toISOString().slice(0, 10);
};
const zaokrouhli = v => Math.round(v * 1e6) / 1e6;
const cislo = s => {
  if (s == null) return NaN;
  const t = String(s).replace(/\s| /g, "").replace(",", ".");
  return t === "" ? NaN : Number(t);
};

async function stahni(url, { pokusu = 3, typ = "text", headers = {} } = {}) {
  let posledni;
  for (let i = 0; i < pokusu; i++) {
    try {
      const r = await fetch(url, { headers: { "User-Agent": UA, ...headers } });
      if (r.status === 429 || r.status >= 500) throw new Error(`HTTP ${r.status}`);
      if (!r.ok) {
        const e = new Error(`HTTP ${r.status}`);
        e.trvala = true;
        throw e;
      }
      return typ === "json" ? await r.json() : await r.text();
    } catch (e) {
      posledni = e;
      if (e.trvala) break;
      await sleep(3000 * (i + 1) ** 2);
    }
  }
  throw new Error(`${url.split("?")[0]}: ${posledni?.message || posledni}`);
}

// ---------------------------------------------------------------- úložiště

async function nactiRadu(id) {
  const mapa = new Map();
  let soubory = [];
  try { soubory = await fs.readdir(path.join(DATA, id)); } catch { return mapa; }
  for (const f of soubory.filter(f => /^\d{4}\.csv$/.test(f)).sort()) {
    const txt = await fs.readFile(path.join(DATA, id, f), "utf8");
    for (const radek of txt.split("\n").slice(1)) {
      const [d, v] = radek.split(",");
      if (d && v !== undefined && v !== "") mapa.set(d, Number(v));
    }
  }
  return mapa;
}

async function ulozRadu(id, mapa) {
  const dir = path.join(DATA, id);
  await fs.mkdir(dir, { recursive: true });
  const roky = new Map();
  for (const d of [...mapa.keys()].sort()) {
    const r = d.slice(0, 4);
    if (!roky.has(r)) roky.set(r, ["datum,hodnota"]);
    roky.get(r).push(`${d},${zaokrouhli(mapa.get(d))}`);
  }
  const existujici = new Set((await fs.readdir(dir)).filter(f => /^\d{4}\.csv$/.test(f)));
  for (const [r, radky] of roky) {
    const soubor = path.join(dir, `${r}.csv`);
    const obsah = radky.join("\n") + "\n";
    let stary = null;
    try { stary = await fs.readFile(soubor, "utf8"); } catch {}
    if (stary !== obsah) await fs.writeFile(soubor, obsah);
    existujici.delete(`${r}.csv`);
  }
  for (const f of existujici) await fs.unlink(path.join(dir, f));
}

// ---------------------------------------------------------------- zdroje

// ČNB – denní kurzy, soubor za celý rok; hlavička se může v průběhu roku změnit.
const cnbRoky = new Map();
async function cnb(zdroj, od) {
  const out = [];
  const rokDo = Number(dnesPraha().slice(0, 4));
  for (let rok = Number(od.slice(0, 4)); rok <= rokDo; rok++) {
    if (!cnbRoky.has(rok)) {
      const url = `https://www.cnb.cz/cs/financni-trhy/devizovy-trh/kurzy-devizoveho-trhu/kurzy-devizoveho-trhu/rok.txt?rok=${rok}`;
      cnbRoky.set(rok, stahni(url));
    }
    const txt = await cnbRoky.get(rok);
    let sloupce = null;
    for (const radek of txt.split(/\r?\n/)) {
      if (!radek.trim()) continue;
      if (radek.startsWith("Datum")) { sloupce = radek.split("|"); continue; }
      if (!sloupce) continue;
      const i = sloupce.findIndex(s => s.trim().split(" ")[1] === zdroj.mena);
      if (i < 0) continue;
      const mnozstvi = Number(sloupce[i].trim().split(" ")[0]) || 1;
      const casti = radek.split("|");
      const [dd, mm, yyyy] = casti[0].split(".");
      const v = cislo(casti[i]) / mnozstvi;
      const d = `${yyyy}-${mm}-${dd}`;
      if (Number.isFinite(v) && d >= od) out.push([d, v]);
    }
  }
  if (!out.length) throw new Error(`ČNB: kurz ${zdroj.mena} nenalezen`);
  return { body: out };
}

// Yahoo Finance – denní závěrečné ceny (chart API).
async function yahooGraf(ticker, od) {
  const p1 = Math.floor(Date.parse(od + "T00:00:00Z") / 1000);
  const p2 = Math.floor(Date.now() / 1000) + 86400;
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?period1=${p1}&period2=${p2}&interval=1d&events=split`;
  const j = await stahni(url, { typ: "json" });
  const res = j?.chart?.result?.[0];
  if (!res) throw new Error(`Yahoo ${ticker}: ${j?.chart?.error?.description || "žádná data"}`);
  const ts = res.timestamp || [];
  const close = res.indicators?.quote?.[0]?.close || [];
  const off = res.meta?.gmtoffset || 0;
  const body = [];
  for (let i = 0; i < ts.length; i++) {
    if (close[i] == null || !Number.isFinite(close[i])) continue;
    body.push([new Date((ts[i] + off) * 1000).toISOString().slice(0, 10), close[i]]);
  }
  return { body, meta: { ticker, mena: res.meta?.currency, burza: res.meta?.exchangeName } };
}

// Najde ticker podle ISIN: kandidáti z vyhledávání, ověří se burza a měna.
async function yahooNajdi(isin, zdroj) {
  const url = `https://query2.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(isin)}&quotesCount=15&newsCount=0`;
  const j = await stahni(url, { typ: "json" });
  const burzy = zdroj.burzy || [];
  // ověřit kandidáty (měna, existence dat) a seřadit: preferovaná burza + měna,
  // jiná burza + měna, preferovaná burza jiná měna, ostatní
  const kandidati = [];
  for (const q of (j?.quotes || []).filter(q => q.symbol).slice(0, 10)) {
    try {
      const { body, meta } = await yahooGraf(q.symbol, posunDen(dnesPraha(), -10));
      if (body.length) kandidati.push({ symbol: q.symbol, burza: q.exchange, mena: meta.mena });
    } catch {}
  }
  const skore = k => (burzy.length && !burzy.includes(k.burza) ? 1 : 0) + (zdroj.mena && k.mena !== zdroj.mena ? 2 : 0);
  kandidati.sort((a, b) => skore(a) - skore(b) || (burzy.indexOf(a.burza) + 99) % 99 - (burzy.indexOf(b.burza) + 99) % 99);
  console.log(`  ISIN ${isin}: ${kandidati.map(k => `${k.symbol} (${k.burza}, ${k.mena})`).join(", ") || "žádní kandidáti"}`);
  if (kandidati.length) return kandidati[0].symbol;
  throw new Error(`Yahoo: pro ISIN ${isin} nenalezen žádný ticker s daty`);
}

async function yahoo(zdroj, od, titul, zmeny) {
  if (!zdroj.ticker) {
    if (!titul.isin) throw new Error("chybí ticker i ISIN");
    zdroj.ticker = await yahooNajdi(titul.isin, zdroj);
    zmeny.push(`${titul.id}: ISIN ${titul.isin} → ${zdroj.ticker}`);
  }
  return yahooGraf(zdroj.ticker, od);
}

// Stooq – CSV s denními daty.
async function stooq(zdroj, od) {
  const d1 = od.replaceAll("-", "");
  const d2 = dnesPraha().replaceAll("-", "");
  const txt = await stahni(`https://stooq.com/q/d/l/?s=${encodeURIComponent(zdroj.ticker)}&i=d&d1=${d1}&d2=${d2}`);
  const radky = txt.trim().split(/\r?\n/);
  if (!/^Date,/i.test(radky[0] || "")) throw new Error(`Stooq ${zdroj.ticker}: ${radky[0]?.slice(0, 80) || "prázdná odpověď"}`);
  const hl = radky[0].split(",");
  const iClose = hl.findIndex(h => /^close$/i.test(h));
  const body = [];
  for (const r of radky.slice(1)) {
    const c = r.split(",");
    const v = Number(c[iClose]);
    if (c[0] && Number.isFinite(v)) body.push([c[0], v]);
  }
  return { body, meta: { ticker: zdroj.ticker } };
}

// Patria – stránka grafu sazby; historii stáhne graf po kliknutí na „Max“,
// dnešní hodnota = průměr nákup/prodej z hlavičky stránky.
let prohlizec = null;
async function patria(zdroj) {
  if (!prohlizec) {
    let pw;
    try { pw = await import("playwright"); } catch { pw = createRequire(import.meta.url)("playwright"); }
    const { chromium } = pw;
    const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
    prohlizec = await chromium.launch(proxy ? { proxy: { server: proxy } } : {});
  }
  const ctx = await prohlizec.newContext({ viewport: { width: 1280, height: 1400 }, locale: "cs-CZ" });
  const page = await ctx.newPage();
  try {
    let historie = null;
    page.on("response", async r => {
      if (r.url().includes("ratehistory_provider")) {
        try { historie = await r.text(); } catch {}
      }
    });
    await page.goto("https://www.patria.cz" + zdroj.cesta, { waitUntil: "networkidle", timeout: 90000 });

    const kotace = await page.evaluate(() => {
      const td = [...document.querySelectorAll("td")].find(t => t.textContent.trim() === "Nákup");
      if (!td) return null;
      const tr = td.closest("tr");
      const data = tr?.nextElementSibling;
      const hlavicka = [...tr.children].map(c => c.textContent.trim());
      const hodnoty = data ? [...data.children].map(c => c.textContent.trim()) : [];
      const panel = td.closest(".panel");
      const cas = panel?.querySelector(".panelcaptionoptions .info")?.textContent.trim() || "";
      return {
        nakup: hodnoty[hlavicka.indexOf("Nákup")],
        prodej: hodnoty[hlavicka.indexOf("Prodej")],
        cas,
      };
    });

    // okno se souhlasem s cookies (objevuje se jen některým návštěvníkům) – jen technické cookies
    const odmitniCookies = async () => {
      const b = page.locator("button").filter({ hasText: /Použít jen technické cookies/ }).first();
      try {
        if (await b.isVisible({ timeout: 3000 })) { await b.click(); await sleep(500); }
      } catch {}
    };
    await odmitniCookies();

    // tlačítko „Max“ pod grafem (výběr období)
    const klikniMax = async () => {
      await odmitniCookies();
      const btn = page.locator("button").filter({ hasText: /^\s*Max\s*$/ }).first();
      try {
        await btn.waitFor({ state: "visible", timeout: 20000 });
        await btn.click();
        return true;
      } catch {
        return false;
      }
    };
    const diagnostika = async () => {
      const d = await page.evaluate(() => ({
        title: document.title,
        nakup: !!document.querySelector("td") && [...document.querySelectorAll("td")].some(t => t.textContent.trim() === "Nákup"),
        tlacitka: [...document.querySelectorAll("button")].map(b => b.textContent.trim()).filter(Boolean).slice(0, 20),
        text: document.body?.innerText.replace(/\s+/g, " ").slice(0, 300),
      })).catch(e => ({ chyba: String(e) }));
      try {
        await fs.mkdir(path.join(ROOT, "debug"), { recursive: true });
        await page.screenshot({ path: path.join(ROOT, "debug", `patria-${zdroj.cesta.replace(/\W+/g, "_")}.png`), fullPage: true });
      } catch {}
      return JSON.stringify(d);
    };
    for (let pokus = 0; pokus < 2 && !historie; pokus++) {
      if (!(await klikniMax())) throw new Error(`Patria: v grafu chybí tlačítko Max; stránka: ${await diagnostika()}`);
      for (let i = 0; i < 40 && !historie; i++) await sleep(500);
    }
    if (!historie) throw new Error(`Patria: historie grafu se nenačetla; stránka: ${await diagnostika()}`);

    // řádky: datum,open,high,low,close,objem;
    const body = [];
    for (const r of historie.split(";")) {
      const c = r.split(",");
      const v = cislo(c[4]);
      if (c[0] && Number.isFinite(v)) body.push([c[0].slice(0, 10), v]);
    }

    const nakup = cislo(kotace?.nakup), prodej = cislo(kotace?.prodej);
    let dnes = null;
    if (Number.isFinite(nakup) && Number.isFinite(prodej)) {
      const m = /(\d{2})\.(\d{2})\.(\d{4})/.exec(kotace.cas || "");
      const d = m ? `${m[3]}-${m[2]}-${m[1]}` : dnesPraha();
      dnes = [d, (nakup + prodej) / 2];
      const i = body.findIndex(b => b[0] === d);
      if (i >= 0) body[i] = dnes; else if (!body.length || d > body[body.length - 1][0]) body.push(dnes);
    }
    return { body, meta: { nakup, prodej, cas: kotace?.cas } };
  } finally {
    await ctx.close();
  }
}

// ---------------------------------------------------------------- sazby centrálních bank
// Mění se skokově; řada se doplní na každý pracovní den poslední platnou hodnotou.

function naPracovniDny(zmeny, od) {
  const body = [...zmeny].sort((a, b) => a[0].localeCompare(b[0]));
  if (!body.length) return [];
  const out = [];
  const dnes = dnesPraha();
  let j = 0, posl = null;
  for (let d = body[0][0]; d <= dnes; d = posunDen(d, 1)) {
    while (j < body.length && body[j][0] <= d) posl = body[j++][1];
    const den = new Date(d + "T00:00:00Z").getUTCDay();
    if (den !== 0 && den !== 6 && d >= od && posl != null) out.push([d, posl]);
  }
  return out;
}

// ECB Data Portal, např. serie "FM/D.U2.EUR.4F.KR.DFR.LEV" (depozitní sazba)
async function ecb(zdroj, od) {
  const txt = await stahni(`https://data-api.ecb.europa.eu/service/data/${zdroj.serie}?format=csvdata&startPeriod=${posunDen(od, -400)}`);
  const radky = txt.trim().split(/\r?\n/);
  const hl = radky[0].split(",");
  const iD = hl.indexOf("TIME_PERIOD"), iV = hl.indexOf("OBS_VALUE");
  const body = [];
  for (const r of radky.slice(1)) {
    const c = r.split(",");
    const v = Number(c[iV]);
    if (c[iD] && c[iV] !== "" && Number.isFinite(v)) body.push([c[iD], v]);
  }
  return { body: naPracovniDny(body, od), meta: {} };
}

// FRED (bez klíče, CSV z grafu); id může být seznam – pozdější řady přepisují dřívější
async function fred(zdroj, od) {
  const ids = Array.isArray(zdroj.id) ? zdroj.id : [zdroj.id];
  const mapa = new Map();
  for (const id of ids) {
    const txt = await stahni(`https://fred.stlouisfed.org/graph/fredgraph.csv?id=${encodeURIComponent(id)}`);
    for (const r of txt.trim().split(/\r?\n/).slice(1)) {
      const [d, v] = r.split(",");
      const n = Number(v);
      if (d && v !== "" && v !== "." && Number.isFinite(n)) mapa.set(d, n);
    }
  }
  return { body: naPracovniDny([...mapa], od), meta: {} };
}

// ČNB – historie 2T repo sazby (datum platnosti | sazba)
async function cnbrepo(zdroj, od) {
  const txt = await stahni("https://www.cnb.cz/cs/casto-kladene-dotazy/.galleries/vyvoj_repo_historie.txt");
  const body = [];
  for (const r of txt.replace(/^﻿/, "").trim().split(/\r?\n/).slice(1)) {
    const [d, v] = r.split("|");
    const n = cislo(v);
    if (/^\d{8}$/.test(d) && Number.isFinite(n)) body.push([`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`, n]);
  }
  if (!body.length) throw new Error("ČNB: historie repo sazby je prázdná");
  return { body: naPracovniDny(body, od), meta: {} };
}

const ZDROJE = { cnb, yahoo, stooq, patria, ecb, fred, cnbrepo };

// ---------------------------------------------------------------- odvozené řady

function odvod(titul, rady) {
  const { a, b, op } = titul.zdroj;
  const ra = rady.get(a), rb = rady.get(b);
  if (!ra?.size) throw new Error(`chybí data pro ${a}`);
  if (!rb?.size) throw new Error(`chybí data pro ${b}`);
  const db = [...rb.keys()].sort();
  const out = new Map();
  let j = -1;
  for (const d of [...ra.keys()].sort()) {
    while (j + 1 < db.length && db[j + 1] <= d) j++;
    if (j < 0) continue;                      // b ještě nemá hodnotu
    if (posunDen(db[j], 7) < d) continue;     // b je příliš staré
    const va = ra.get(d), vb = rb.get(db[j]);
    const v = op === "*" ? va * vb : op === "/" ? va / vb : op === "-" ? va - vb : va + vb;
    if (Number.isFinite(v)) out.set(d, zaokrouhli(v));
  }
  return out;
}

// ---------------------------------------------------------------- přehled

function prehled(rada) {
  const dny = [...rada.keys()].sort();
  if (!dny.length) return null;
  const hodn = dny.map(d => rada.get(d));
  const n = dny.length;
  const posl = { d: dny[n - 1], v: hodn[n - 1] };

  // poslední hodnota k datu (včetně)
  const kDatu = d => {
    let lo = 0, hi = n - 1, idx = -1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (dny[m] <= d) { idx = m; lo = m + 1; } else hi = m - 1;
    }
    return idx;
  };
  const zmena = idx => ({
    d: dny[idx], v: hodn[idx], abs: posl.v - hodn[idx], rel: hodn[idx] ? posl.v / hodn[idx] - 1 : null,
  });
  const MESICU = { "1M": 1, "3M": 3, "6M": 6, "1R": 12, "3R": 36, "5R": 60 };
  const obd = {
    "1D": n >= 2 ? n - 2 : -1,
    "1T": kDatu(posunDen(posl.d, -7)),
    "1M": kDatu(posunMesic(posl.d, -1)),
    "3M": kDatu(posunMesic(posl.d, -3)),
    "6M": kDatu(posunMesic(posl.d, -6)),
    "YTD": kDatu(`${Number(posl.d.slice(0, 4)) - 1}-12-31`),
    "1R": kDatu(posunMesic(posl.d, -12)),
    "3R": kDatu(posunMesic(posl.d, -36)),
    "5R": kDatu(posunMesic(posl.d, -60)),
  };
  const zmeny = {};
  for (const [k, idx] of Object.entries(obd)) {
    // období delší než historie nemá smysl
    if (idx < 0 || idx >= n - 1) zmeny[k] = null;
    else if (MESICU[k] && dny[0] > posunMesic(posl.d, -MESICU[k])) zmeny[k] = null;
    else zmeny[k] = zmena(idx);
  }

  let ath = 0, atl = 0;
  for (let i = 1; i < n; i++) {
    if (hodn[i] > hodn[ath]) ath = i;
    if (hodn[i] < hodn[atl]) atl = i;
  }
  const rokZpet = posunMesic(posl.d, -12);
  let max52 = -1, min52 = -1;
  for (let i = kDatu(rokZpet) + 1; i < n; i++) {
    if (i < 0) continue;
    if (max52 < 0 || hodn[i] > hodn[max52]) max52 = i;
    if (min52 < 0 || hodn[i] < hodn[min52]) min52 = i;
  }
  const bod = i => (i < 0 ? null : { d: dny[i], v: hodn[i] });

  const od = Math.max(0, kDatu(posunMesic(posl.d, -3)));
  return {
    posledni: posl,
    predchozi: n >= 2 ? { d: dny[n - 2], v: hodn[n - 2] } : null,
    zmeny,
    ath: bod(ath),
    atl: bod(atl),
    max52: bod(max52),
    min52: bod(min52),
    odAth: { abs: posl.v - hodn[ath], rel: hodn[ath] ? posl.v / hodn[ath] - 1 : null },
    prvni: dny[0],
    pocet: n,
    spark: hodn.slice(od).map(zaokrouhli),
    sparkDny: dny.slice(od),
  };
}

// ---------------------------------------------------------------- hlavní běh

async function main() {
  const conf = JSON.parse(await fs.readFile(INSTRUMENTS, "utf8"));
  let stary = { tituly: {} };
  try { stary = JSON.parse(await fs.readFile(SUMMARY, "utf8")); } catch {}

  const dnes = dnesPraha();
  const rady = new Map();
  const stav = {};
  const zmenyConf = [];
  const ids = new Set(conf.tituly.map(t => t.id));

  // nejdřív primární zdroje, pak odvozené
  const poradi = [...conf.tituly.filter(t => t.zdroj?.typ !== "odvozeny"), ...conf.tituly.filter(t => t.zdroj?.typ === "odvozeny")];

  for (const t of poradi) {
    const puvodni = await nactiRadu(t.id);
    rady.set(t.id, puvodni);
    const pred = stary.tituly?.[t.id]?.stav || {};
    const s = {
      zdroj: t.zdroj?.typ,
      aktualizovano: pred.aktualizovano || null,
      plnaHistorie: pred.plnaHistorie || null,
      ...(pred.pouzity ? { pouzity: pred.pouzity } : {}),
      ...(pred.mena ? { mena: pred.mena } : {}),
    };
    stav[t.id] = s;

    if (t.zdroj?.typ === "odvozeny") {
      try {
        const nova = odvod(t, rady);
        rady.set(t.id, nova);
        await ulozRadu(t.id, nova);
        s.aktualizovano = new Date().toISOString();
      } catch (e) {
        s.chyba = String(e.message || e);
      }
      continue;
    }
    if (JEN && !JEN.has(t.id)) {
      if (pred.chyba) s.chyba = pred.chyba;
      if (pred.varovani) s.varovani = pred.varovani;
      continue;
    }

    const posledni = [...puvodni.keys()].sort().pop();
    const plna = PLNA || !posledni;
    const od = plna ? START : posunDen(posledni, -PREKRYV_DNU);

    const pokusy = [t.zdroj, t.zaloha].filter(Boolean);
    let hotovo = false;
    const chyby = [];
    for (const z of pokusy) {
      const fn = ZDROJE[z.typ];
      if (!fn) { chyby.push(`neznámý zdroj ${z.typ}`); continue; }
      try {
        const { body, meta } = await fn(z, od, t, zmenyConf);
        const platne = body.filter(([d, v]) => d >= START && d <= dnes && Number.isFinite(v));
        if (!platne.length) throw new Error(`${z.typ}: žádná data od ${od}`);
        const mapa = plna ? new Map() : new Map(puvodni);
        if (!plna) for (const d of [...mapa.keys()]) if (d >= od) mapa.delete(d);
        for (const [d, v] of platne) mapa.set(d, zaokrouhli(v));
        // při plném stažení nezahodit starší data, která nový zdroj nemá
        if (plna) for (const [d, v] of puvodni) if (!mapa.has(d) && d < platne[0][0]) mapa.set(d, v);
        rady.set(t.id, mapa);
        await ulozRadu(t.id, mapa);
        s.aktualizovano = new Date().toISOString();
        s.pouzity = z.typ + (z.ticker ? ` ${z.ticker}` : z.mena ? ` ${z.mena}` : "");
        if (meta?.mena) s.mena = meta.mena;
        if (z !== t.zdroj) s.varovani = `primární zdroj selhal: ${chyby.join("; ")}`;
        if (plna) s.plnaHistorie = new Date().toISOString();
        hotovo = true;
        break;
      } catch (e) {
        chyby.push(String(e.message || e));
      }
    }
    if (!hotovo) s.chyba = chyby.join(" | ");
    console.log(`${hotovo ? "OK " : "ERR"} ${t.id.padEnd(12)} ${hotovo ? `${rady.get(t.id).size} hodnot, ${s.pouzity}` : s.chyba}`);
  }

  if (prohlizec) await prohlizec.close();

  // odebrané tituly → archiv
  let adresare = [];
  try { adresare = await fs.readdir(DATA); } catch {}
  for (const a of adresare) {
    if (ids.has(a)) continue;
    await fs.mkdir(ARCHIV, { recursive: true });
    const cil = path.join(ARCHIV, `${a}-${dnes}`);
    await fs.rm(cil, { recursive: true, force: true });
    await fs.rename(path.join(DATA, a), cil);
    console.log(`archiv: ${a}`);
  }

  // přehled
  const summary = { generovano: new Date().toISOString(), tituly: {} };
  for (const t of conf.tituly) {
    const p = prehled(rady.get(t.id) || new Map()) || {};
    summary.tituly[t.id] = { ...p, stav: stav[t.id] };
  }
  await fs.writeFile(SUMMARY, JSON.stringify(summary) + "\n");

  // doplněné tickery zapsat zpět do seznamu
  if (zmenyConf.length) {
    const aktualni = JSON.parse(await fs.readFile(INSTRUMENTS, "utf8"));
    for (const t of aktualni.tituly) {
      const n = conf.tituly.find(x => x.id === t.id);
      if (n?.zdroj?.ticker && t.zdroj && !t.zdroj.ticker) t.zdroj.ticker = n.zdroj.ticker;
    }
    await fs.writeFile(INSTRUMENTS, JSON.stringify(aktualni, null, 2) + "\n");
    console.log("instruments.json:", zmenyConf.join(", "));
  }

  // souhrn pro GitHub Actions
  if (process.env.GITHUB_STEP_SUMMARY) {
    const radky = ["| Titul | Stav | Poslední | Hodnot | Zdroj |", "|---|---|---|---|---|"];
    for (const t of conf.tituly) {
      const x = summary.tituly[t.id];
      radky.push(`| ${t.nazev} | ${x.stav?.chyba ? "❌ " + x.stav.chyba.replaceAll("|", "/") : x.stav?.varovani ? "⚠️ " + x.stav.varovani.replaceAll("|", "/") : "✅"} | ${x.posledni ? `${x.posledni.d} ${zaokrouhli(x.posledni.v)}` : "–"} | ${x.pocet || 0} | ${x.stav?.pouzity || x.stav?.zdroj || ""} |`);
    }
    await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, radky.join("\n") + "\n");
  }

  const chyb = Object.values(stav).filter(s => s.chyba).length;
  console.log(`hotovo: ${chyb ? `${chyb} titulů s chybou` : "bez chyb"}`);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
