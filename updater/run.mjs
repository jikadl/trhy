// Spouštěč aktualizace v Azure: stáhne data z R2, spustí update.mjs, změny nahraje zpět do R2
// a zapíše výsledek do _stav/behy.json (to čte tlačítko „Aktualizovat teď“ ve stránce).
//
// Proměnné: R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET (výchozí trhy-data),
//           RUN_ID (od Workeru; při plánovaném běhu prázdné), JEN, PLNA

import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import os from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  S3Client, ListObjectsV2Command, GetObjectCommand, PutObjectCommand, DeleteObjectCommand,
} from "@aws-sdk/client-s3";

const BUCKET = process.env.R2_BUCKET || "trhy-data";
const STATUS_KEY = "_stav/behy.json";
const s3 = new S3Client({
  region: "auto",
  endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: { accessKeyId: process.env.R2_ACCESS_KEY_ID, secretAccessKey: process.env.R2_SECRET_ACCESS_KEY },
});
const SLOZKA = path.dirname(fileURLToPath(import.meta.url));
const md5 = buf => crypto.createHash("md5").update(buf).digest("hex");

async function paralelne(polozky, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < polozky.length) await fn(polozky[i++]);
  }));
}

async function seznam() {
  const out = [];
  let token;
  do {
    const r = await s3.send(new ListObjectsV2Command({ Bucket: BUCKET, ContinuationToken: token }));
    for (const o of r.Contents || []) if (!o.Key.startsWith("_stav/")) out.push({ key: o.Key, etag: o.ETag.replaceAll('"', "") });
    token = r.NextContinuationToken;
  } while (token);
  return out;
}

async function zapisStav(zmena, runId) {
  let behy = [];
  try {
    const r = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: STATUS_KEY }));
    behy = JSON.parse(await r.Body.transformToString());
  } catch {}
  const id = Number(runId) || Date.now();
  let b = behy.find(x => x.id === id);
  if (!b) { b = { id, start: id }; behy.unshift(b); }
  Object.assign(b, zmena);
  await s3.send(new PutObjectCommand({
    Bucket: BUCKET, Key: STATUS_KEY, Body: JSON.stringify(behy.slice(0, 10)), ContentType: "application/json",
  }));
}

function spust(argumenty, env) {
  return new Promise(resolve => {
    const p = spawn("node", [path.join(SLOZKA, "update.mjs"), ...argumenty], { stdio: "inherit", env });
    p.on("close", kod => resolve(kod));
  });
}

async function main() {
  const runId = process.env.RUN_ID;
  await zapisStav({ status: "in_progress" }, runId);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "trhy-"));

  // 1) stažení
  const puvodni = await seznam();
  await paralelne(puvodni, 16, async ({ key }) => {
    const r = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
    const cil = path.join(root, key);
    await fs.mkdir(path.dirname(cil), { recursive: true });
    await fs.writeFile(cil, Buffer.from(await r.Body.transformToByteArray()));
  });
  console.log(`staženo ${puvodni.length} souborů`);

  // 2) aktualizace
  const args = [];
  if (process.env.JEN) args.push("--jen", process.env.JEN);
  if (process.env.PLNA === "true") args.push("--plna");
  const kod = await spust(args, { ...process.env, TRHY_ROOT: root });

  // 3) nahrání změn (i při chybě některých titulů – skript chyby eviduje v summary.json)
  const soubory = [];
  for (const slozka of ["data", "archiv"]) {
    try {
      for (const f of await fs.readdir(path.join(root, slozka), { recursive: true })) {
        const abs = path.join(root, slozka, f);
        if ((await fs.stat(abs)).isFile()) soubory.push(`${slozka}/${f.split(path.sep).join("/")}`);
      }
    } catch {}
  }
  for (const f of ["instruments.json", "summary.json"]) {
    try { await fs.access(path.join(root, f)); soubory.push(f); } catch {}
  }
  const stare = new Map(puvodni.map(o => [o.key, o.etag]));
  let nahrano = 0;
  await paralelne(soubory, 8, async key => {
    const buf = await fs.readFile(path.join(root, key));
    if (stare.get(key) === md5(buf)) return;
    const typ = key.endsWith(".json") ? "application/json" : "text/csv";
    await s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: key, Body: buf, ContentType: typ }));
    nahrano++;
  });
  const lokalni = new Set(soubory);
  const smazat = puvodni.filter(o => !lokalni.has(o.key));
  for (const o of smazat) await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: o.key }));
  console.log(`nahráno ${nahrano}, smazáno ${smazat.length}`);

  await zapisStav({ status: "completed", conclusion: kod === 0 ? "success" : "failure", konec: Date.now() }, runId);
  process.exit(kod === 0 ? 0 : 1);
}

main().catch(async e => {
  console.error(e);
  try { await zapisStav({ status: "completed", conclusion: "failure", konec: Date.now() }, process.env.RUN_ID); } catch {}
  process.exit(1);
});
