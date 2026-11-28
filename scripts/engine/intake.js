/**
 * New-purchase intake (0_New-Purchases): run after the purchases are in the workbook (purchases tab, copied to
 * inventory / invBullion) and the Zoho PO or invoice is saved. It changes NOTHING in the workbook. It:
 *
 *   1. DEAL #s: lists recent rows (purchases, sales of a trade, inflows, outflows) without a deal #, with the number
 *      to type (the Zoho PO/INV, found by cert or by person + date + amount), plus recent deals that don't balance yet
 *      (usually the outflow or inflow isn't entered) and recent Zoho records no row uses.
 *   2. PRICES WHEN BOUGHT: once per coin (retried until the service answers), saves CDN CPG / Grey / Blue Book (plain and CAC rows) and the PCGS price
 *      guide (PCGS coins, by cert) into Analytics/Intake/intake.json + .csv. A coin's record is never overwritten:
 *      it is the value on (or soon after) the day it was bought. CDN has no price history, so a coin entered late
 *      gets the value of the day it was first seen; `cdnDaysLate` / `pcgsDaysLate` say how late.
 *   3. CHECKS: the row against the PCGS cert (grade, PCGS #), grading company / CAC vs the name, a missing PCGS #,
 *      consign vs cost, and odd items that the later steps handle differently (ingots, ancients, world coins,
 *      coin sizes photo prep doesn't know, series the alt-text table doesn't cover).
 *
 *   node intake.js               last 14 days (checks + deal #s); prices for anything bought in the last 61 days
 *   node intake.js --days 30     look further back
 *   node intake.js --plan        no CDN / PCGS calls, nothing saved
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { execFileSync } from 'node:child_process';
import XLSX from 'xlsx';
import { settings, ENGINE } from './settings.js';
import { readWorkbookSheets, gradeOf, pcgsOf, companyOf, certKey, denominationOf, categoryOf } from './workbook.js';
import { lookupDesign } from './coin-designs.js';
import { loadInputs, namesToWatch, ymd } from './deal-numbers.js';
import { checkDeals } from './check-deals.js';
import { cdnClient } from './cdn.js';

const args = process.argv.slice(2);
const PLAN = args.includes('--plan');
const DAYS = Number(args[args.indexOf('--days') + 1]) || 14;
const PRICE_DAYS = Math.max(61, DAYS);
const DAY = 864e5;
const now = new Date();
const todayNum = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / DAY;
const today = ymd(todayNum);

const excelDay = (v) => (typeof v === 'number' && v > 20000 ? Math.round(v) - 25569 : v instanceof Date ? Math.round(v.getTime() / DAY) : null);
const money = (v) => (v === '' || v == null ? null : Number(String(v).replace(/[$,]/g, '')) || 0);
const $ = (v) => (v == null ? '' : '$' + Number(v).toLocaleString('en-US', { maximumFractionDigits: 2 }));
const str = (v) => String(v ?? '').trim();

// ---------------------------------------------------------------------------
// The workbook (read-only copy)
// ---------------------------------------------------------------------------
const wb = readWorkbookSheets(['purchases', 'inventory', 'invBullion']);
const sheet = (n) => XLSX.utils.sheet_to_json(wb.Sheets[n], { defval: null }).map((r) => ({ ...r, _row: r.__rowNum__ + 1 }));
const invIds = new Set(sheet('inventory').map((r) => certKey(r.inventoryID)));
const bullionIds = new Set(sheet('invBullion').map((r) => certKey(r.inventoryID)));
const invType = new Map(sheet('inventory').map((r) => [certKey(r.inventoryID), str(r.Type)]));

const purchases = sheet('purchases').filter((r) => r.inventoryID != null && excelDay(r.purchaseDate) != null && !/^y/i.test(str(r.Transfer)))
  .map((r) => {
    const id = str(r.inventoryID), key = certKey(r.inventoryID), d = excelDay(r.purchaseDate);
    const company = companyOf(r['Grading Co']);
    const cac = /^y/i.test(str(r.CAC));
    const grade = gradeOf(r.itemDescription, { cac, company });
    const { popNumber, catalogNumber } = pcgsOf(r['PCGS Num'], grade);
    return {
      row: r._row, id, key, day: d, date: ymd(d), description: str(r.itemDescription), coinType: str(r.coinType), company, cac, grade,
      gradeNumber: Number((/^[A-Za-z]{1,3}\s?(\d{1,2})/.exec(grade) || [])[1]) || null,
      pcgsRaw: str(r['PCGS Num']), catalogNumber, designationNumber: popNumber !== catalogNumber ? popNumber : null,
      frNumber: (/\bFr\.?\s*-?(\d+[A-Z]?)\b/i.exec(str(r.itemDescription)) || [])[1] ?? null,
      cost: money(r.purchaseAmount), list: money(r.listPrice), consign: /^y/i.test(str(r.Consign)), dealID: str(r.dealID),
      sheet: invIds.has(key) ? 'inventory' : bullionIds.has(key) ? 'invBullion' : null, type: invType.get(key) ?? '',
    };
  });
const recent = purchases.filter((p) => p.day >= todayNum - DAYS);
const priceWindow = purchases.filter((p) => p.day >= todayNum - PRICE_DAYS);

console.log(`NEW PURCHASES  (reads the workbook; changes nothing)  ${today}`);
console.log(`${recent.length} purchase row(s) in the last ${DAYS} days.\n`);

// ---------------------------------------------------------------------------
// 1. Deal numbers
// ---------------------------------------------------------------------------
{
  const { sheets, zohoDocs } = loadInputs();
  const res = checkDeals({ sheets, zohoDocs, today: todayNum });
  const since = todayNum - DAYS;
  const label = (r) => `${r.sheet} row ${r.row}`.padEnd(19);
  const missing = res.missing.filter(({ r }) => (r.day ?? 0) >= since).sort((a, b) => a.r.day - b.r.day || a.r.row - b.r.row);
  console.log(`1. DEAL #s TO TYPE (${missing.length})`);
  if (!missing.length) console.log('  none: every recent row has its deal #');
  for (const { r, number, why } of missing) {
    console.log(`  ${label(r)} ${ymd(r.day)}  ${str(r.who).padEnd(26).slice(0, 26)} ${$(money(r.amount)).padStart(11)}  ->  ${(number || '?').padEnd(12)} ${why}`);
  }
  const consign = res.consignWaiting.filter((r) => r.sold || (r.day ?? 0) >= since);
  if (consign.length) {
    console.log(`\n  Consignments (${consign.length}): no deal # until sold. When one sells, make the consignor's PO in Zoho; its number goes on`);
    console.log('  the purchases row and the payout (outflows).');
    for (const r of consign) console.log(`  ${label(r)} ${ymd(r.day)}  ${str(r.who).padEnd(26).slice(0, 26)} ${String(r.id).padEnd(12)} ${r.sold ? 'SOLD: make the PO now' : 'unsold: leave blank'}`);
  }
  const waiting = res.ebayWaiting.filter((r) => (r.day ?? 0) >= since);
  if (waiting.length) {
    console.log(`\n  eBay sales waiting for their payout (${waiting.length}): leave the deal # blank. When eBay's payout is in`);
    console.log('  inflows, the next run gives the payout and its sales one EB-YYMMDD number (the payout date).');
    for (const r of waiting) console.log(`  ${label(r)} ${ymd(r.day)}  ${str(r.who).padEnd(26).slice(0, 26)} ${$(money(r.amount)).padStart(11)}`);
  }
  const open = res.open.filter((d) => (d.day ?? 0) >= since);
  if (open.length) {
    console.log(`\n  Recent deals that don't balance yet (${open.length}):`);
    for (const d of open) {
      const hint = d.off < 0 ? 'you owe this: is the OUTFLOW (payment to them) entered, with this deal #?' : 'owed to you: is the INFLOW (their payment) entered, with this deal #?';
      console.log(`  ${d.id.padEnd(12)} ${ymd(d.day)}  ${str(d.who).padEnd(26).slice(0, 26)} ${((d.off > 0 ? '+' : '') + $(d.off)).padStart(11)}  ${hint}`);
    }
  }
  const unused = res.unused.filter((z) => z.date >= ymd(since));
  if (unused.length) {
    console.log(`\n  Recent Zoho records no workbook row uses (${unused.length}): enter the rows, or mark the record Declined/Void:`);
    for (const z of unused) console.log(`  ${z.number.padEnd(12)} ${z.date}  ${str(z.customer_name).padEnd(26).slice(0, 26)} ${$(money(z.total)).padStart(11)}`);
  }
  if (res.nextToday) console.log(`\n  A deal with no Zoho record (paper slip) takes the next free number: ${res.nextToday}`);

  // Names typed differently than before: one spelling per person keeps the deal check and the analytics right.
  const watch = namesToWatch(sheets, since);
  console.log(`\n  NAMES TO WATCH (${watch.length})${watch.length ? '' : ': none, every recent name is typed as before or is new'}`);
  for (const w of watch) {
    const where = w.rows.map((x) => `${x.sheet} ${x.row}`).join(', ');
    const before = w.others.slice(0, 3).map((o) => `"${o.name}" (${o.count}x)`).join(', ');
    console.log(w.kind === 'spelling'
      ? `  "${w.name}"  (${where})\n      typed before as ${before}: use the same spelling`
      : `  "${w.name}"  (${where})\n      close to ${before}: a typo? If it's someone else, ignore this (or tell Claude they're different)`);
  }
}

// ---------------------------------------------------------------------------
// 2. Prices when bought
// ---------------------------------------------------------------------------
const intakeDir = path.join(settings.analytics, 'Intake');
const intakeFile = path.join(intakeDir, 'intake.json');
const intake = fs.existsSync(intakeFile) ? JSON.parse(fs.readFileSync(intakeFile, 'utf8')) : {};
const pcgsToken = process.env.PCGS_API_TOKEN;
let pcgsRefused = false, pcgsCalls = 0, cdnRefused = false;

/** The PCGS cert: its PCGS #, grade and price guide. null = not found; throws on a refused token. */
async function pcgsCert(cert) {
  pcgsCalls++;
  const res = await fetch(`https://api.pcgs.com/publicapi/coindetail/GetCoinFactsByCertNo/${cert}`, { headers: { Authorization: `bearer ${pcgsToken}`, Accept: 'application/json' } });
  if (res.status === 401) throw Object.assign(new Error('PCGS token refused'), { refused: true });
  if (res.status === 429) throw Object.assign(new Error('PCGS daily limit reached'), { refused: true });
  if (!res.ok) return null;
  const b = await res.json();
  if (!b?.IsValidRequest) return null;
  return { pcgsNo: b.PCGSNo ?? null, grade: b.Grade ?? null, name: b.Name ?? null, guide: money(b.PriceGuideValue) || null };
}

