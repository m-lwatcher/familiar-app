#!/usr/bin/env node
/**
 * Familiar — Per-User Posting Engine
 * 
 * Wraps tweet/meme/reply logic for a specific user.
 * Uses their X API keys, their queues, their rate limits.
 * Called by the user daemon every 60 seconds.
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const https = require('https');

const { loadUser, userDir, getPendingItems, getQueue, saveQueue, getUserStats } = require('./user-manager');

const XURL = '/home/linuxbrew/.linuxbrew/bin/xurl';
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

// ─── X API calls using user's credentials ────────────────────────────────────

function xurlForUser(user, args) {
  // Write a temp xurl config for this user's credentials
  const tmpConfig = `/tmp/xurl-${user.id}.yaml`;
  
  if (user.xApi.consumerKey) {
    // OAuth1 config
    const yaml = `default:
  default_account: main
  accounts:
    main:
      consumer_key: "${user.xApi.consumerKey}"
      consumer_secret: "${user.xApi.consumerSecret}"
      access_token: "${user.xApi.accessToken}"
      access_token_secret: "${user.xApi.accessTokenSecret}"
`;
    fs.writeFileSync(tmpConfig, yaml);
  }

  const env = {
    ...process.env,
    XURL_CONFIG: tmpConfig,
  };

  return execSync(`${XURL} ${args}`, { env, timeout: 30000 }).toString();
}

// ─── Spam detection ───────────────────────────────────────────────────────────

const SPAM_PATTERNS = [
  /presale/i, /exclusive invite/i, /fast entry/i, /protocol enhancement/i,
  /secure portal/i, /airdrop/i, /t\.me\//i, /bit\.ly|tinyurl/i, /🚀.*🚀.*🚀/,
];

function isSpam(tweet) {
  for (const p of SPAM_PATTERNS) if (p.test(tweet.text)) return true;
  if ((tweet.entities?.mentions || []).length > 4) return true;
  return false;
}

// ─── Rate limit checks ────────────────────────────────────────────────────────

function isQuietHours(user) {
  const offset = -5; // CT — could make per-user
  const now = new Date();
  now.setHours(now.getHours() + offset);
  const h = now.getHours();
  return h >= user.settings.quietStartHour && h < user.settings.quietEndHour;
}

function countToday(user, logFile, field) {
  try {
    const p = path.join(userDir(user.id), logFile);
    const log = JSON.parse(fs.readFileSync(p, 'utf8'));
    const cutoff = Date.now() - 86400000;
    return (log[field] || []).filter(e =>
      new Date(e.postedAt || e.repliedAt).getTime() > cutoff
    ).length;
  } catch { return 0; }
}

// ─── Post a tweet ─────────────────────────────────────────────────────────────

function postTweet(user, text, replyTo = null) {
  const cmd = replyTo
    ? `reply ${replyTo} ${JSON.stringify(text)}`
    : `post ${JSON.stringify(text)}`;
  
  const result = xurlForUser(user, cmd);
  const data = JSON.parse(result);
  return data?.data?.id;
}

// ─── Check tweet queue ────────────────────────────────────────────────────────

function checkTweetQueue(user) {
  if (isQuietHours(user)) return;
  
  const daily = countToday(user, 'logs/tweet-log.json', 'tweets');
  if (daily >= user.settings.maxTweetsPerDay) return;

  const pending = getPendingItems(user.id, 'tweets');
  if (!pending.length) return;

  const ready = pending.find(i => {
    if (i.scheduledAt) return new Date(i.scheduledAt).getTime() <= Date.now();
    return true;
  });
  if (!ready) return;

  // Approval mode — add to approval queue instead of posting
  if (user.settings.approvalMode && !ready.approved) {
    addToApprovalQueue(user, 'tweet', ready);
    return;
  }

  try {
    const tweetId = postTweet(user, ready.text, ready.replyTo);
    if (tweetId) {
      logTweet(user, ready, tweetId);
      ready.posted = true;
      ready.postedAt = new Date().toISOString();
      ready.tweetId = tweetId;
      const q = getQueue(user.id, 'tweets');
      saveQueue(user.id, 'tweets', q);
      console.log(`[${user.id}] ✅ Tweet posted: ${tweetId}`);
    }
  } catch (e) {
    console.log(`[${user.id}] ❌ Tweet failed: ${e.message?.slice(0, 80)}`);
  }
}

// ─── Log tweet ────────────────────────────────────────────────────────────────

function logTweet(user, item, tweetId) {
  const p = path.join(userDir(user.id), 'logs/tweet-log.json');
  const log = JSON.parse(fs.readFileSync(p, 'utf8'));
  log.tweets.push({
    id: tweetId,
    text: item.text,
    postedAt: new Date().toISOString(),
    source: item.source || 'queue',
  });
  log.tweets = log.tweets.slice(-200);
  fs.writeFileSync(p, JSON.stringify(log, null, 2));
}

// ─── Approval queue ───────────────────────────────────────────────────────────

function addToApprovalQueue(user, type, item) {
  const p = path.join(userDir(user.id), 'state/approval-queue.json');
  let queue = [];
  try { queue = JSON.parse(fs.readFileSync(p, 'utf8')); } catch {}
  
  // Don't double-add
  if (queue.find(i => i.id === item.id)) return;
  
  queue.push({ ...item, type, addedAt: new Date().toISOString() });
  queue = queue.slice(-50);
  fs.writeFileSync(p, JSON.stringify(queue, null, 2));
  console.log(`[${user.id}] 📋 Added to approval queue: "${item.text?.slice(0, 50)}"`);
}

function getApprovalQueue(userId) {
  const p = path.join(userDir(userId), 'state/approval-queue.json');
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); }
  catch { return []; }
}

function approveItem(userId, itemId) {
  const p = path.join(userDir(userId), 'state/approval-queue.json');
  let queue = [];
  try { queue = JSON.parse(fs.readFileSync(p, 'utf8')); } catch {}
  
  const item = queue.find(i => i.id === itemId);
  if (!item) return false;
  
  // Move to appropriate queue with approved flag
  const user = loadUser(userId);
  const queueType = item.type === 'tweet' ? 'tweets' : 'memes';
  const q = getQueue(userId, queueType);
  const qItem = q.items.find(i => i.id === itemId);
  if (qItem) {
    qItem.approved = true;
  }
  saveQueue(userId, queueType, q);
  
  // Remove from approval queue
  queue = queue.filter(i => i.id !== itemId);
  fs.writeFileSync(p, JSON.stringify(queue, null, 2));
  
  console.log(`[${userId}] ✅ Approved: ${itemId}`);
  return true;
}

// ─── Generate reply using Gemini ──────────────────────────────────────────────

function getSoul(user) {
  try {
    const soulPath = path.join(userDir(user.id), 'soul.md');
    if (fs.existsSync(soulPath)) return fs.readFileSync(soulPath, 'utf8');
  } catch {}
  // Fallback to basic personality
  return `Voice: ${user.personality.voice}\nTopics: ${user.personality.topics.join(', ')}\nStyle: ${user.personality.style}`;
}

function generateReply(user, tweetText, context) {
  const soul = getSoul(user);

  const prompt = `You are ghostwriting a reply for someone on X (Twitter). Here is their voice profile:

${soul}

Someone mentioned them: "${tweetText}"
${context ? `Context (what they replied to): "${context.slice(0, 200)}"` : ''}

Write ONE reply under 200 chars in their exact voice. No filler openers. No "Great point!" or "Interesting!". 
Write as THEM, not as an AI assistant. Direct, real, matches their tone exactly.
Write ONLY the reply text, nothing else:`;

  const payload = JSON.stringify({
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: { maxOutputTokens: 60, temperature: 0.9 }
  });

  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: 'generativelanguage.googleapis.com',
      path: `/v1beta/models/gemini-2.5-flash-lite:generateContent?key=${GEMINI_API_KEY}`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
    }, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try {
          const j = JSON.parse(data);
          const text = j?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
          if (!text) reject(new Error('No reply generated'));
          else resolve(text);
        } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => { req.destroy(); reject(new Error('Timeout')); });
    req.write(payload);
    req.end();
  });
}

// ─── Check mentions + reply ───────────────────────────────────────────────────

async function checkReplies(user) {
  if (isQuietHours(user)) return;
  
  const daily = countToday(user, 'logs/reply-log.json', 'replies');
  if (daily >= user.settings.maxRepliesPerDay) return;

  try {
    const result = xurlForUser(user, 'mentions -n 20');
    const data = JSON.parse(result);
    const mentions = data.data || [];
    
    const p = path.join(userDir(user.id), 'logs/reply-log.json');
    const log = JSON.parse(fs.readFileSync(p, 'utf8'));
    
    const candidates = mentions.filter(tweet => {
      if (isSpam(tweet)) return false;
      if (log.replies.some(r => r.toTweetId === tweet.id)) return false;
      if (tweet.author_id === user.xApi.myUserId) return false;
      const mentionsUser = (tweet.entities?.mentions || []).some(m => m.id === user.xApi.myUserId);
      if (!mentionsUser) return false;
      return true;
    });

    for (const tweet of candidates.slice(0, 3)) {
      const strippedText = tweet.text.replace(/@\w+/g, '').trim();
      let context = null;
      if (tweet.conversation_id && tweet.conversation_id !== tweet.id) {
        try {
          const ctxResult = xurlForUser(user, `read ${tweet.conversation_id}`);
          context = JSON.parse(ctxResult)?.data?.text || null;
        } catch {}
      }

      const effectiveTweet = strippedText.length > 5 ? tweet : { ...tweet, text: `[tagged into conversation] ${context || ''}` };

      let replyText;
      try { replyText = await generateReply(user, effectiveTweet.text, context); }
      catch (e) { console.log(`[${user.id}] Reply gen failed: ${e.message}`); continue; }

      if (user.settings.approvalMode) {
        addToApprovalQueue(user, 'reply', { ...tweet, replyText, context });
        continue;
      }

      try {
        const replyResult = xurlForUser(user, `reply ${tweet.id} ${JSON.stringify(replyText)}`);
        const replyId = JSON.parse(replyResult)?.data?.id;
        if (replyId) {
          log.replies.push({
            replyId, toTweetId: tweet.id, toAuthorId: tweet.author_id,
            replyText, repliedAt: new Date().toISOString(),
          });
          log.replies = log.replies.slice(-500);
          fs.writeFileSync(p, JSON.stringify(log, null, 2));
          console.log(`[${user.id}] ✅ Replied: ${replyId}`);
        }
      } catch (e) {
        console.log(`[${user.id}] Reply post failed: ${e.message?.slice(0, 80)}`);
      }
    }
  } catch (e) {
    console.log(`[${user.id}] Mentions fetch failed: ${e.message?.slice(0, 80)}`);
  }
}

// ─── Exports ──────────────────────────────────────────────────────────────────

module.exports = {
  checkTweetQueue, checkReplies, postTweet,
  getApprovalQueue, approveItem, addToApprovalQueue,
  isQuietHours, countToday,
};
