"use server";

import {
  AiError,
  analyzePhoto,
  isAiConfigured,
  matchLostPhoto,
  MAX_MATCH_CANDIDATES as MAX_CANDIDATES,
  type PhotoAnalysis,
} from "@/lib/ai";
import { ITEM_COLUMNS, type Item } from "@/lib/items";
import { createClient } from "@/lib/supabase/server";

const MAX_IMAGE_CHARS = 1_800_000; // ~1.3 MB image once base64-encoded

type Fail = { ok: false; error: string };

/** Only signed-in users can use the AI, which keeps costs and abuse in check. */
async function guard(dataUrl: string): Promise<Fail | null> {
  if (!isAiConfigured()) return { ok: false, error: "AI features aren't set up yet." };
  const supabase = await createClient();
  const { data } = await supabase.auth.getClaims();
  if (!data?.claims?.sub) return { ok: false, error: "Please sign in to use AI features." };
  if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:image/"))
    return { ok: false, error: "That doesn't look like a photo." };
  if (dataUrl.length > MAX_IMAGE_CHARS) return { ok: false, error: "That photo is too large." };
  return null;
}

const message = (err: unknown) => (err instanceof AiError ? err.message : "Something went wrong.");

/** Report form: let the AI fill in the details from the photo. */
export async function autofillFromPhoto(
  dataUrl: string
): Promise<{ ok: true; data: PhotoAnalysis } | Fail> {
  const blocked = await guard(dataUrl);
  if (blocked) return blocked;
  try {
    const data = await analyzePhoto(dataUrl);
    if (!data.is_item) {
      return { ok: false, error: "The AI couldn't spot an item in this photo. Try a closer, clearer shot." };
    }
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: message(err) };
  }
}

export type PhotoMatch = { item: Item; score: number; reason: string };

/** Scan page: find found items that look like the owner's photo. */
export async function findMatchesForPhoto(
  dataUrl: string
): Promise<{ ok: true; lookingFor: string; matches: PhotoMatch[]; checked: number } | Fail> {
  const blocked = await guard(dataUrl);
  if (blocked) return blocked;

  try {
    // Step 1: what is it? (narrows the search to the same category)
    const what = await analyzePhoto(dataUrl);
    if (!what.is_item) {
      return { ok: false, error: "The AI couldn't spot an item in this photo. Try a closer, clearer shot." };
    }

    // Step 2: newest unclaimed found items, same category first.
    const supabase = await createClient();
    const base = () =>
      supabase
        .from("items")
        .select(ITEM_COLUMNS)
        .eq("status", "found")
        .eq("is_resolved", false)
        .order("created_at", { ascending: false })
        .limit(MAX_CANDIDATES);
    const { data: same } = await base().eq("category", what.category);
    let items = (same ?? []) as Item[];
    if (items.length < MAX_CANDIDATES) {
      // Top up with other categories in case the category guess was off.
      const { data: others } = await base().neq("category", what.category);
      items = [...items, ...((others ?? []) as Item[])].slice(0, MAX_CANDIDATES);
    }
    if (items.length === 0) return { ok: true, lookingFor: what.title, matches: [], checked: 0 };

    // Step 3: compare photos.
    const result = await matchLostPhoto(dataUrl, items);
    const byId = new Map(items.map((i) => [i.id, i]));
    const matches = result.matches.flatMap((m) => {
      const item = byId.get(m.item_id);
      return item ? [{ item, score: m.score, reason: m.reason }] : [];
    });
    return { ok: true, lookingFor: what.title, matches, checked: items.length };
  } catch (err) {
    return { ok: false, error: message(err) };
  }
}
