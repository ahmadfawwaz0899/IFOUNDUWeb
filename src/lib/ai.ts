import { ApiError, GoogleGenAI, type Part } from "@google/genai";
import { z } from "zod";
import { categories } from "@/lib/categories";
import { photoUrl } from "@/lib/items";

/*
 * IFoundU's AI features, powered by Google Gemini (server-side only).
 * The key lives in GEMINI_API_KEY (.env.local and Vercel) and never reaches the browser.
 *
 * Free-tier models are sometimes busy, so we try several in order: newest first,
 * falling back to the next one when a model is overloaded, rate-limited or too slow.
 * Override with GEMINI_MODELS="model-a,model-b".
 */

const MODELS = (process.env.GEMINI_MODELS || "gemini-3.8-flash,gemini-3.5-flash,gemini-3.1-flash-lite")
  .split(",")
  .map((m) => m.trim())
  .filter(Boolean);
const ATTEMPT_TIMEOUT_MS = 40_000;

/** Errors worth trying the next model for (busy, limited, missing or timed out). */
function shouldTryNextModel(err: unknown) {
  if (err instanceof ApiError) return [404, 408, 429, 500, 503, 504].includes(err.status);
  return err instanceof Error && /abort|timeout|timed out/i.test(`${err.name} ${err.message}`);
}

export const isAiConfigured = () => Boolean(process.env.GEMINI_API_KEY);

let client: GoogleGenAI | null = null;
function getClient() {
  client ??= new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  return client;
}

export class AiError extends Error {}

function friendlyError(err: unknown): AiError {
  if (err instanceof AiError) return err;
  if (err instanceof ApiError) {
    if (err.status === 429)
      return new AiError("The AI's free limit was reached for now. Please try again in a minute.");
    if (err.status === 401 || err.status === 403) return new AiError("The AI key is missing or invalid.");
    if (err.status === 400) return new AiError("The AI couldn't read that photo. Try a clearer one.");
    if (err.status === 404) return new AiError("The AI model isn't available. Check GEMINI_MODELS.");
    return new AiError("The AI service had a problem. Please try again.");
  }
  return new AiError("Something went wrong with the AI. Please try again.");
}

/** "data:image/jpeg;base64,AAAA…" -> image part for Gemini */
function imagePart(dataUrl: string): Part {
  const match = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(dataUrl);
  if (!match) throw new AiError("That doesn't look like a photo.");
  return { inlineData: { mimeType: match[1], data: match[2] } };
}

/** Download a found item's public photo so it can be sent to Gemini. */
async function remoteImagePart(url: string): Promise<Part | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return null;
    const mimeType = res.headers.get("content-type") ?? "image/jpeg";
    const data = Buffer.from(await res.arrayBuffer()).toString("base64");
    return { inlineData: { mimeType, data } };
  } catch {
    return null; // skip a photo we can't load rather than failing the whole search
  }
}

/** Ask Gemini for JSON matching `schema`, then check it really does. */
async function askForJson<T extends z.ZodType>(
  schema: T,
  system: string,
  parts: Part[]
): Promise<z.infer<T>> {
  let lastError: unknown = null;
  for (const model of MODELS) {
    try {
      const response = await getClient().models.generateContent({
        model,
        contents: [{ role: "user", parts }],
        config: {
          systemInstruction: system,
          responseMimeType: "application/json",
          responseJsonSchema: z.toJSONSchema(schema),
          temperature: 0.2, // steady, factual answers
          httpOptions: { timeout: ATTEMPT_TIMEOUT_MS },
        },
      });
      const parsed = schema.safeParse(JSON.parse(response.text ?? ""));
      if (!parsed.success) throw new AiError("The AI gave an unexpected answer. Please try again.");
      return parsed.data;
    } catch (err) {
      if (err instanceof SyntaxError) throw new AiError("The AI gave an unexpected answer. Please try again.");
      if (!shouldTryNextModel(err)) throw friendlyError(err);
      lastError = err;
      console.warn(`[ai] ${model} unavailable, trying the next model`);
    }
  }
  if (lastError instanceof ApiError && lastError.status === 429) throw friendlyError(lastError);
  throw new AiError("The AI is very busy right now. Please try again in a minute.");
}

/* ------------------------------------------------------------------ */
/* 1. Describe an item from its photo                                  */
/*    (fills in the report form; also picks the category for matching) */
/* ------------------------------------------------------------------ */

const CATEGORY_IDS = categories.map((c) => c.id) as [string, ...string[]];

