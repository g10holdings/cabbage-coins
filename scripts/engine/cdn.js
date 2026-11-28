/**
 * CDN (Greysheet) Public API v2, Advanced level: one coin + grade -> CPG, Grey, Blue Book (plain and CAC rows).
 * Answers are cached per day in the analytics folder (cache-YYYY-MM-DD.json, the same file cdn-snapshot.js uses):
 * CDN's terms allow 24 hours of caching, and a re-run the same day costs nothing.
 *
 * Grey and Blue Book are CDN wholesale values: internal use only, never on the site or eBay.
 */

import fs from 'node:fs';
import path from 'node:path';
import { settings } from './settings.js';

const API = 'https://cpgpublicapiv2.greysheet.com/api/GetPricingRequest';
const num = (v) => (v === '' || v == null ? null : Number(String(v).replace(/[$,]/g, '')));

export function cdnClient({ today = new Date().toLocaleDateString('en-CA'), fetchImpl = fetch } = {}) {
  const key = process.env.CDN_API_KEY, token = process.env.CDN_API_TOKEN;
  const dir = path.join(settings.analytics, 'CDN');
  fs.mkdirSync(dir, { recursive: true });
  const cacheFile = path.join(dir, `cache-${today}.json`);
  const cache = fs.existsSync(cacheFile) ? JSON.parse(fs.readFileSync(cacheFile, 'utf8')) : {};
  let calls = 0;

  async function ask(q) {
    if (q in cache) return cache[q];
    if (!key || !token) throw new Error('CDN_API_KEY / CDN_API_TOKEN missing from engine/.env');
    calls++;
    const res = await fetchImpl(`${API}?${q}&ApiLevel=Advanced`, { headers: { 'x-api-key': key, 'x-api-token': token, Accept: 'application/json' } });
    if (!res.ok) throw new Error(`CDN ${res.status} for ${q}`);
    const b = await res.json();
    if (b.PermitAccess === false) throw new Error(`CDN refused: ${b.AccessDeniedMessage}`);
    cache[q] = { at: new Date().toISOString(), Data: b.Data ?? [] };
    return cache[q];
  }

  /**
   * Price one coin. Tries the designation # first (CAM/DMPL/PL are priced apart), then the catalog #, then Fr #.
   * Returns null when CDN has nothing for it.
   */
  async function price({ designationNumber, catalogNumber, frNumber, gradeNumber, isCac }) {
    if (!gradeNumber) return null;
    const qs = [
      ...[designationNumber, catalogNumber].filter(Boolean).map((n) => `PcgsNumber=${n}&Grade=${gradeNumber}`),
      ...(frNumber ? [`FrNumber=${encodeURIComponent(frNumber)}&Grade=${gradeNumber}`] : []),
    ];
    for (const q of [...new Set(qs)]) {
      const a = await ask(q);
      if (!a.Data?.length) continue;
      const coin = a.Data[0];
      const rows = (coin.PricingData ?? []).filter((p) => Number(p.Grade) === gradeNumber);
      const plain = rows.find((p) => !p.IsCac) ?? null, cac = rows.find((p) => p.IsCac) ?? null;
      if (!plain && !cac) return { query: q, gsid: coin.GsId, name: coin.Name, note: 'no price at this grade' };
      const pick = (r) => (r ? { cpg: num(r.CpgVal), grey: num(r.GreyVal), blueBook: num(r.BlueBookVal) } : null);
      return { query: q, gsid: coin.GsId, name: coin.Name, gradeLabel: (plain ?? cac).GradeLabel, entries: a.Data.length,
        plain: pick(plain), cac: pick(cac), useCac: Boolean(isCac && cac) };
    }
    return null;
  }

  const save = () => fs.writeFileSync(cacheFile, JSON.stringify(cache));
  /** Today's cached answer for a request, if asked already (no call). */
  const cached = (q) => cache[q];
  return { ask, price, save, cached, calls: () => calls };
}
