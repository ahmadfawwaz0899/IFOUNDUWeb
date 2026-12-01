"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Loader2, RotateCcw, Search, SearchX, Sparkles } from "lucide-react";
import { findMatchesForPhoto, type PhotoMatch } from "@/app/ai/actions";
import { ItemCard } from "@/components/item-card";
import { Button } from "@/components/ui/button";
import { photoForAi } from "@/lib/image";
import { cn } from "@/lib/utils";

type State =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "done"; lookingFor: string; matches: PhotoMatch[]; checked: number };

/** Asks the AI which found items look like the owner's photo. */
export function PhotoMatches({ photo, onRetake }: { photo: string; onRetake: () => void }) {
  const [state, setState] = useState<State>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await findMatchesForPhoto(await photoForAi(photo));
        if (cancelled) return;
        setState(res.ok ? { status: "done", ...res } : { status: "error", message: res.error });
      } catch {
        if (!cancelled) setState({ status: "error", message: "Something went wrong. Please try again." });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [photo, attempt]);

  function retry() {
    setState({ status: "loading" });
    setAttempt((a) => a + 1);
  }

  const actions = (
    <div className="flex flex-wrap gap-2">
      <Button variant="outline" className="h-11 px-4" nativeButton={false} render={<Link href="/search" />}>
        <Search /> Search by keyword
      </Button>
      <Button variant="ghost" className="h-11 px-4" onClick={onRetake}>
        <RotateCcw /> Scan another photo
      </Button>
    </div>
  );

  if (state.status === "loading") {
    return (
      <section aria-live="polite" className="flex flex-col items-center gap-3 rounded-2xl border bg-card p-6 text-center">
        <span className="relative flex size-12 items-center justify-center rounded-full bg-secondary text-primary">
          <Sparkles className="size-6" aria-hidden="true" />
          <Loader2 className="absolute size-12 animate-spin text-primary/30" aria-hidden="true" />
        </span>
        <p className="font-semibold">AI is comparing your photo…</p>
        <p className="text-sm text-muted-foreground">
          Checking it against the latest found items. This takes a few seconds.
        </p>
      </section>
    );
  }

  if (state.status === "error") {
    return (
      <section role="alert" className="flex flex-col gap-3 rounded-2xl border bg-card p-4">
        <p className="font-semibold">Couldn&apos;t check for matches</p>
        <p className="text-sm text-muted-foreground">{state.message}</p>
        <div className="flex flex-wrap gap-2">
          <Button className="h-11 px-4" onClick={retry}>
            Try again
          </Button>
          {actions}
        </div>
      </section>
    );
  }

  const { matches, lookingFor, checked } = state;

  return (
    <section aria-live="polite" className="flex flex-col gap-3">
      <div className="flex items-start gap-2">
        <Sparkles className="mt-0.5 size-5 shrink-0 text-primary" aria-hidden="true" />
        <div>
          <h2 className="font-semibold">
            {matches.length > 0
              ? `${matches.length} possible ${matches.length === 1 ? "match" : "matches"}`
              : "No matches yet"}
          </h2>
          {lookingFor && (
            <p className="text-sm text-muted-foreground">
              Looking for: {lookingFor} · checked {checked} found {checked === 1 ? "item" : "items"}
            </p>
          )}
        </div>
      </div>

      {matches.length > 0 ? (
        <ul className="flex flex-col gap-3">
          {matches.map((m) => (
            <li key={m.item.id} className="flex flex-col gap-1.5">
              <ItemCard item={m.item} />
              <p className="flex items-start gap-2 px-1 text-sm">
                <ScoreBadge score={m.score} />
                <span className="text-muted-foreground">{m.reason}</span>
              </p>
            </li>
          ))}
        </ul>
      ) : (
        <div className="flex flex-col items-center gap-2 rounded-2xl border border-dashed p-6 text-center">
          <SearchX className="size-8 text-muted-foreground" aria-hidden="true" />
          <p className="max-w-xs text-sm text-muted-foreground">
            Nothing that looks like your item has been reported yet. Check back later, or search by
            keyword in case it was described differently.
          </p>
        </div>
      )}

      {actions}
    </section>
  );
}

function ScoreBadge({ score }: { score: number }) {
  const label = score >= 80 ? "Strong match" : score >= 60 ? "Likely" : "Possible";
  return (
    <span
      className={cn(
        "shrink-0 rounded-full px-2 py-0.5 text-xs font-semibold",
        score >= 80 ? "bg-found-soft text-found" : score >= 60 ? "bg-secondary text-secondary-foreground" : "bg-muted text-muted-foreground"
      )}
    >
      {label} · {score}%
    </span>
  );
}
