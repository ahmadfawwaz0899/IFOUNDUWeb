/**
 * Accuracy test for the AI matchmaking model (FYP1 report, Section 3.6).
 *
 * Runs every owner photo in eval/owner through the same two steps the Scan page uses
 * (analyzePhoto, then matchLostPhoto against up to 12 found items) and works out
 * top-1/top-3 accuracy, precision, recall, F1, false match rate, category accuracy
 * and response time. See eval/README.md for how to name the photos.
 *
 *   npm run eval:matching                     # full run
 *   npm run eval:matching -- --limit 5        # first 5 owner photos only
 *   npm run eval:matching -- --delay 6000     # wait 6 s between AI calls (free tier)
 *   npm run eval:matching -- --dry-run        # no AI calls, checks the set-up and maths
 */
import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import type { Part } from "@google/genai";
import {
  AiError,
  analyzePhoto,
  isAiConfigured,
  matchLostPhoto,
  MAX_MATCH_CANDIDATES,
  MIN_MATCH_SCORE,
  type MatchCandidate,
  type MatchResult,
  type PhotoAnalysis,
} from "@/lib/ai";
import { categories, type CategoryId } from "@/lib/categories";

/* ------------------------------------------------------------------ */
/* Options                                                             */
/* ------------------------------------------------------------------ */

function option(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
}
const DIR = path.resolve(option("dir") ?? "eval");
const DELAY_MS = Number(option("delay") ?? 4000);
const LIMIT = option("limit") ? Number(option("limit")) : Infinity;
const DRY_RUN = process.argv.includes("--dry-run");
const THRESHOLDS = [MIN_MATCH_SCORE, 50, 60, 70];
const IMAGE_EXT = new Set([".jpg", ".jpeg", ".png", ".webp"]);

/* ------------------------------------------------------------------ */
/* Photos                                                              */
/* ------------------------------------------------------------------ */

type Photo = { id: string; category: CategoryId; file: string };

// Longest ids first so "id-card-01" is read as id-card, not as an unknown "id".
const CATEGORY_IDS = categories.map((c) => c.id).sort((a, b) => b.length - a.length);

function categoryOf(id: string): CategoryId | null {
  return CATEGORY_IDS.find((c) => id === c || id.startsWith(`${c}-`)) ?? null;
}

async function listPhotos(folder: string): Promise<Photo[]> {
  const dir = path.join(DIR, folder);
  const names = await fs.readdir(dir).catch(() => {
    throw new Error(`Missing folder ${dir}. See eval/README.md.`);
  });
  const photos: Photo[] = [];
  for (const name of names.sort()) {
    const ext = path.extname(name).toLowerCase();
    if (!IMAGE_EXT.has(ext)) continue;
    const id = path.basename(name, path.extname(name)).toLowerCase();
    const category = categoryOf(id);
    if (!category) {
      console.warn(`  skipped ${folder}/${name}: name must start with one of ${CATEGORY_IDS.join(", ")}`);
      continue;
    }
    photos.push({ id, category, file: path.join(dir, name) });
  }
  return photos;
}

/** Same treatment as the app: longest side 1280 px, JPEG quality 82, EXIF rotation applied. */
async function loadJpeg(file: string): Promise<Buffer> {
  return sharp(file).rotate().resize(1280, 1280, { fit: "inside", withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer();
}
const toDataUrl = (jpeg: Buffer) => `data:image/jpeg;base64,${jpeg.toString("base64")}`;
const toPart = (jpeg: Buffer): Part => ({ inlineData: { mimeType: "image/jpeg", data: jpeg.toString("base64") } });

/* ------------------------------------------------------------------ */
/* AI calls (real, or fake for --dry-run)                              */
/* ------------------------------------------------------------------ */

let sleptMs = 0; // time spent waiting between calls, left out of response times
const sleep = (ms: number) => {
  sleptMs += ms;
  return new Promise((r) => setTimeout(r, ms));
};

/** Waits and retries when the free tier is busy or rate-limited. */
async function withRetry<T>(label: string, fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      const result = await fn();
      if (!DRY_RUN) await sleep(DELAY_MS);
      return result;
    } catch (err) {
      const busy = err instanceof AiError && /limit|busy/i.test(err.message);
      if (!busy || attempt === 4) throw err;
      const wait = 30_000 * attempt;
      console.warn(`  ${label}: ${err.message} Waiting ${wait / 1000} s…`);
      await sleep(wait);
    }
  }
}

