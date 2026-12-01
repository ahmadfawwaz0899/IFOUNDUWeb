# Matchmaking accuracy test

This folder holds the photos for testing how accurate the AI matchmaking model is
(FYP1 report, Section 3.6). The photos and results stay on your computer; git ignores them.

## 1. Take the photos

For each test item, take two photos:

- **found/**: the photo a finder would take when they pick the item up.
- **owner/**: a photo the owner might have, taken another time with a different angle,
  light and background. Ideally a different team member takes it.

Tips:

- Include look-alikes on purpose: several black phones, several dark wallets, a few
  similar keys. Those are the cases that show whether the model really works.
- Add some owner photos that have **no** found photo (items nobody "found"). They check
  whether the AI suggests a match when it shouldn't.
- Don't photograph real IC or bank card numbers. Cover them or use cards with no personal details.
- JPG, PNG or WebP. Big phone photos are fine; the script shrinks them the same way the app does.

## 2. Name the files

The name starts with the category, then anything you like. The same name in both folders means
"these show the same item".

```
eval/
  found/
    phone-01.jpg        <- found photo of phone 01
    phone-02.jpg
    wallet-01.jpg
    id-card-01.jpg
  owner/
    phone-01.jpg        <- owner photo of the same phone 01
    phone-02.jpg
    wallet-01.jpg
    keys-09.jpg         <- no found/keys-09.jpg, so this item has no match
```

Categories: `phone`, `wallet`, `keys`, `bag`, `id-card`, `electronics`, `other`.

## 3. Run it

From the IFOUNDU folder:

```
npm run eval:matching
```

Useful options:

| Option | What it does |
|---|---|
| `-- --dry-run` | No AI calls. Checks the photos are named right and that the script works. Numbers are fake. |
| `-- --limit 5` | Only the first 5 owner photos, for a quick try. |
| `-- --delay 6000` | Waits 6 s between AI calls. Raise it if you keep hitting the free-tier limit. |

Each found photo is described by the AI once and cached in `.cache/`, so a re-run only costs
the owner-photo searches. Each owner photo uses two AI calls (identify, then compare).

## 4. Results

Each run saves a folder in `results/` with:

- `summary.md`: the numbers for Table 6, a threshold sweep (40, 50, 60, 70) and top-1 accuracy per category.
- `queries.csv`: one row per owner photo with the AI's top result, score and reason. Open it in
  Excel to find the common mistakes for the discussion section.
- `results.json`: everything, including all five results per photo.

How the numbers are counted:

- A result counts if its score is at or above the threshold (the model never returns below 40).
- **Top-1 / top-3 accuracy**: out of owner photos that have a match, how often the right item was first / in the first three.
- **Precision**: out of all results shown, how many were the right item.
- **Recall**: out of owner photos that have a match, how often the right item was shown at all.
- **False match rate**: out of owner photos with no match, how often the AI still showed something.
- **Category accuracy**: how often the AI picked the right category, over both found and owner photos.
- **Response time**: identify + compare for one owner photo, without the waits between calls.
