/**
 * PCGS numbers from the cert, for PCGS coins the workbook has no PCGS # for (mostly the old-LLC sheet
 * G10Solutions_purchases), so the CDN price snapshot can price them.
 *
 *   node fill-pcgs-numbers.js            look up today's batch (at most 80), then say how many are left
 *   node fill-pcgs-numbers.js --max 40   a smaller batch
 *   node fill-pcgs-numbers.js --plan     count what's left, no calls
 *
 * PCGS allows about 100 calls a day, shared with The Cabbage Patch and 0_New-Purchases, so a batch stops at --max (and
 * at PCGS's own limit) and the next run picks up where this one stopped. Answers already in the PCGS pop cache are free.
 *
 * Saves <analytics>/CDN/pcgs-numbers.json: { cert: { pcgsNo, grade, name, on } }, or { none: true, on } when PCGS has
 * no such cert. Never in this repo, and the workbook is only read.
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import XLSX from 'xlsx';
import { settings } from './settings.js';
import { readInventory, readWorkbookSheets, gradeOf, pcgsOf, companyOf } from './workbook.js';

const API = 'https://api.pcgs.com/publicapi/coindetail';
const OLD_SHEET = 'G10Solutions_purchases';
const args = process.argv.slice(2);
const PLAN = args.includes('--plan');
const MAX = Number(args[args.indexOf('--max') + 1]) || 80;

export const numbersFile = () => path.join(settings.analytics, 'CDN', 'pcgs-numbers.json');
/** The cert in an inventory ID: digits only, without a back-in-stock suffix ("43992830_2" → "43992830"). */
export const certOf = (id) => (/^(\d{7,9})(?:[_-]\d{1,2})?$/.exec(String(id ?? '').trim()) || [])[1] ?? null;
const hasGrade = (g) => /^[A-Za-z]{1,3}\s?\d{1,2}/.test(g ?? '');

/** PCGS coins with a grade, a cert-looking ID and no PCGS # in the workbook: the ones CDN can't price yet. */
export function coinsToLookUp() {
  const { rows: inv } = readInventory();
  const old = XLSX.utils.sheet_to_json(readWorkbookSheets([OLD_SHEET]).Sheets[OLD_SHEET], { defval: null, raw: true });
  const list = [];
  for (const r of inv) {
    const company = companyOf(r.Certification), description = String(r.itemDescription ?? '');
    const grade = gradeOf(description, { cac: r.CAC, company });
    if (company !== 'PCGS' || !hasGrade(grade) || pcgsOf(r['PCGS Num'], grade).catalogNumber) continue;
    const cert = certOf(r.inventoryID);
    if (cert) list.push({ sheet: 'inventory', status: r.Status, id: String(r.inventoryID), cert, description });
  }
  for (const r of old) {
    const description = String(r.description ?? '');
    if (!/\bPCGS\b/.test(description) || !hasGrade(gradeOf(description, { company: 'PCGS' }))) continue;
    const cert = certOf(r.inventoryID);
    if (cert) list.push({ sheet: OLD_SHEET, status: 'Sold', id: String(r.inventoryID), cert, description });
  }
  return list;
}