// Dry run: pretends the AI is right about 3 in 4 times, so the maths and file output can be checked.
const hash = (s: string) => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
const fakeAnalyze = (p: Photo): PhotoAnalysis => ({
  is_item: true,
  title: p.id,
  category: hash(p.id) % 4 === 0 ? "other" : p.category,
  description: `Test item ${p.id}`,
  suggested_question: "",
  is_sensitive: false,
});
const fakeMatch = (ownerId: string, cands: MatchCandidate[]): MatchResult => ({
  matches: cands
    .map((c) => ({ item_id: c.id, score: c.id === ownerId ? (hash(ownerId) % 4 ? 85 : 35) : hash(ownerId + c.id) % 70, reason: "dry run" }))
    .filter((m) => m.score >= MIN_MATCH_SCORE)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5),
});

const analyze = (p: Photo, jpeg: Buffer) =>
  DRY_RUN ? Promise.resolve(fakeAnalyze(p)) : withRetry(p.id, () => analyzePhoto(toDataUrl(jpeg)));

/* ------------------------------------------------------------------ */
/* Found items: described once by the AI (like the report form), cached */
/* ------------------------------------------------------------------ */

type FoundItem = { photo: Photo; jpeg: Buffer; analysis: PhotoAnalysis; candidate: MatchCandidate };

async function prepareFound(photos: Photo[]): Promise<FoundItem[]> {
  const cacheDir = path.join(DIR, ".cache");
  await fs.mkdir(cacheDir, { recursive: true });
  const items: FoundItem[] = [];
  for (const [i, photo] of photos.entries()) {
    const jpeg = await loadJpeg(photo.file);
    const stat = await fs.stat(photo.file);
    const cacheFile = path.join(cacheDir, `found-${photo.id}.json`);
    const key = `${stat.size}-${stat.mtimeMs}`;
    let analysis: PhotoAnalysis | null = null;
    if (!DRY_RUN) {
      const cached = await fs.readFile(cacheFile, "utf8").then(JSON.parse).catch(() => null);
      if (cached?.key === key) analysis = cached.analysis;
    }
    if (!analysis) {
      process.stdout.write(`  describing found ${i + 1}/${photos.length}: ${photo.id}\n`);
      analysis = await analyze(photo, jpeg);
      if (!DRY_RUN) await fs.writeFile(cacheFile, JSON.stringify({ key, analysis }, null, 2));
    }
    items.push({
      photo,
      jpeg,
      analysis,
      // The finder checks the AI's suggestions, so the category is the true one.
      candidate: {
        id: photo.id,
        title: analysis.title,
        category: photo.category,
        description: analysis.description,
        location_name: "Campus",
        happened_at: new Date().toISOString(),
        photo_path: photo.id,
      },
    });
  }
  return items;
}

/** Same rule as the Scan page: same category first, topped up with others, at most 12. */
function pickCandidates(found: FoundItem[], category: string): MatchCandidate[] {
  const same = found.filter((f) => f.candidate.category === category);
  const others = found.filter((f) => f.candidate.category !== category);
  return [...same, ...others].slice(0, MAX_MATCH_CANDIDATES).map((f) => f.candidate);
}

/* ------------------------------------------------------------------ */
/* Run                                                                 */
/* ------------------------------------------------------------------ */

type QueryResult = {
  id: string;
  category: CategoryId;
  predictedCategory: string | null;
  isItem: boolean;
  hasMatch: boolean; // a found photo with the same id exists
  inCandidates: boolean; // ...and it was among the items compared
  candidates: number;
  results: { id: string; score: number; reason: string }[];
  seconds: number;
  error?: string;
};