const AnalysisSchema = z.object({
  is_item: z
    .boolean()
    .describe("False if the photo doesn't clearly show a lost-and-found object (e.g. a blank wall, only a face)."),
  title: z.string().describe("Short item name, 2-6 words, e.g. 'Black iPhone 13' or 'Brown leather wallet'."),
  category: z.enum(CATEGORY_IDS),
  description: z
    .string()
    .describe(
      "One or two public sentences: colour, brand, type, case. Leave out small unique details (stickers, engravings, contents) so the finder can use them to check the real owner."
    ),
  suggested_question: z
    .string()
    .describe(
      "One verification question only the real owner could answer, about a detail visible in the photo but left out of the description."
    ),
  is_sensitive: z.boolean().describe("True for ID cards, bank cards, passports, licences or documents with personal data."),
});

export type PhotoAnalysis = z.infer<typeof AnalysisSchema>;

export function analyzePhoto(dataUrl: string): Promise<PhotoAnalysis> {
  return askForJson(
    AnalysisSchema,
    "You help people with a university campus lost-and-found app. Describe only the object, never people in the photo. Use plain, everyday English.",
    [imagePart(dataUrl), { text: "Describe this item for a lost-and-found report." }]
  );
}

/* ------------------------------------------------------------------ */
/* 2. Compare a lost item's photo with found items' photos             */
/* ------------------------------------------------------------------ */

/** Found items compared per photo search: keeps each search quick and cheap. */
export const MAX_MATCH_CANDIDATES = 12;

/** Lowest score the model is asked to return (see MatchSchema). */
export const MIN_MATCH_SCORE = 40;

export type MatchCandidate = {
  id: string;
  title: string;
  category: string;
  description: string | null;
  location_name: string;
  happened_at: string;
  photo_path: string | null;
};

const MatchSchema = z.object({
  matches: z
    .array(
      z.object({
        item_id: z.string().describe("Exact id of a candidate from the list."),
        score: z.number().int().describe("0-100: how likely this is the same physical object."),
        reason: z.string().describe("One short sentence naming the details that agree (or differ)."),
      })
    )
    .describe(`Only plausible candidates (score ${MIN_MATCH_SCORE} or more), best first, at most 5. Empty if none fit.`),
});

export type MatchResult = z.infer<typeof MatchSchema>;

/** Loads a candidate's photo: from the public photo bucket, or from disk in the accuracy test. */
export type PhotoLoader = (candidate: MatchCandidate) => Promise<Part | null>;
const loadStoredPhoto: PhotoLoader = (c) =>
  c.photo_path ? remoteImagePart(photoUrl(c.photo_path)) : Promise.resolve(null);

export async function matchLostPhoto(
  dataUrl: string,
  candidates: MatchCandidate[],
  loadPhoto: PhotoLoader = loadStoredPhoto
): Promise<MatchResult> {
  if (candidates.length === 0) return { matches: [] };

  const photos = await Promise.all(candidates.map((c) => loadPhoto(c)));

  // The owner's photo first, then each found item's details followed by its photo.
  const parts: Part[] = [
    { text: "PHOTO OF THE LOST ITEM (from the owner):" },
    imagePart(dataUrl),
    { text: "FOUND-ITEM REPORTS:" },
  ];
  candidates.forEach((c, i) => {
    parts.push({
      text: [
        `id: ${c.id}`,
        `title: ${c.title}`,
        `category: ${c.category}`,
        c.description && `description: ${c.description}`,
        `found at: ${c.location_name} on ${c.happened_at.slice(0, 10)}`,
        photos[i] ? "photo:" : "(no photo)",
      ]
        .filter(Boolean)
        .join("\n"),
    });
    const photo = photos[i];
    if (photo) parts.push(photo);
  });
  parts.push({ text: "Which found-item reports could be the exact item in the owner's photo?" });

  const result = await askForJson(
    MatchSchema,
    "You match lost items to found-item reports in a campus lost-and-found app. Decide whether each report shows the same physical object as the owner's photo, not just the same kind of object: colour, brand, model, case, wear, damage and attachments matter. Photos may differ in angle and lighting. Be honest when nothing fits.",
    parts
  );

  const ids = new Set(candidates.map((c) => c.id));
  return {
    matches: result.matches
      .filter((m) => ids.has(m.item_id)) // ignore anything not in our list
      .map((m) => ({ ...m, score: Math.max(0, Math.min(100, m.score)) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 5),
  };
}
