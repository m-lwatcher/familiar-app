#!/usr/bin/env node
/**
 * Familiar — Per-User Daemon
 * 
 * One instance per user. Runs every 60 seconds.
 * Checks tweet queue, meme queue, mentions.
 * Usage: node user-daemon.js <userId>
 */

const { loadUser } = require('./user-manager');
const { checkTweetQueue, checkReplies } = require('./posting-engine');

const userId = process.argv[2];
if (!userId) {
  console.log('Usage: node user-daemon.js <userId>');
  process.exit(1);
}

const POLL_MS = 60 * 1000;
let mentionTick = 0;

async function poll() {
  const user = loadUser(userId);
  if (!user || !user.status.active) {
    console.log(`[${userId}] User not found or inactive. Exiting.`);
    process.exit(0);
  }

  console.log(`[${userId}] polling at ${new Date().toISOString()}`);

  // Tweet queue every cycle
  checkTweetQueue(user);

  // Mentions every 5 cycles (5 min)
  mentionTick++;
  if (mentionTick % 5 === 0) {
    await checkReplies(user);
  }
}

console.log(`[${userId}] Familiar daemon starting...`);
poll();
setInterval(poll, POLL_MS);

process.on('SIGTERM', () => {
  console.log(`[${userId}] Shutting down.`);
  process.exit(0);
});