async function main() {
  const file = numbersFile();
  const known = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const today = new Date().toLocaleDateString('en-CA');

  // Free answers: certs fill-pcgs-pop already asked PCGS about.
  const popCache = path.join(path.dirname(fileURLToPath(import.meta.url)), '.pcgs-cache.json');
  const cached = fs.existsSync(popCache) ? JSON.parse(fs.readFileSync(popCache, 'utf8')) : {};
  const all = coinsToLookUp();
  let free = 0;
  for (const c of all) {
    const entry = cached[`/GetCoinFactsByCertNo/${c.cert}`];
    const hit = entry?.value ?? entry;                     // the pop cache keeps { value, savedAt }
    if (!known[c.cert] && hit?.PCGSNo) { known[c.cert] = { pcgsNo: String(hit.PCGSNo), grade: hit.Grade ?? null, name: hit.Name ?? null, on: today, from: 'pop cache' }; free++; }
  }

  const left = () => all.filter((c) => !known[c.cert]);
  const todo = left();
  const active = todo.filter((c) => c.status === 'Active').length;
  console.log(`PCGS NUMBERS FROM THE CERT  (reads the workbook; changes nothing)\n`);
  console.log(`${all.length} PCGS coins have no PCGS # in the workbook; ${all.length - todo.length} found already${free ? ` (${free} free from the pop cache)` : ''}; ${todo.length} to look up (${active} of them active).`);
  if (PLAN || !todo.length) { if (free) fs.writeFileSync(file, JSON.stringify(known, null, 1)); return report(all, known); }

  const token = process.env.PCGS_API_TOKEN;
  if (!token) throw new Error('PCGS_API_TOKEN missing from engine/.env');
  let calls = 0, stop = null;
  // Active coins first: they matter for today's pricing; then the old-LLC sales.
  for (const c of todo.sort((a, b) => Number(b.status === 'Active') - Number(a.status === 'Active')).slice(0, MAX)) {
    calls++;
    const res = await fetch(`${API}/GetCoinFactsByCertNo/${c.cert}`, { headers: { Authorization: `bearer ${token}`, Accept: 'application/json' } });
    if (res.status === 429) { stop = 'PCGS daily limit reached: run again tomorrow.'; break; }
    if (res.status === 401) { stop = 'PCGS refused the token (401): it may have expired. New token at pcgs.com/publicapi, into engine/.env.'; break; }
    if (!res.ok) { console.log(`  ${c.cert}: PCGS error ${res.status}, will retry next run`); continue; }
    const b = await res.json();
    known[c.cert] = b?.IsValidRequest && b.PCGSNo
      ? { pcgsNo: String(b.PCGSNo), grade: b.Grade ?? null, name: b.Name ?? null, on: today }
      : { none: true, on: today };
    if (calls % 10 === 0) fs.writeFileSync(file, JSON.stringify(known, null, 1));
  }
  fs.writeFileSync(file, JSON.stringify(known, null, 1));
  console.log(`${calls} PCGS call(s) this run.${stop ? `  ! ${stop}` : ''}`);
  report(all, known);
}

const statusFile = () => path.join(settings.analytics, 'CDN', 'pcgs-numbers-status.json');

/**
 * --reminder (a Claude Code SessionStart hook): one line of context while lookups are left, nothing once done.
 * Reads only the small status file every run writes, so starting a session never opens the workbook.
 */
function reminder() {
  if (!fs.existsSync(statusFile())) return;
  const s = JSON.parse(fs.readFileSync(statusFile(), 'utf8'));
  if (!s.left) return;
  const today = new Date().toLocaleDateString('en-CA');
  const text = `REMINDER for Tony (PCGS lookups for old-LLC coins): ${s.left} of ${s.total} coins still need their PCGS # from the cert `
    + `(about ${Math.ceil(s.left / MAX)} more day(s) at ${MAX}/day). ${!s.lastRun ? 'No batch has run yet.' : `Last batch ran ${s.lastRun}${s.lastRun === today ? ' (today: done for today)' : ''}.`} `
    + `Remind Tony at the start of your first reply to double-click scripts\\Extras\\Fill-PCGS-Numbers (or ask Claude to run today's batch), unless it already ran today.`;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } }));
}

function report(all, known) {
  const rest = all.filter((c) => !known[c.cert]).length;
  const none = all.filter((c) => known[c.cert]?.none);
  const prev = fs.existsSync(statusFile()) ? JSON.parse(fs.readFileSync(statusFile(), 'utf8')) : {};
  fs.writeFileSync(statusFile(), JSON.stringify({ total: all.length, left: rest, lastRun: PLAN ? prev.lastRun ?? null : new Date().toLocaleDateString('en-CA') }, null, 1));
  console.log(rest ? `\n${rest} left: about ${Math.ceil(rest / MAX)} more day(s) at ${MAX} a day. Run again tomorrow.`
    : '\nAll done: every PCGS coin has its PCGS #. The next price refresh (Refresh-Prices) prices them.');
  if (none.length) console.log(`${none.length} cert(s) PCGS doesn't know (a typo in the inventoryID, or not a PCGS cert): ${none.slice(0, 10).map((c) => `${c.sheet === 'inventory' ? '' : 'old '}${c.id}`).join(', ')}${none.length > 10 ? ' …' : ''}`);
  console.log(`${PLAN ? 'Answers are kept in' : 'Saved'}: ${numbersFile()}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (args.includes('--reminder')) { try { reminder(); } catch { /* a reminder never blocks a session */ } }
  else main().catch((e) => { console.error(e.message); process.exit(1); });
}
