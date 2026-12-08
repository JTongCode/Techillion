/**
 * Off the Grid: a "most niche answer wins" game about technology.
 *
 * How it works:
 *   1. An LLM writes open-ended tech questions (plus seed answers so rarity works from day one).
 *   2. Players answer 5 questions per game.
 *   3. Each answer is rated by familiarity into a tier ("plankton" = obvious ... "deep cut" = rare but valid).
 *      Rarer tiers earn more points. Ratings are cached, so the same answer always scores the same.
 *
 * Stack: Express (web server) + node:sqlite (built-in storage) + OpenRouter (LLM calls).
 */

import 'dotenv/config';
import express from 'express';
import { DatabaseSync } from 'node:sqlite';  // built into Node 22.5+, so no native compile step
import crypto from 'node:crypto';


/* ==========================================================================
   1. CONFIG
   ========================================================================== */

const {
  PORT = 3000,
  OPENROUTER_API_KEY,
  LLM_MODEL = 'nvidia/nemotron-3-ultra-550b-a55b:free',
  ADMIN_KEY,
} = process.env;

const ROUNDS = 5;                        // questions per game
const QUESTION_SECONDS = 20;             // time allowed per question
const MAX_TRIES = 3;                     // attempts per question when an answer is rejected as invalid
const GRACE_MS = 3000;                   // slack for network lag before the server treats an answer as late

// Familiarity tiers and the points each is worth, from rarest to most obvious.
// "too_clever" is the penalty tier: so obscure, jokey or contrived that it barely answers the question.
const TIERS = {
  deep_cut:   100,  // rare, but a genuinely good answer
  squid:       80,  // uncommon; shows knowledge or creativity
  fish:        55,  // known, but not the first thing people think of
  krill:       30,  // popular pick
  plankton:    10,  // the obvious answer almost everyone gives
  too_clever:  35,  // penalty tier
};
const ai = Boolean(OPENROUTER_API_KEY);  // true when an LLM is configured


/* ==========================================================================
   2. DATABASE
   ========================================================================== */

const db = new DatabaseSync('game2.db')  // new file name: the schema changed from the crowd-vote version;
db.exec('PRAGMA journal_mode = WAL');  // better performance with concurrent reads

db.exec(`
  -- Every question the game can ask.
  CREATE TABLE IF NOT EXISTS questions (
    id       INTEGER PRIMARY KEY,
    text     TEXT UNIQUE NOT NULL,
    category TEXT
  );

  -- Every distinct answer per question, with how many players gave it.
  CREATE TABLE IF NOT EXISTS answers (
    id          INTEGER PRIMARY KEY,
    question_id INTEGER NOT NULL,
    canonical   TEXT NOT NULL,              -- clean display form, e.g. "JavaScript"
    tier        TEXT,                       -- familiarity tier (see TIERS); NULL = not rated yet
    count       INTEGER NOT NULL DEFAULT 0, -- how many real players gave this answer (seeds start at 0)
    UNIQUE (question_id, canonical)
  );

  -- One row per game session. Scores live on the server so clients can't fake them.
  CREATE TABLE IF NOT EXISTS games (
    id      TEXT PRIMARY KEY,
    player  TEXT,
    total   INTEGER DEFAULT 0,
    round   INTEGER DEFAULT 0,
    asked   TEXT DEFAULT '[]',   -- JSON array of question ids already asked
    current INTEGER,             -- id of the question currently being answered
    done    INTEGER DEFAULT 0
  );
`);

// Older databases don't have the question timer column yet: add it.
const gameColumns = db.prepare('PRAGMA table_info(games)').all().map((c) => c.name);
if (!gameColumns.includes('tries')) {
  db.exec('ALTER TABLE games ADD COLUMN tries INTEGER DEFAULT 0');  // rejected attempts on the current question
}
if (!gameColumns.includes('started_at')) {
  db.exec('ALTER TABLE games ADD COLUMN started_at INTEGER');  // ms timestamp when the current question started
}


