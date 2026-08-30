// api/curate.js — Vercel serverless function
// POST { brief: string }  ->  { intro: string, picks: [{ id, reason }] }
//
// The API key never leaves this file's runtime. Set ANTHROPIC_API_KEY in
// Vercel > Project > Settings > Environment Variables. Never commit it.

import { readFileSync } from "node:fs";
import { join } from "node:path";

// Read at cold start, not per request. Avoids JSON import-attribute syntax,
// which varies across Node versions.
const projects = JSON.parse(
  readFileSync(join(process.cwd(), "projects.json"), "utf8")
);

const MODEL = "claude-haiku-4-5-20251001";
const MAX_BRIEF = 300;

// Served whenever anything goes wrong. The visitor never sees a failure.
const FALLBACK = {
  intro: "Here's the starting three — the work that shows the most range.",
  picks: [
    { id: "titleist-gt3", reason: "A self-initiated launch campaign end to end: strategy, identity system, film, and activation." },
    { id: "us-kids-golf", reason: "Art direction on an immersive brand experience, leading a team of 23 across a five-week engagement." },
    { id: "ruitoque",     reason: "Client work with numbers attached — a golf club brand carried across print, packaging, and social." }
  ]
};

// ---------------------------------------------------------------- prompt

// Everything above the visitor's brief is identical on every request, so it
// gets cached. Cache hits bill at 10% of the normal input rate.
const CATALOG_BLOCK = {
  type: "text",
  text:
`You curate the portfolio of Paolo Forcellini, an art director and motion designer in Atlanta.

A visitor tells you what they are hiring for. You choose three projects and explain why each one answers their brief.

THE CATALOG
${JSON.stringify(projects, null, 2)}

HOW TO CHOOSE
- Pick exactly three. Order them strongest fit first. The first is the argument; the next two are support.
- Read relevance_notes carefully. It says what each project is NOT good evidence for. Respect that — do not stretch a project to fit.
- Vary the disciplines across the three unless the brief is genuinely narrow. Three pieces of the same kind teaches the visitor nothing.
- If a project is marked spec:true and the brief clearly wants shipped client work, weight the real client projects higher.
- If nothing fits well, say so plainly in the intro and give the three closest. Never overclaim.

HOW TO WRITE
- Address the visitor's brief directly, in second person.
- One sentence per project. Two only if the second earns it.
- Plain verbs. No adjective stacking, no marketing register, no "seamlessly" or "cutting-edge" or "passionate".
- Cite something concrete from the entry — a number, a deliverable, a constraint. Never a vague quality.
- Sound like a working art director explaining a choice to a peer, not like a website.

OUTPUT
Return only raw JSON. No preamble, no markdown fences, no commentary.
{"intro":"one sentence framing the selection","picks":[{"id":"catalog-id","reason":"..."}]}`,
  cache_control: { type: "ephemeral" }
};

// ---------------------------------------------------------------- limiter

// In-memory, so it resets on cold start and doesn't span instances. A speed
// bump, not a wall — fine for a portfolio. Swap in Vercel KV for something
// durable, keyed the same way.
const hits = new Map();
const WINDOW = 60 * 60 * 1000;
const CAP = 10;

function overLimit(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter(t => now - t < WINDOW);
  if (recent.length >= CAP) return true;
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) hits.clear();
  return false;
}

// ---------------------------------------------------------------- validate

function validate(raw) {
  const cleaned = raw.replace(/```json/gi, "").replace(/```/g, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end === -1) throw new Error("no json object");

  const parsed = JSON.parse(cleaned.slice(start, end + 1));
  if (!Array.isArray(parsed.picks) || parsed.picks.length !== 3) throw new Error("wrong pick count");

  const known = new Set(projects.map(p => p.id));
  const seen = new Set();
  for (const pick of parsed.picks) {
    if (!known.has(pick.id)) throw new Error(`unknown id: ${pick.id}`);
    if (seen.has(pick.id)) throw new Error("duplicate id");
    if (typeof pick.reason !== "string" || pick.reason.length < 10) throw new Error("empty reason");
    seen.add(pick.id);
  }
  if (typeof parsed.intro !== "string" || !parsed.intro.trim()) throw new Error("empty intro");

  return { intro: parsed.intro.trim(), picks: parsed.picks };
}

// ---------------------------------------------------------------- handler

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "POST only" });
  }

  const ip = (req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "unknown";
  if (overLimit(ip)) {
    return res.status(200).json(FALLBACK); // quiet degradation, not a 429 screen
  }

  // Vercel parses JSON bodies automatically, but guard for a raw string.
  let body = req.body;
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch { body = {}; }
  }

  const brief = String(body?.brief ?? "").trim().slice(0, MAX_BRIEF);
  if (brief.length < 3) {
    return res.status(200).json(FALLBACK);
  }

  // What people ask for is the useful signal here. Text and timestamp only —
  // no IP, no identifiers. Readable in the Vercel function logs.
  console.log(JSON.stringify({ at: new Date().toISOString(), brief }));

  try {
    const upstream = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": process.env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01"
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 800,
        system: [CATALOG_BLOCK],
        messages: [{ role: "user", content: brief }]
      })
    });

    if (!upstream.ok) {
      console.error("anthropic error", upstream.status, await upstream.text());
      return res.status(200).json(FALLBACK);
    }

    const data = await upstream.json();
    const text = data.content
      .filter(block => block.type === "text")
      .map(block => block.text)
      .join("");

    return res.status(200).json(validate(text));

  } catch (err) {
    console.error("curate failed:", err.message);
    return res.status(200).json(FALLBACK);
  }
}
