// Jednorázový přenos dat z klonu repozitáře trhy-data do R2.
//   node migrace.mjs <složka s klonem trhy-data>
// Proměnné: R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET (výchozí trhy-data)

import fs from "node:fs/promises";
import path from "node:path";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";

const koren = path.resolve(process.argv[2] || "");
const BUCKET = process.env.R2_BUCKET || "trhy-data";
const s3 = new S3Client({
  region: "auto",
  endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: { accessKeyId: process.env.R2_ACCESS_KEY_ID, secretAccessKey: process.env.R2_SECRET_ACCESS_KEY },
});

const klice = ["instruments.json", "summary.json"];
for (const slozka of ["data", "archiv"]) {
  try {
    for (const f of await fs.readdir(path.join(koren, slozka), { recursive: true })) {
      if ((await fs.stat(path.join(koren, slozka, f))).isFile()) klice.push(`${slozka}/${f.split(path.sep).join("/")}`);
    }
  } catch {}
}

let i = 0, n = 0;
await Promise.all(Array.from({ length: 8 }, async () => {
  while (i < klice.length) {
    const key = klice[i++];
    try {
      const Body = await fs.readFile(path.join(koren, key));
      await s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: key, Body, ContentType: key.endsWith(".json") ? "application/json" : "text/csv" }));
      n++;
    } catch (e) { console.error(key, e.message); }
  }
}));
console.log(`nahráno ${n} z ${klice.length} souborů`);