/* ==========================================================================
   3. ANSWER MATCHING
   Goal: treat "Node.js", "nodejs" and "node js" as the same answer.
   ========================================================================== */

// Lowercase, strip accents/punctuation (keeping + # .), drop a leading article, collapse spaces.
const norm = (s) =>
  s.normalize('NFKD')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}+#.\s]/gu, ' ')
    .replace(/^(the|a|an)\s+/, '')
    .replace(/\s+/g, ' ')
    .trim();

// Even more aggressive: also remove spaces and dots, so "node.js" === "node js" === "nodejs".
const key = (s) => norm(s).replace(/[\s.]/g, '');

// Dice coefficient on character pairs: 1 = identical, 0 = nothing in common. Catches typos.
function dice(a, b) {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;

  // Count every two-letter slice of a string, e.g. "node" -> no, od, de
  const bigrams = (s) => {
    const counts = new Map();
    for (let i = 0; i < s.length - 1; i++) {
      const pair = s.slice(i, i + 2);
      counts.set(pair, (counts.get(pair) || 0) + 1);
    }
    return counts;
  };

  const A = bigrams(a);
  const B = bigrams(b);

  // Count how many pairs the two strings share
  let overlap = 0;
  for (const [pair, n] of A) {
    overlap += Math.min(n, B.get(pair) || 0);
  }

  return (2 * overlap) / (a.length + b.length - 2);
}

// Find an existing answer that matches: first an exact key match, then a fuzzy one.
function findMatch(rows, text) {
  const k = key(text);

  return (
    rows.find((r) => key(r.canonical) === k) ||
    rows.find((r) => dice(key(r.canonical), k) >= 0.85) ||
    null
  );
}


/* ==========================================================================
   4. LLM (OpenRouter)
   ========================================================================== */

/**
 * Send one prompt to the LLM and return the parsed JSON it replies with.
 * Retries up to twice on rate limits (429) and server errors (5xx).
 */
