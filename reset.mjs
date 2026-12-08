// Wipe parts of the game database. STOP the server first (Ctrl+C), then run one of:
//
//   node reset.mjs counts      reset "N other players said this" counters (keeps questions, answers and tiers)
//   node reset.mjs scores      clear the leaderboard and game history
//   node reset.mjs questions   delete all questions AND all saved answers/tiers (new AI questions are generated on next start)
//   node reset.mjs all         delete everything (same as deleting game2.db)

import { DatabaseSync } from 'node:sqlite';

const mode = process.argv[2];
const db = new DatabaseSync(process.env.DB || 'game2.db');
const n = (sql) => db.prepare(sql).get().c;

const actions = {
  counts:    () => db.exec('UPDATE answers SET count = 0'),
  scores:    () => db.exec('DELETE FROM games'),
  questions: () => db.exec('DELETE FROM answers; DELETE FROM questions;'),
  all:       () => db.exec('DELETE FROM answers; DELETE FROM questions; DELETE FROM games;'),
};

if (!actions[mode]) {
  console.log('Usage: node reset.mjs counts | scores | questions | all');
  process.exit(1);
}

actions[mode]();
console.log(`Done (${mode}). Now: ${n('SELECT COUNT(*) c FROM questions')} questions, ${n('SELECT COUNT(*) c FROM answers')} answers, ${n('SELECT COUNT(*) c FROM games')} games.`);