const cdn = cdnClient({ today });
// A CAC coin is valued on CDN's CAC row (its CPG = the CAC price guide); others on the plain row. Follows the CAC column,
// so records saved before this rule read right too.
const cdnUse = (r) => (r.cdn ? (r.cac && r.cdn.cac ? r.cdn.cac : r.cdn.plain ?? r.cdn.cac) : null);
for (const r of Object.values(intake)) if (r.cdn) r.cdn.useCac = Boolean(r.cac && r.cdn.cac);
const toPrice = priceWindow.filter((p) => p.sheet !== 'invBullion' || p.catalogNumber);
let added = 0, pcgsFilled = 0;
const checks = new Map();                         // id -> [notes from the PCGS cert]
for (const p of toPrice) {
  const rec = intake[p.id];
  const wantCdn = !rec || (!rec.cdn && /refused|error/i.test(rec.cdnNote ?? ''));   // retried until CDN answers
  const wantPcgs = p.company === 'PCGS' && /^\d{6,9}$/.test(p.key) && (!rec || /refused|limit|error/i.test(rec.pcgsNote ?? ''));
  if (PLAN || (!wantCdn && !wantPcgs)) continue;
  const r = rec ?? {
    id: p.id, purchaseDate: p.date, firstSeen: today, description: p.description, coinType: p.coinType,
    company: p.company, grade: p.grade, cac: p.cac, cost: p.cost, list: p.list, consign: p.consign, dealID: p.dealID || null,
  };
  if (wantCdn && cdnRefused) r.cdnNote = 'CDN refused the keys';
  else if (wantCdn) {
    try {
      const c = await cdn.price({ ...p, isCac: p.cac });
      r.cdn = c && c.plain || c?.cac ? c : null;
      r.cdnOn = today; r.cdnDaysLate = todayNum - p.day;
      r.cdnNote = r.cdn ? null : c?.note ?? (p.gradeNumber ? (p.catalogNumber || p.frNumber ? 'CDN has no price' : 'no PCGS #') : 'no grade');
    } catch (e) {
      r.cdn = null;
      if (/CDN (401|403)|refused/.test(e.message)) { cdnRefused = true; r.cdnNote = 'CDN refused the keys'; } else r.cdnNote = `CDN error: ${e.message}`;
    }
  }
  if (wantPcgs && !pcgsRefused) {
    try {
      const c = await pcgsCert(p.key);
      r.pcgs = c; r.pcgsNote = c ? null : 'PCGS has no such cert'; r.pcgsOn = today; r.pcgsDaysLate = todayNum - p.day;
      if (rec && c) pcgsFilled++;
      const notes = [];
      if (!c) notes.push('PCGS has no such cert #: check the inventoryID');
      else {
        const typed = [p.designationNumber, p.catalogNumber].filter(Boolean).map(Number);
        if (c.pcgsNo && typed.length && !typed.includes(Number(c.pcgsNo))) notes.push(`PCGS # typed ${p.pcgsRaw}, the cert says ${c.pcgsNo}`);
        if (c.pcgsNo && !typed.length) notes.push(`no PCGS # typed; the cert says ${c.pcgsNo}`);
        const gNum = Number((/(\d{1,2})/.exec(c.grade ?? '') || [])[1]) || null;
        if (gNum && p.gradeNumber && gNum !== p.gradeNumber) notes.push(`grade typed ${p.grade}, the cert says ${c.grade}`);
      }
      if (notes.length) checks.set(p.id, notes);
    } catch (e) {
      if (e.refused) { pcgsRefused = e.message; r.pcgsNote = 'PCGS token refused'; } else r.pcgsNote = `PCGS error: ${e.message}`;
    }
  } else if (wantPcgs) r.pcgsNote = 'PCGS token refused';
  if (!rec) { intake[p.id] = r; if (r.cdn || r.pcgs) added++; }
}
if (!PLAN) {
  cdn.save();
  fs.mkdirSync(intakeDir, { recursive: true });
  fs.writeFileSync(intakeFile, JSON.stringify(intake, null, 1));
  const cols = ['id', 'purchaseDate', 'cdnOn', 'cdnDaysLate', 'description', 'company', 'grade', 'cac', 'consign', 'cost', 'list', 'dealID',
    'cpg', 'grey', 'blueBook', 'cacRowUsed', 'cpgPlain', 'greyPlain', 'cpgCac', 'greyCac', 'cdnNote', 'pcgsOn', 'pcgsDaysLate', 'pcgsGuide', 'cacGuide', 'pcgsNo', 'pcgsGrade', 'pcgsNote'];
  const flat = (r) => {
    const use = cdnUse(r);
    return { ...r, cpg: use?.cpg, grey: use?.grey, blueBook: use?.blueBook, cacRowUsed: r.cdn?.useCac ?? null,
      cpgPlain: r.cdn?.plain?.cpg, greyPlain: r.cdn?.plain?.grey, cpgCac: r.cdn?.cac?.cpg, greyCac: r.cdn?.cac?.grey,
      pcgsGuide: r.pcgs?.guide, cacGuide: r.cac ? r.cdn?.cac?.cpg : null, pcgsNo: r.pcgs?.pcgsNo, pcgsGrade: r.pcgs?.grade };
  };
  const cell = (v) => (v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  const rows = Object.values(intake).sort((a, b) => (a.purchaseDate < b.purchaseDate ? -1 : 1)).map(flat);
  fs.writeFileSync(path.join(intakeDir, 'intake.csv'), '﻿' + [cols.join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\r\n'));
}

console.log(`\n2. PRICES WHEN BOUGHT  (Grey / Blue Book are CDN wholesale: internal only)`);
if (PLAN) console.log(`  --plan: ${toPrice.filter((p) => !intake[p.id]).length} coin(s) would be priced; nothing asked or saved.`);
else console.log(`  ${added} coin(s) priced${pcgsFilled ? `, PCGS guide added to ${pcgsFilled} saved earlier` : ''}  (${cdn.calls()} CDN call(s), ${pcgsCalls} PCGS call(s))  ->  ${path.join(intakeDir, 'intake.csv')}`);
if (cdnRefused) console.log('  ! CDN refused the API keys (403 on every call): no CPG / Grey this run. Check greysheet.com/cdni/apicredentials'
  + ' (new keys go in engine/.env as CDN_API_KEY / CDN_API_TOKEN); the next run retries these coins.');
if (pcgsRefused) console.log(`  ! ${pcgsRefused}: no PCGS price guide or cert check this run. Get a new token at pcgs.com/publicapi and put it in`
  + ` engine/.env (PCGS_API_TOKEN); the next run fills the PCGS guide in for these coins.`);
for (const p of recent) {
  const r = intake[p.id]; if (!r) continue;
  const use = cdnUse(r);
  const vals = use ? `CPG ${$(use.cpg) || '-'}  Grey ${$(use.grey) || '-'}${r.cdn.useCac ? ' (CAC row = CAC guide)' : ''}` : r.cdnNote;
  const pcgs = r.pcgs?.guide ? `  PCGS guide ${$(r.pcgs.guide)}` : '';
  console.log(`  ${p.id.padEnd(12)} ${p.description.slice(0, 44).padEnd(44)} cost ${$(p.cost).padStart(8)}  ${vals}${pcgs}`);
}

// ---------------------------------------------------------------------------
// 3. Checks and odd items
// ---------------------------------------------------------------------------
/** Coin size (mm) and medal turn, from photo prep's own tables (Prep-Photos.ps1), so the answer is the one it'll use. */
function photoPrepView(names) {
  if (!names.length || process.platform !== 'win32') return names.map(() => null);
  const src = fs.readFileSync(path.join(ENGINE, 'Prep-Photos.ps1'), 'utf8');
  const fn = (name) => (new RegExp(`function ${name}[\\s\\S]*?\\n\\}\\r?\\n`).exec(src) || [''])[0];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'intake-'));
  const list = path.join(tmp, 'names.txt'), ps1 = path.join(tmp, 'sizes.ps1');
  fs.writeFileSync(list, names.join('\n'), 'utf8');
  fs.writeFileSync(ps1, `${fn('Get-CoinMM')}\n${fn('Test-MedalTurn')}\nforeach ($n in (Get-Content -LiteralPath $args[0] -Encoding UTF8)) { "$(Get-CoinMM $n)|$(Test-MedalTurn $n)" }\n`);
  try {
    return execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, list], { encoding: 'utf8' })
      .trim().split(/\r?\n/).map((l) => { const [mm, medal] = l.split('|'); return { mm: Number(mm) || 0, medal: /true/i.test(medal) }; });
  } catch { return names.map(() => null); } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