async function askJson(system, user, max_tokens = 3000, attempt = 0) {
  const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${OPENROUTER_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: LLM_MODEL,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      max_tokens,
      temperature: 0.9,
      reasoning: { enabled: false },  // one-shot JSON tasks don't need reasoning; faster and cheaper
      provider: { only: ['nvidia'], allow_fallbacks: false },
    }),
  });

  // Temporary failure: wait a moment, then try again
  if ((res.status === 429 || res.status >= 500) && attempt < 2) {
    await new Promise((resolve) => setTimeout(resolve, 1500 * (attempt + 1)));
    return askJson(system, user, max_tokens, attempt + 1);
  }

  if (!res.ok) {
    throw new Error(`OpenRouter ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }

  const data = await res.json();
  const text = String(data.choices?.[0]?.message?.content ?? '');

  // Grab the JSON even if the model wrapped it in code fences or extra words
  const json = text.match(/[\[{][\s\S]*[\]}]/);
  if (!json) throw new Error('No JSON found in model reply');

  return JSON.parse(json[0]);
}


/* ==========================================================================
   5. PROMPTS
   ========================================================================== */

// Shared definition of the tiers, so questions and judging use the same scale.
const TIER_GUIDE = `Tiers (rate by FAMILIARITY: how obvious, common and recognizable the answer is for this question, like a word-frequency check):
- plankton: the first answer nearly everyone gives
- krill: very common, many people would say it
- fish: well known, but takes a moment of thought
- squid: uncommon; shows real knowledge or creativity
- deep_cut: rare, but still a genuinely good, valid answer that only an enthusiast would think of
- too_clever: so obscure, joke-like or contrived that it doesn't really answer the question`;

// Used to invent new questions and their seed answers (one reference answer set per tier).
const QUESTION_PROMPT = `You write questions for a party game. Players type a short answer (1-4 words) and score more the rarer (less familiar) their answer is.
Every question must be about technology: software, hardware, the internet, gadgets, tech history, developer culture, AI.
Each question must be open-ended with dozens of plausible answers, answerable by a non-expert, and never have a single correct answer.
Good example: "Name a programming language you would never put on a resume."

${TIER_GUIDE}

Reply with ONLY JSON: [{"text": string, "category": string, "seeds": [{"answer": string, "tier": string}]}]
For every question give 3 seed answers for each of plankton, krill, fish, squid and deep_cut, plus 2 for too_clever.`;

// Used to rate a player's answer that isn't in the database yet.
const JUDGE_PROMPT = `You referee a game where players answer a tech question and score by how rare (unfamiliar) their answer is.

${TIER_GUIDE}

You get a question, a player's answer, and "reference" answers with tiers already assigned. Use the reference to keep your scale consistent.
Reply with ONLY JSON: {"valid": boolean, "match": string|null, "canonical": string, "tier": string, "reason": string}
- valid=false (and tier "invalid") for gibberish, off-topic answers, non-answers or abuse.
- match = the reference answer that means the same thing (typo, abbreviation, synonym), copied exactly, otherwise null.
- canonical = a short, cleanly capitalized form of the answer.
- tier = one of plankton, krill, fish, squid, deep_cut, too_clever.
- reason = when valid=false, a very short reason shown to the player (max 8 words, e.g. "Not related to technology"); otherwise an empty string.`;


/* ==========================================================================
   6. QUESTION GENERATION
   ========================================================================== */

let generating = false;  // prevents two generation jobs running at once

// Ask the LLM for new questions and save them (with seed answers) to the database.
// Returns how many questions were added.
async function generateQuestions(n = 10) {
  if (!ai || generating) return 0;
  generating = true;
  n = Math.min(n, 8);  // keep each reply small enough that the JSON isn't cut off

  try {
    // Show the model recent questions so it doesn't repeat itself
    const recent = db
      .prepare('SELECT text FROM questions ORDER BY id DESC LIMIT 40')
      .all()
      .map((r) => r.text);

    const list = await askJson(
      QUESTION_PROMPT,
      `Write ${n} new questions. Do not repeat or closely resemble:\n${recent.join('\n') || '(none yet)'}`,
      8000  // each question carries ~17 seed answers, so allow a long reply
    );

    const addQuestion = db.prepare('INSERT OR IGNORE INTO questions (text, category) VALUES (?, ?)');
    const addAnswer = db.prepare('INSERT OR IGNORE INTO answers (question_id, canonical, tier, count) VALUES (?, ?, ?, 0)');
    let added = 0;

    // One transaction: either every question saves, or none do
    db.exec('BEGIN');
    try {
      for (const q of list) {
        if (typeof q.text !== 'string') continue;

        const info = addQuestion.run(
          q.text.slice(0, 200),
          String(q.category || 'Tech').slice(0, 30)
        );
        if (!info.changes) continue;  // duplicate question, skip it
        added++;

        // Seed answers pre-fill the tier ladder, so scoring is consistent from the very first game
        for (const seed of q.seeds || []) {
          if (typeof seed.answer !== 'string' || !Object.hasOwn(TIERS, seed.tier)) continue;
          addAnswer.run(info.lastInsertRowid, seed.answer.slice(0, 60), seed.tier);
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    console.log(`Generated ${added} new question(s)`);
    return added;
  } catch (e) {
    console.error('question generation failed:', e.message);
    return 0;
  } finally {
    generating = false;
  }
}

// Built-in questions so the game still runs with no API key.
// They have no seed answers, so rarity builds up from real players only.
const FALLBACK_QUESTIONS = [
  ['Name a programming language you would never put on a resume.', 'Programming'],
  ['What is the most overrated gadget of the last decade?', 'Gadgets'],
  ['Name a website you could not live without.', 'Internet'],
  ['What tech term do people use without understanding it?', 'Culture'],
  ['Name a piece of hardware that should have stayed in the past.', 'Hardware'],
  ['What would you rename the "cloud"?', 'Internet'],
];

// On startup: with no LLM and an empty database, load the fallback questions
if (!ai && !db.prepare('SELECT 1 FROM questions').get()) {
  const insert = db.prepare('INSERT OR IGNORE INTO questions (text, category) VALUES (?, ?)');
  FALLBACK_QUESTIONS.forEach(([text, category]) => insert.run(text, category));
}

// With an LLM configured, remove any fallback questions saved earlier by a run that had no API key.
// (Answers are deleted first, because we need the question ids to find them.)
if (ai) {
  const deleteAnswers = db.prepare('DELETE FROM answers WHERE question_id IN (SELECT id FROM questions WHERE text = ?)');
  const deleteQuestion = db.prepare('DELETE FROM questions WHERE text = ?');
  FALLBACK_QUESTIONS.forEach(([text]) => {
    deleteAnswers.run(text);
    deleteQuestion.run(text);
  });
}


/* ==========================================================================
   7. SCORING
   ========================================================================== */

/**
 * Score one player answer by its familiarity tier.
 *   - Known answers (seeds, or answers rated before) reuse their cached tier, so scores never shift.
 *   - New answers are rated once by the LLM, then cached for every later player.
 */
async function scoreAnswer(questionId, rawAnswer) {
  const text = String(rawAnswer || '').trim().slice(0, 60);

  // Empty answer: nothing to score
  if (!norm(text) || /^(.)\1+$/.test(text)) return { valid: false, points: 0, reason: 'Type a real answer.' };  // instant local check, no LLM needed

  const rows = db.prepare('SELECT * FROM answers WHERE question_id = ?').all(questionId);

  // Step 1: cheap local match (exact or typo-level); a matched answer may already have a tier
  const hit = findMatch(rows, text);
  let label = hit ? hit.canonical : text;
  let tier = hit?.tier || null;

  // Step 2: no cached tier, so ask the LLM to rate it (and check it's valid / a synonym of a known answer)
  if (!tier && ai) {
    try {
      const question = db.prepare('SELECT text FROM questions WHERE id = ?').get(questionId).text;

      // Rated answers act as calibration anchors so the model keeps a consistent scale
      const reference = rows
        .filter((r) => r.tier)
        .sort((a, b) => b.count - a.count)
        .slice(0, 40)
        .map((r) => ({ answer: r.canonical, tier: r.tier }));

      const verdict = await askJson(
        JUDGE_PROMPT,
        JSON.stringify({ question, answer: text, reference }),
        500
      );

      // Gibberish / off-topic: zero points
      if (!verdict.valid || verdict.tier === 'invalid') {
        return { valid: false, points: 0, reason: String(verdict.reason || 'That doesn’t look like a valid answer.').slice(0, 80) };
      }

      const same = rows.find((r) => r.canonical === verdict.match);
      if (same) {
        label = same.canonical;                 // synonym of an existing answer: reuse it
        tier = same.tier || verdict.tier;
      } else {
        label = String(verdict.canonical || text).slice(0, 60);
        tier = verdict.tier;
      }
      if (!Object.hasOwn(TIERS, tier)) tier = null;
    } catch (e) {
      // LLM down or rate-limited: fall through to the crowd-based estimate below
      console.error('judge failed, estimating from the crowd:', e.message);
    }
  }

  // Step 3: fallback when no rating is available (no API key, or the LLM call failed).
  // Estimate the tier from how often real players gave this answer. This estimate is not cached.
  const rated = Boolean(tier);
  if (!tier) {
    const players = rows.reduce((sum, r) => sum + r.count, 0);
    const share = (hit ? hit.count : 0) / (players + 1);
    tier = share >= 0.30 ? 'plankton' : share >= 0.15 ? 'krill' : share >= 0.06 ? 'fish' : share >= 0.02 ? 'squid' : 'deep_cut';
  }

  // Step 4: record the answer (insert it, or add one player to its count). Only cache real ratings.
  db.prepare(`
    INSERT INTO answers (question_id, canonical, tier, count) VALUES (?, ?, ?, 1)
    ON CONFLICT (question_id, canonical) DO UPDATE SET count = count + 1, tier = COALESCE(tier, excluded.tier)
  `).run(questionId, label, rated ? tier : null);

  // Step 5: build the reveal data: the tier ladder with example answers, and where the player landed
  const after = db
    .prepare('SELECT canonical, tier, count FROM answers WHERE question_id = ? ORDER BY count DESC, canonical')
    .all(questionId);

  const mine = after.find((r) => r.canonical === label);

  return {
    valid: true,
    points: TIERS[tier],
    tier,
    label,
    others: mine.count - 1,  // how many players gave this exact answer before
    ladder: Object.keys(TIERS).map((t) => ({
      tier: t,
      points: TIERS[t],
      examples: after.filter((r) => r.tier === t && r.canonical !== label).slice(0, 3).map((r) => r.canonical),
    })),
  };
}


/* ==========================================================================
   8. GAME FLOW HELPERS
   ========================================================================== */

// Pick the next question for a game, skipping ones already asked in it.
// Questions that real players have answered least come first (brand-new questions have 0 plays),
// with a random tiebreak, so freshly generated questions are served before old ones get repeated.
function pickQuestion(askedIds) {
  const placeholders = askedIds.length ? askedIds.map(() => '?').join(',') : '-1';

  return db
    .prepare(`
      SELECT q.id, q.text, q.category
      FROM questions q
      WHERE q.id NOT IN (${placeholders})
      ORDER BY (SELECT COALESCE(SUM(a.count), 0) FROM answers a WHERE a.question_id = q.id) ASC, RANDOM()
      LIMIT 1
    `)
    .get(...askedIds);
}

// Make sure there are enough questions to play.
async function topUpPool() {
  const count = db.prepare('SELECT COUNT(*) AS c FROM questions').get().c;

  if (count < ROUNDS) {
    await generateQuestions(6);   // too few to play: wait for new ones
  } else if (count < 25) {
    generateQuestions(6);         // running low: refill in the background (no await)
  }
}


/* ==========================================================================
   9. WEB SERVER & ROUTES
   ========================================================================== */

const app = express();
app.use(express.json({ limit: '10kb' }));
app.use(express.static('public'));  // serves public/index.html

// Wrap async route handlers so errors become a clean 500 response instead of crashing the server.
const wrap = (handler) => (req, res) =>
  handler(req, res).catch((e) => {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  });


// START A GAME ---------------------------------------------------------------
// Body: { name }   ->   { id, round, rounds, question }
app.post('/api/game', wrap(async (req, res) => {
  await topUpPool();

  const question = pickQuestion([]);
  if (!question) {
    return res.status(503).json({ error: 'No questions available yet.' });
  }

  const gameId = crypto.randomUUID();
  const player = String(req.body.name || 'Anonymous').trim().slice(0, 20) || 'Anonymous';

  db.prepare('INSERT INTO games (id, player, asked, current, started_at) VALUES (?, ?, ?, ?, ?)')
    .run(gameId, player, JSON.stringify([question.id]), question.id, Date.now());

  res.json({ id: gameId, round: 1, rounds: ROUNDS, seconds: QUESTION_SECONDS, question });
}));


// BEGIN A QUESTION -----------------------------------------------------------
// The browser calls this the moment a question appears on screen, so the 20 seconds
// start when the player can actually see it (not while they read the previous results).
app.post('/api/game/:id/begin', (req, res) => {
  db.prepare('UPDATE games SET started_at = ? WHERE id = ? AND done = 0').run(Date.now(), req.params.id);
  res.json({ ok: true });
});


// SUBMIT AN ANSWER -----------------------------------------------------------
// Body: { answer } or { timedOut: true }
//   ->   { result, total, done, round?, next? }
//   or   { retry: true, reason, triesLeft } when the answer was rejected and the player may try again
app.post('/api/game/:id/answer', wrap(async (req, res) => {
  const game = db.prepare('SELECT * FROM games WHERE id = ?').get(req.params.id);
  if (!game || game.done) {
    return res.status(404).json({ error: 'Game not found or already finished.' });
  }

  // Enforce the timer on the server too, so the browser can't be tricked into giving extra time.
  const tooLate = game.started_at && Date.now() - game.started_at > QUESTION_SECONDS * 1000 + GRACE_MS;
  const skipped = req.body.timedOut === true || Boolean(tooLate);

  // A skipped question scores 0 and is not recorded; otherwise score the answer normally
  const checkStart = Date.now();
  const result = skipped
    ? { valid: false, points: 0, skipped: true }
    : await scoreAnswer(game.current, req.body.answer);

  // Invalid answer with tries left: let the player try again instead of scoring 0.
  if (!skipped && !result.valid) {
    const tries = (game.tries || 0) + 1;

    if (tries < MAX_TRIES) {
      // Give back the time spent checking, so waiting on the AI never eats into the player's 20 seconds
      db.prepare('UPDATE games SET tries = ?, started_at = started_at + ? WHERE id = ?')
        .run(tries, Date.now() - checkStart, game.id);

      return res.json({ retry: true, reason: result.reason, triesLeft: MAX_TRIES - tries });
    }
    // Out of tries: fall through and score the question 0
  }
  const total = game.total + result.points;
  const roundsPlayed = game.round + 1;

  // Last round: close out the game
  if (roundsPlayed >= ROUNDS) {
    db.prepare('UPDATE games SET total = ?, round = ?, done = 1 WHERE id = ?')
      .run(total, roundsPlayed, game.id);

    return res.json({ result, total, done: true });
  }

  // Otherwise: pick the next question
  const asked = JSON.parse(game.asked);
  const next = pickQuestion(asked);

  // Ran out of unseen questions: end the game early
  if (!next) {
    db.prepare('UPDATE games SET total = ?, done = 1 WHERE id = ?').run(total, game.id);
    return res.json({ result, total, done: true });
  }

  asked.push(next.id);
  db.prepare('UPDATE games SET total = ?, round = ?, asked = ?, current = ?, started_at = ?, tries = 0 WHERE id = ?')
    .run(total, roundsPlayed, JSON.stringify(asked), next.id, Date.now(), game.id);

  res.json({ result, total, done: false, round: roundsPlayed + 1, next });
}));


// LEADERBOARD ----------------------------------------------------------------
// Top 15 finished games.
app.get('/api/leaderboard', (req, res) => {
  const rows = db
    .prepare('SELECT player, total FROM games WHERE done = 1 ORDER BY total DESC LIMIT 15')
    .all();

  res.json(rows);
});


// ADMIN: GENERATE QUESTIONS ----------------------------------------------------
// Header: x-admin-key (must match ADMIN_KEY in .env). Body: { count }
app.post('/api/admin/generate', wrap(async (req, res) => {
  if (!ADMIN_KEY || req.get('x-admin-key') !== ADMIN_KEY) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  if (!ai) {
    return res.status(400).json({ error: 'Set OPENROUTER_API_KEY first.' });
  }

  const count = Math.min(Number(req.body.count) || 6, 8);
  res.json({ added: await generateQuestions(count) });
}));


/* ==========================================================================
   10. START
   ========================================================================== */

app.listen(PORT, () => {
  console.log(`Tech Niche running on http://localhost:${PORT}${ai ? '' : ' (no API key: fallback questions)'}`);
});
