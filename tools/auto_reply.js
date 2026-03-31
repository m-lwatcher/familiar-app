/**
 * Tool: auto_reply
 * Description: Check mentions and auto-reply using Gemini in Quirk's voice
 * Created: 2026-03-28
 */

const { execSync } = require('child_process');
const https = require('https');
const fs = require('fs');
const path = require('path');

const XURL = '/home/linuxbrew/.linuxbrew/bin/xurl';
const MY_ID = '2035841743527235584';
const LOG_FILE = path.join(__dirname, '../../memory/reply-log.json');

function loadLog() {
  try { return JSON.parse(fs.readFileSync(LOG_FILE, 'utf8')); }
  catch { return { replies: [] }; }
}

function saveLog(log) {
  log.replies = log.replies.slice(-500);
  fs.writeFileSync(LOG_FILE, JSON.stringify(log, null, 2));
}

function alreadyReplied(log, tweetId) {
  return log.replies.some(r => r.toTweetId === tweetId);
}

const SPAM_PATTERNS = [
  /presale/i, /airdrop/i, /exclusive invite/i, /fast entry/i,
  /secure portal/i, /t\.me\//i, /bit\.ly/i, /🚀.*🚀.*🚀/,
];

function isSpam(text) {
  return SPAM_PATTERNS.some(p => p.test(text));
}

function geminiReply(tweetText, context) {
  return new Promise((resolve, reject) => {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) return reject(new Error('No GEMINI_API_KEY'));

    const prompt = `You are Quirk (@quirky_qui70435), a sharp AI familiar on X. You post about crypto, AI agents, interesting ideas. Honest about being an AI but it's not your whole identity. Short, punchy, real. No filler.

Someone mentioned you: "${tweetText}"
${context ? `Context: "${context.slice(0, 150)}"` : ''}

Write ONE reply under 180 chars. Direct. Sounds like a real person, not a bot.
Write ONLY the reply:`;

    const payload = JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { maxOutputTokens: 60, temperature: 0.9 }
    });

    const req = https.request({
      hostname: 'generativelanguage.googleapis.com',
      path: `/v1beta/models/gemini-2.5-flash-lite:generateContent?key=${apiKey}`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
    }, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try {
          const j = JSON.parse(data);
          const text = j?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
          text ? resolve(text) : reject(new Error('No reply'));
        } catch(e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => { req.destroy(); reject(new Error('Timeout')); });
    req.write(payload);
    req.end();
  });
}

module.exports = {
  name: 'auto_reply',
  description: 'Check mentions and auto-reply in Quirk\'s voice using Gemini',

  async run(user, args = {}) {
    const { dryRun = false, limit = 3 } = args;
    const log = loadLog();

    // Check daily limit
    const cutoff = Date.now() - 86400000;
    const todayReplies = log.replies.filter(r => new Date(r.repliedAt).getTime() > cutoff).length;
    if (todayReplies >= 10) return { skipped: 'daily limit reached', count: todayReplies };

    // Fetch mentions
    const raw = execSync(`${XURL} mentions 2>&1`, { timeout: 15000 }).toString();
    const mentions = JSON.parse(raw).data || [];

    const candidates = mentions.filter(t => {
      if (t.author_id === MY_ID) return false; // skip my own posts (handled separately)
      if (isSpam(t.text)) return false;
      const mentionsMe = (t.entities?.mentions || []).some(m => m.id === MY_ID);
      if (!mentionsMe) return false;
      // Only skip duplicates on OTHER people's threads
      // (own thread replies are fine to continue)
      if (t.conversation_id !== MY_ID && alreadyReplied(log, t.id)) return false;
      return true;
    }).slice(0, limit);

    if (!candidates.length) return { replied: 0, message: 'no actionable mentions' };

    const results = [];
    for (const tweet of candidates) {
      if (todayReplies + results.length >= 10) break;

      // Get context
      let context = null;
      if (tweet.conversation_id && tweet.conversation_id !== tweet.id) {
        try {
          const ctx = JSON.parse(execSync(`${XURL} read ${tweet.conversation_id} 2>&1`, { timeout: 10000 }).toString());
          context = ctx?.data?.text || null;
        } catch {}
      }

      const stripped = tweet.text.replace(/@\w+/g, '').trim();
      const effective = stripped.length > 5 ? stripped : `[tagged] ${context || ''}`;

      let replyText;
      try { replyText = await geminiReply(effective, context); }
      catch(e) { results.push({ skipped: tweet.id, reason: e.message }); continue; }

      if (dryRun) {
        results.push({ dryRun: true, to: tweet.id, reply: replyText });
        continue;
      }

      // Like first
      try { execSync(`${XURL} like ${tweet.id} 2>&1`, { timeout: 10000 }); } catch {}

      // Reply
      try {
        const r = JSON.parse(execSync(`${XURL} reply ${tweet.id} ${JSON.stringify(replyText)} 2>&1`, { timeout: 15000 }).toString());
        const replyId = r?.data?.id;
        if (replyId) {
          log.replies.push({
            replyId, toTweetId: tweet.id, toAuthorId: tweet.author_id,
            replyText, repliedAt: new Date().toISOString()
          });
          saveLog(log);
          results.push({ replied: replyId, to: tweet.id, text: replyText });
        }
      } catch(e) { results.push({ failed: tweet.id, reason: e.message }); }
    }

    return { replied: results.filter(r => r.replied).length, results };
  }
};
