// Trhy – API nad daty v Cloudflare R2. Statickou stránku obsluhují Workers Assets,
// sem se dostanou jen požadavky na /api/*. Přístup hlídá Cloudflare Access (ověřuje se JWT).

const CESTA = /^(summary\.json|instruments\.json|data\/[a-z0-9_-]+\/\d{4}\.csv)$/i;
const STATUS_KEY = "_stav/behy.json";

const json = (obj, status = 200, hlavicky = {}) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...hlavicky },
  });

// ---------------------------------------------------------------- Cloudflare Access

let jwksCache = { at: 0, keys: null };

const b64url = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));

async function overAccess(request, env) {
  if (!env.ACCESS_TEAM || !env.ACCESS_AUD) return env.ALLOW_NO_ACCESS === "1"; // bez nastavení Access nepustit nikoho
  const jwt = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!jwt) return false;
  const [h, p, s] = jwt.split(".");
  if (!h || !p || !s) return false;
  try {
    const hlavicka = JSON.parse(new TextDecoder().decode(b64url(h)));
    const telo = JSON.parse(new TextDecoder().decode(b64url(p)));
    const aud = Array.isArray(telo.aud) ? telo.aud : [telo.aud];
    if (!aud.includes(env.ACCESS_AUD)) return false;
    if (telo.exp * 1000 < Date.now()) return false;
    if (telo.iss !== `https://${env.ACCESS_TEAM}.cloudflareaccess.com`) return false;
    if (!jwksCache.keys || Date.now() - jwksCache.at > 3600e3) {
      const r = await fetch(`https://${env.ACCESS_TEAM}.cloudflareaccess.com/cdn-cgi/access/certs`);
      jwksCache = { at: Date.now(), keys: (await r.json()).keys };
    }
    const jwk = jwksCache.keys.find(k => k.kid === hlavicka.kid);
    if (!jwk) return false;
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    return await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64url(s), new TextEncoder().encode(`${h}.${p}`));
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- spuštění aktualizace v Azure

async function azToken(env) {
  const r = await fetch(`https://login.microsoftonline.com/${env.AZ_TENANT}/oauth2/v2.0/token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: env.AZ_CLIENT_ID,
      client_secret: env.AZ_CLIENT_SECRET,
      scope: "https://management.azure.com/.default",
    }),
  });
  if (!r.ok) throw new Error(`Azure přihlášení selhalo (${r.status})`);
  return (await r.json()).access_token;
}

async function nactiBehy(env) {
  const o = await env.DATA.get(STATUS_KEY);
  return o ? await o.json() : [];
}

async function spustAktualizaci(env, { jen = "", plna = false } = {}) {
  const behy = await nactiBehy(env);
  const bezi = behy.find(b => b.status !== "completed" && Date.now() - b.start < 40 * 60e3);
  if (bezi) return bezi; // už jeden běží, nespouštět další

  const id = Date.now();
  const token = await azToken(env);
  const url = `https://management.azure.com/subscriptions/${env.AZ_SUBSCRIPTION}/resourceGroups/${env.AZ_RESOURCE_GROUP}` +
    `/providers/Microsoft.App/jobs/${env.AZ_JOB}/start?api-version=2024-03-01`;
  const r = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      containers: [{
        name: "update",
        image: env.AZ_IMAGE,
        env: [
          { name: "RUN_ID", value: String(id) },
          { name: "JEN", value: jen },
          { name: "PLNA", value: plna ? "true" : "" },
        ],
      }],
    }),
  });
  if (!r.ok) throw new Error(`Spuštění úlohy v Azure selhalo (${r.status}): ${(await r.text()).slice(0, 200)}`);

  const run = { id, status: "in_progress", start: id };
  await env.DATA.put(STATUS_KEY, JSON.stringify([run, ...behy].slice(0, 10)), { httpMetadata: { contentType: "application/json" } });
  return run;
}

// ---------------------------------------------------------------- API

export default {
  async fetch(request, env) {
    if (!(await overAccess(request, env))) return json({ message: "Nepřihlášen" }, 401);

    const url = new URL(request.url);
    const cesta = url.pathname.replace(/^\/api\//, "");
    try {
      // GET /api/raw/<soubor> – obsah souboru
      if (request.method === "GET" && cesta.startsWith("raw/")) {
        const klic = decodeURIComponent(cesta.slice(4));
        if (!CESTA.test(klic)) return json({ message: "Neplatná cesta" }, 400);
        const o = await env.DATA.get(klic);
        if (!o) return json({ message: "Nenalezeno" }, 404);
        return new Response(o.body, {
          headers: {
            "Content-Type": klic.endsWith(".json") ? "application/json; charset=utf-8" : "text/csv; charset=utf-8",
            "Cache-Control": "no-cache",
            ETag: o.httpEtag,
          },
        });
      }

      // GET /api/file/instruments.json -> { text, sha }; PUT -> { text, sha }
      if (cesta === "file/instruments.json") {
        if (request.method === "GET") {
          const o = await env.DATA.get("instruments.json");
          if (!o) return json({ message: "Nenalezeno" }, 404);
          return json({ text: await o.text(), sha: o.etag });
        }
        if (request.method === "PUT") {
          const { text, sha } = await request.json();
          JSON.parse(text); // musí být platný JSON
          const o = await env.DATA.put("instruments.json", text, {
            httpMetadata: { contentType: "application/json" },
            onlyIf: { etagMatches: sha },
          });
          if (!o) return json({ message: "Seznam se mezitím změnil" }, 409);
          // nové tituly dostanou historii hned (dříve push trigger v GitHub Actions)
          try { await spustAktualizaci(env); } catch (e) { return json({ sha: o.etag, varovani: e.message }); }
          return json({ sha: o.etag });
        }
      }

      // POST /api/update, GET /api/runs
      if (cesta === "update" && request.method === "POST") {
        const t = request.headers.get("content-length") === "0" ? {} : await request.json().catch(() => ({}));
        return json(await spustAktualizaci(env, { jen: String(t.jen || ""), plna: !!t.plna }));
      }
      if (cesta === "runs" && request.method === "GET") return json(await nactiBehy(env));

      return json({ message: "Nenalezeno" }, 404);
    } catch (e) {
      return json({ message: e.message || String(e) }, 500);
    }
  },
};
