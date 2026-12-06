# Nasazení Trhy na Cloudflare + Azure

## 1. Cloudflare – data a stránka
1. R2 bucket: `npx wrangler r2 bucket create trhy-data`
2. R2 API token (Dashboard → R2 → Manage API tokens, *Object Read & Write*, jen bucket `trhy-data`) – zapsat
   Account ID, Access Key ID, Secret Access Key.
3. Přenos dat (jednorázově), z klonu `trhy-data`:
   ```
   cd updater && npm install
   R2_ACCOUNT_ID=… R2_ACCESS_KEY_ID=… R2_SECRET_ACCESS_KEY=… node migrace.mjs ../../trhy-data
   ```
4. V `wrangler.jsonc` je nastavená adresa `trhy.jkx.pro` (doména jkx.pro musí být v Cloudflare); doplnit hodnoty `AZ_*`.
5. Tajné hodnoty: `npx wrangler secret put AZ_CLIENT_ID` a `AZ_CLIENT_SECRET`.
6. `npx wrangler deploy`

## 2. Cloudflare Access (přihlášení)
Zero Trust → Access → Applications → *Self-hosted*: doména stránky, politika *Allow* jen váš e-mail
(nebo přihlášení přes Microsoft 365). Z aplikace zkopírovat **Application Audience (AUD) tag**
a název týmu (`<tým>.cloudflareaccess.com`) do `ACCESS_AUD` a `ACCESS_TEAM` ve `wrangler.jsonc`, znovu `wrangler deploy`.
Dokud tyto dvě hodnoty nejsou nastavené, Worker odmítá všechny požadavky na `/api/*`.

## 3. Azure – aktualizační úloha
```
az group create -n rg-trhy -l germanywestcentral
az acr create -g rg-trhy -n <acr> --sku Basic
az acr build -r <acr> -t trhy-update:latest updater/
az containerapp env create -g rg-trhy -n env-trhy -l germanywestcentral
az containerapp job create -g rg-trhy -n trhy-update --environment env-trhy \
  --trigger-type Schedule --cron-expression "41 21 * * *" \
  --image <acr>.azurecr.io/trhy-update:latest --registry-server <acr>.azurecr.io \
  --cpu 1 --memory 2Gi --replica-timeout 1800 \
  --secrets r2id=… r2secret=… \
  --env-vars R2_ACCOUNT_ID=… R2_BUCKET=trhy-data R2_ACCESS_KEY_ID=secretref:r2id R2_SECRET_ACCESS_KEY=secretref:r2secret
```
Cron je jen jeden (21:41 UTC); ranní běh 5:17 UTC přidejte druhou úlohou (`trhy-update-rano`) se stejným obrazem,
nebo změňte cron na `17 5,21 * * *` (čas 21:41 není kritický).

Service principal pro Worker (jen právo spustit úlohu):
```
az ad sp create-for-rbac -n trhy-worker --role Contributor \
  --scopes /subscriptions/<sub>/resourceGroups/rg-trhy
```
`appId` → `AZ_CLIENT_ID`, `password` → `AZ_CLIENT_SECRET`, `tenant` → `AZ_TENANT`.
Role Contributor na skupině `rg-trhy` stačí (obsahuje jen tuto úlohu a registr).

## 4. Přepnutí a úklid
Po ověření (data, grafy, správa titulů, tlačítko ⟳) vypnout workflow v `trhy-data` a GitHub Pages u `trhy`.