const view = photoPrepView(recent.map((p) => p.description));
console.log(`\n3. CHECKS AND ODD ITEMS`);
let anyFlag = false;
recent.forEach((p, i) => {
  const notes = [...(checks.get(p.id) ?? [])];
  const forSite = p.sheet !== 'invBullion';
  if (!p.sheet) notes.push('not on the inventory or invBullion sheet yet (step 2)');
  const named = (/\b(PCGS|NGC|CACG|ANACS|ICG)\b/.exec(p.description) || [])[1];
  if (named && p.company !== 'Ungraded' && named !== p.company) notes.push(`Grading Co says ${p.company}, the name says ${named}`);
  if (p.cac !== /\bCAC\b/.test(p.description)) notes.push(p.cac ? 'CAC = Y but the name has no "CAC"' : 'the name says CAC but the CAC column isn\'t Y');
  if (['PCGS', 'NGC'].includes(p.company) && !p.catalogNumber && !/^n\/?a$/i.test(p.pcgsRaw)) notes.push('no PCGS # (CDN prices, pops and the listing need it)');
  if (p.consign && p.cost > 0) notes.push(`Consign = Y but it has a cost (${$(p.cost)})`);
  if (!p.consign && !p.cost) notes.push('no cost and Consign isn\'t Y');
  if (forSite && !p.list) notes.push('no listPrice yet');
  if (forSite) {
    const denomination = denominationOf(p.description);
    const kind = categoryOf({ description: p.description, denomination, type: p.type || p.coinType }) === 'Vintage Ingot' ? 'ingot'
      : /ancient/i.test(p.type || p.coinType) || /\b(BC|AD)\s?\d/.test(p.description) ? 'ancient' : '';
    if (kind === 'ingot') notes.push('INGOT: no slab, so photo prep frames it with a margin (2 or 4 photos); no CDN price; eBay skips package size');
    if (kind === 'ancient') notes.push('ANCIENT: NGC Ancients grade (strike/surface); check the caption and alt text by hand');
    const v = view[i];
    if (v && v.medal) notes.push('world coin: photo prep turns the reverse medal-style');
    if (v && !v.mm && kind !== 'ingot') notes.push('photo prep doesn\'t know this coin\'s size: it will ask for 3 clicks (or tell Claude the diameter)');
    if (!kind && !lookupDesign(p.description, denomination)) notes.push('NEW TYPE for the alt-text table: the listing\'s alt text stays blank until Claude adds the series');
  }
  const r = intake[p.id];
  if (r && !r.cdn && r.cdnNote && !/ingot/i.test(notes.join(' '))) notes.push(`no CDN value (${r.cdnNote})`);
  if (!notes.length) return;
  anyFlag = true;
  console.log(`  ${p.id.padEnd(12)} purchases row ${p.row}  ${p.description.slice(0, 60)}`);
  for (const n of notes) console.log(`      - ${n}`);
});
if (!anyFlag) console.log('  nothing to flag');
