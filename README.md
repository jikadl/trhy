# Trhy

Přehled a grafy vývoje měn, IRS sazeb, ETF, indexů, komodit a akcií.

## Architektura

| Část | Kde | Co |
|---|---|---|
| Stránka (`public/`) | Cloudflare Workers Assets | statická stránka, grafy ECharts |
| API (`worker/index.js`) | Cloudflare Worker | čtení dat, uložení `instruments.json`, spuštění aktualizace |
| Data | Cloudflare R2, bucket `trhy-data` | `instruments.json`, `summary.json`, `data/<id>/<rok>.csv`, `archiv/` |
| Přístup | Cloudflare Access | přihlášení (Microsoft 365 nebo e-mailový kód); Worker ověřuje JWT |
| Aktualizace (`updater/`) | Azure Container Apps Job | 21:41 a 5:17 UTC + na požádání; Playwright pro Patrii |

Tok: Job stáhne data z R2, spustí `update.mjs`, změněné soubory nahraje zpět a zapíše stav do `_stav/behy.json`.
Tlačítko ⟳ ve stránce zavolá Worker, ten spustí Job přes Azure Resource Manager a stránka sleduje stav.

## Nasazení – viz DEPLOY.md