async function runQueries(owners: Photo[], found: FoundItem[]): Promise<QueryResult[]> {
  const foundIds = new Set(found.map((f) => f.photo.id));
  const jpegById = new Map(found.map((f) => [f.photo.id, f.jpeg]));
  const loadPhoto = async (c: MatchCandidate) => {
    const jpeg = jpegById.get(c.id);
    return jpeg ? toPart(jpeg) : null;
  };

  const out: QueryResult[] = [];
  for (const [i, owner] of owners.entries()) {
    process.stdout.write(`  matching owner ${i + 1}/${owners.length}: ${owner.id} … `);
    const base = { id: owner.id, category: owner.category, hasMatch: foundIds.has(owner.id) };
    const started = performance.now();
    const sleptBefore = sleptMs;
    const elapsed = () => (performance.now() - started - (sleptMs - sleptBefore)) / 1000;
    try {
      const jpeg = await loadJpeg(owner.file);
      const what = await analyze(owner, jpeg);
      if (!what.is_item) {
        out.push({ ...base, predictedCategory: null, isItem: false, inCandidates: false, candidates: 0, results: [], seconds: elapsed() });
        console.log("AI saw no item");
        continue;
      }
      const cands = pickCandidates(found, what.category);
      const result = DRY_RUN
        ? fakeMatch(owner.id, cands)
        : await withRetry(owner.id, () => matchLostPhoto(toDataUrl(jpeg), cands, loadPhoto));
      const seconds = elapsed();
      const results = result.matches.map((m) => ({ id: m.item_id, score: m.score, reason: m.reason }));
      out.push({ ...base, predictedCategory: what.category, isItem: true, inCandidates: cands.some((c) => c.id === owner.id), candidates: cands.length, results, seconds });
      console.log(results.length ? `${results[0].id} (${results[0].score})${results[0].id === owner.id ? " ✓" : ""}` : "no match");
    } catch (err) {
      out.push({ ...base, predictedCategory: null, isItem: false, inCandidates: false, candidates: 0, results: [], seconds: 0, error: err instanceof Error ? err.message : String(err) });
      console.log(`error: ${err instanceof Error ? err.message : err}`);
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Metrics                                                             */
/* ------------------------------------------------------------------ */

const pct = (n: number, d: number) => (d === 0 ? null : (100 * n) / d);
const fmt = (v: number | null, suffix = "%") => (v === null ? "n/a" : `${v.toFixed(1)}${suffix}`);

function metrics(queries: QueryResult[], threshold: number) {
  const done = queries.filter((q) => !q.error);
  const positives = done.filter((q) => q.hasMatch);
  const negatives = done.filter((q) => !q.hasMatch);
  let tp = 0, fp = 0, fn = 0, top1 = 0, top3 = 0, falseMatch = 0;
  for (const q of done) {
    const kept = q.results.filter((r) => r.score >= threshold);
    const hit = kept.findIndex((r) => r.id === q.id);
    if (q.hasMatch) {
      if (hit === 0) top1++;
      if (hit >= 0 && hit < 3) top3++;
      if (hit >= 0) tp++;
      else fn++;
      fp += kept.filter((r) => r.id !== q.id).length;
    } else {
      if (kept.length) falseMatch++;
      fp += kept.length;
    }
  }
  const precision = pct(tp, tp + fp);
  const recall = pct(tp, tp + fn);
  const f1 = precision !== null && recall !== null && precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : null;
  return {
    threshold,
    positives: positives.length,
    negatives: negatives.length,
    tp, fp, fn,
    top1: pct(top1, positives.length),
    top3: pct(top3, positives.length),
    precision,
    recall,
    f1: f1 === null ? null : f1 / 100,
    falseMatchRate: pct(falseMatch, negatives.length),
  };
}

function categoryAccuracy(queries: QueryResult[], found: FoundItem[]) {
  const pairs = [
    ...queries.filter((q) => !q.error).map((q) => [q.category, q.predictedCategory] as const),
    ...found.map((f) => [f.photo.category, f.analysis.is_item ? f.analysis.category : null] as const),
  ];
  return { correct: pairs.filter(([a, b]) => a === b).length, total: pairs.length };
}

/* ------------------------------------------------------------------ */
/* Report                                                              */
/* ------------------------------------------------------------------ */

const csvCell = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;

async function main() {
  if (!DRY_RUN && !isAiConfigured()) throw new Error("GEMINI_API_KEY is missing from .env.local.");
  console.log(`IFoundU matchmaking accuracy test${DRY_RUN ? " (dry run, no AI calls)" : ""}\nPhotos from ${DIR}\n`);

  const foundPhotos = await listPhotos("found");
  const ownerPhotos = (await listPhotos("owner")).slice(0, LIMIT);
  if (!foundPhotos.length || !ownerPhotos.length) throw new Error("Put photos in eval/found and eval/owner first. See eval/README.md.");
  const foundIds = new Set(foundPhotos.map((p) => p.id));
  const unpaired = ownerPhotos.filter((p) => !foundIds.has(p.id)).length;
  console.log(`${foundPhotos.length} found photos, ${ownerPhotos.length} owner photos (${ownerPhotos.length - unpaired} with a match, ${unpaired} without)\n`);

  console.log("Step 1: describing found items");
  const found = await prepareFound(foundPhotos);
  console.log("\nStep 2: matching owner photos");
  const queries = await runQueries(ownerPhotos, found);

  const sweep = THRESHOLDS.map((t) => metrics(queries, t));
  const atMin = sweep[0];
  const cat = categoryAccuracy(queries, found);
  const timed = queries.filter((q) => !q.error && q.isItem);
  const avgSeconds = timed.length ? timed.reduce((s, q) => s + q.seconds, 0) / timed.length : null;
  const errors = queries.filter((q) => q.error).length;
  const missedCandidates = queries.filter((q) => q.hasMatch && q.isItem && !q.inCandidates).length;

  const perCategory = categories
    .map((c) => {
      const qs = queries.filter((q) => q.category === c.id && q.hasMatch && !q.error);
      const hits = qs.filter((q) => q.results[0]?.id === q.id).length;
      return { category: c.label, queries: qs.length, top1: pct(hits, qs.length) };
    })
    .filter((r) => r.queries > 0);

  const table6: [string, string][] = [
    ["Number of test items / owner photos", `${foundPhotos.length} / ${ownerPhotos.length}`],
    ["Top-1 accuracy", fmt(atMin.top1)],
    ["Top-3 accuracy", fmt(atMin.top3)],
    [`Precision (threshold ${atMin.threshold})`, fmt(atMin.precision)],
    [`Recall (threshold ${atMin.threshold})`, fmt(atMin.recall)],
    ["F1 score", atMin.f1 === null ? "n/a" : atMin.f1.toFixed(2)],
    ["False match rate", fmt(atMin.falseMatchRate)],
    ["Category accuracy (auto-fill)", fmt(pct(cat.correct, cat.total))],
    ["Average response time", fmt(avgSeconds, " s")],
  ];

  console.log("\nResults (report Table 6)");
  console.table(Object.fromEntries(table6));
  console.log("Threshold sweep");
  console.table(sweep.map((m) => ({ threshold: m.threshold, "top-1": fmt(m.top1), "top-3": fmt(m.top3), precision: fmt(m.precision), recall: fmt(m.recall), F1: m.f1?.toFixed(2) ?? "n/a", "false match": fmt(m.falseMatchRate) })));
  if (missedCandidates) console.log(`Note: ${missedCandidates} owner photo(s) had a match that was not among the ${MAX_MATCH_CANDIDATES} items compared (wrong category guess, or too many found items).`);
  if (errors) console.log(`Note: ${errors} owner photo(s) failed with an error and are left out of the results. Re-run to retry them.`);

  // Save everything for the report.
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const outDir = path.join(DIR, "results", `${stamp}${DRY_RUN ? "-dry-run" : ""}`);
  await fs.mkdir(outDir, { recursive: true });
  await fs.writeFile(path.join(outDir, "results.json"), JSON.stringify({ dryRun: DRY_RUN, table6, sweep, categoryAccuracy: cat, perCategory, averageSeconds: avgSeconds, errors, missedCandidates, queries }, null, 2));
  await fs.writeFile(
    path.join(outDir, "queries.csv"),
    [
      ["owner_photo", "true_category", "ai_category", "has_match", "in_candidates", "rank_of_true_item", "top_result", "top_score", "top_reason", "seconds", "error"].join(","),
      ...queries.map((q) => {
        const rank = q.results.findIndex((r) => r.id === q.id);
        return [q.id, q.category, q.predictedCategory, q.hasMatch, q.inCandidates, rank >= 0 ? rank + 1 : "", q.results[0]?.id, q.results[0]?.score, q.results[0]?.reason, q.seconds.toFixed(1), q.error].map(csvCell).join(",");
      }),
    ].join("\n")
  );
  await fs.writeFile(
    path.join(outDir, "summary.md"),
    [
      `# Matchmaking accuracy test${DRY_RUN ? " (DRY RUN: fake AI, do not report these numbers)" : ""}`,
      "",
      `Run on ${new Date().toLocaleString()}. ${foundPhotos.length} found photos, ${ownerPhotos.length} owner photos (${unpaired} without a match).`,
      "",
      "## Table 6",
      "",
      "| Metric | Result |",
      "|---|---|",
      ...table6.map(([k, v]) => `| ${k} | ${v} |`),
      "",
      "## Threshold sweep",
      "",
      "| Threshold | Top-1 | Top-3 | Precision | Recall | F1 | False match rate |",
      "|---|---|---|---|---|---|---|",
      ...sweep.map((m) => `| ${m.threshold} | ${fmt(m.top1)} | ${fmt(m.top3)} | ${fmt(m.precision)} | ${fmt(m.recall)} | ${m.f1?.toFixed(2) ?? "n/a"} | ${fmt(m.falseMatchRate)} |`),
      "",
      "## Top-1 accuracy by category",
      "",
      "| Category | Owner photos | Top-1 |",
      "|---|---|---|",
      ...perCategory.map((r) => `| ${r.category} | ${r.queries} | ${fmt(r.top1)} |`),
      "",
      `Counts at threshold ${atMin.threshold}: TP ${atMin.tp}, FP ${atMin.fp}, FN ${atMin.fn}. Errors: ${errors}. Match not among compared items: ${missedCandidates}.`,
    ].join("\n")
  );
  console.log(`\nSaved to ${path.relative(process.cwd(), outDir)} (summary.md, queries.csv, results.json)`);
}

main().catch((err) => {
  console.error(`\n${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
