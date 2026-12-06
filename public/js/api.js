// Přístup k datům přes API na stejné doméně (Cloudflare Worker + R2).
// Přihlášení řeší Cloudflare Access, v prohlížeči se neukládá žádný token.

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export class Api {
  async req(path, { method = "GET", body, cache } = {}) {
    const r = await fetch(`/api/${path}`, {
      method,
      cache,
      credentials: "same-origin",
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!r.ok) {
      let msg = `HTTP ${r.status}`;
      try { msg = (await r.json()).message || msg; } catch {}
      throw new ApiError(r.status, msg);
    }
    return r;
  }

  // obsah souboru jako text; null když neexistuje
  async raw(path, { fresh = false } = {}) {
    try {
      const r = await this.req(`raw/${path}`, { cache: fresh ? "no-cache" : "default" });
      return await r.text();
    } catch (e) {
      if (e.status === 404) return null;
      throw e;
    }
  }

  // soubor včetně verze (pro zápis)
  async file(path) {
    return await (await this.req(`file/${path}`, { cache: "no-store" })).json();
  }

  async put(path, text, sha) {
    return (await (await this.req(`file/${path}`, { method: "PUT", body: { text, sha } })).json()).sha;
  }

  async dispatch() {
    return await (await this.req("update", { method: "POST", body: {} })).json();
  }

  async runs() {
    return await (await this.req("runs", { cache: "no-store" })).json();
  }
}
