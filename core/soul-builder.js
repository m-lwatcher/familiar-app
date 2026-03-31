#!/usr/bin/env node
/**
 * Familiar — Soul Builder
 *
 * Pulls a user's last 200 tweets via X API, analyzes their voice
 * using Gemini, and generates a rich soul.md that the posting engine
 * uses to write in their style.
 *
 * Usage:
 *   node soul-builder.js build <userId>
 *   node soul-builder.js preview <userId>
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const { execSync } = require('child_process');
const { loadUser, saveUser, userDir } = require('./user-manager');

const XURL = '/home/linuxbrew/.linuxbrew/bin/xurl';
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

// ─── Fetch user's tweets ──────────────────────────────────────────────────────

function fetchUserTweets(user, count = 200) {
  const tmpConfig = `/tmp/xurl-${user.id}.yaml`;

  if (user.xApi.consumerKey) {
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

  const env = { ...process.env, XURL_CONFIG: tmpConfig };

  // Fetch their own timeline
  const result = execSync(
    `${XURL} /2/users/${user.xApi.myUserId}/tweets` +
    `?max_results=100&tweet.fields=text,created_at,public_metrics` +
    `&exclude=retweets,replies`,
    { env, timeout: 30000 }
  ).toString();

  const data = JSON.parse(result);
  return data.data || [];
}

// ─── Call Gemini to analyze voice ────────────────────────────────────────────

function geminiAnalyze(prompt) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { maxOutputTokens: 1500, temperature: 0.4 }
    });

    const req = https.request({
      hostname: 'generativelanguage.googleapis.com',
      path: `/v1beta/models/gemini-2.5-flash-lite:generateContent?key=${GEMINI_API_KEY}`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      }
    }, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try {
          const j = JSON.parse(data);
          const text = j?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
          if (!text) reject(new Error('No response from Gemini'));
          else resolve(text);
        } catch (e) { reject(e); }
      });
    });

    req.on('error', reject);
    req.setTimeout(30000, () => { req.destroy(); reject(new Error('Timeout')); });
    req.write(payload);
    req.end();
  });
}

// ─── Build soul from tweets ───────────────────────────────────────────────────

async function buildSoul(userId) {
  const user = loadUser(userId);
  if (!user) throw new Error(`User ${userId} not found`);

  console.log(`\n🔍 Fetching tweets for @${user.xApi.myHandle}...`);
  let tweets = [];

  try {
    tweets = fetchUserTweets(user);
    console.log(`   Found ${tweets.length} tweets`);
  } catch (e) {
    console.log(`   ⚠️  Could not fetch tweets: ${e.message}`);
    console.log(`   Building soul from personality settings only...`);
  }

  // Format tweets for analysis
  const tweetSample = tweets
    .slice(0, 100)
    .map(t => `"${t.text.replace(/\n/g, ' ')}"`)
    .join('\n');

  const hasTweets = tweets.length > 0;

  const analysisPrompt = hasTweets
    ? `You are analyzing someone's Twitter/X writing style to create a detailed voice profile.

Here are up to 100 of their recent original tweets (no retweets, no replies):

${tweetSample}

Analyze these tweets and produce a JSON object with these exact fields:
{
  "voice": "2-3 sentence description of their writing voice and personality",
  "topics": ["topic1", "topic2", "topic3", "topic4", "topic5"],
  "avoid": ["thing1", "thing2"],
  "style": "1-2 sentences on their posting style (length, punctuation, hashtags, emoji use, etc)",
  "signature_phrases": ["phrase or pattern they use", "another one"],
  "tone": "one word: e.g. sarcastic / optimistic / analytical / raw / playful",
  "avg_length": "short/medium/long",
  "emoji_usage": "none/rare/moderate/heavy",
  "hashtag_usage": "none/rare/moderate/heavy",
  "best_examples": ["paste 3 of their best tweets verbatim here"]
}

Return ONLY valid JSON, no markdown, no explanation.`
    : `Create a voice profile JSON for a social media user with these personality settings:
Name: ${user.profile.name}
Voice: ${user.personality.voice}
Topics: ${user.personality.topics.join(', ')}
Avoid: ${user.personality.avoid.join(', ')}
Style: ${user.personality.style}

Return this JSON:
{
  "voice": "expanded description",
  "topics": ["topic1", "topic2", "topic3"],
  "avoid": ["thing1", "thing2"],
  "style": "posting style description",
  "signature_phrases": [],
  "tone": "one word",
  "avg_length": "short/medium/long",
  "emoji_usage": "none/rare/moderate/heavy",
  "hashtag_usage": "none/rare/moderate/heavy",
  "best_examples": []
}
Return ONLY valid JSON.`;

  console.log(`\n🧠 Analyzing voice with Gemini...`);
  const raw = await geminiAnalyze(analysisPrompt);

  let analysis;
  try {
    // Strip markdown code fences if present
    const cleaned = raw.replace(/^```json?\n?/, '').replace(/\n?```$/, '').trim();
    analysis = JSON.parse(cleaned);
  } catch (e) {
    throw new Error(`Failed to parse Gemini response: ${e.message}\n\nRaw: ${raw.slice(0, 300)}`);
  }

  // Build soul.md
  const soul = generateSoulMd(user, analysis, tweets.length);

  // Save it
  const soulPath = path.join(userDir(userId), 'soul.md');
  fs.writeFileSync(soulPath, soul);

  // Update user personality from analysis
  user.personality.voice = analysis.voice;
  user.personality.topics = analysis.topics || user.personality.topics;
  user.personality.avoid = analysis.avoid || user.personality.avoid;
  user.personality.style = analysis.style;
  user.personality.tone = analysis.tone;
  user.personality.avgLength = analysis.avg_length;
  user.personality.emojiUsage = analysis.emoji_usage;
  user.personality.hashtagUsage = analysis.hashtag_usage;
  user.personality.signaturePhrases = analysis.signature_phrases || [];
  user.personality.bestExamples = analysis.best_examples || [];
  user.personality.soulBuiltAt = new Date().toISOString();
  user.personality.tweetsSampled = tweets.length;
  saveUser(user);

  console.log(`\n✅ Soul built for @${user.xApi.myHandle || user.profile.name}`);
  console.log(`   Saved to: ${soulPath}`);
  console.log(`   Tone: ${analysis.tone} | Length: ${analysis.avg_length} | Emoji: ${analysis.emoji_usage}`);
  console.log(`   Topics: ${(analysis.topics || []).join(', ')}`);

  return { soul, analysis };
}

// ─── Generate soul.md markdown ────────────────────────────────────────────────

function generateSoulMd(user, analysis, tweetCount) {
  const examples = (analysis.best_examples || []).length > 0
    ? `\n## Best Examples (Real Tweets)\n${analysis.best_examples.map(e => `> "${e}"`).join('\n')}\n`
    : '';

  const phrases = (analysis.signature_phrases || []).length > 0
    ? `\n## Signature Phrases & Patterns\n${analysis.signature_phrases.map(p => `- ${p}`).join('\n')}\n`
    : '';

  return `# Soul — ${user.profile.name} (@${user.xApi.myHandle || '?'})
*Built ${new Date().toLocaleDateString()} from ${tweetCount > 0 ? `${tweetCount} real tweets` : 'personality settings'}*

## Voice
${analysis.voice}

## Tone
${analysis.tone}

## Topics I care about
${(analysis.topics || []).map(t => `- ${t}`).join('\n')}

## Topics I avoid
${(analysis.avoid || []).map(t => `- ${t}`).join('\n')}

## Posting Style
${analysis.style}

## Format Habits
- Average length: ${analysis.avg_length}
- Emoji usage: ${analysis.emoji_usage}
- Hashtag usage: ${analysis.hashtag_usage}
${phrases}${examples}
## Instructions for AI
When writing as this person:
1. Match their tone exactly: ${analysis.tone}
2. Keep posts ${analysis.avg_length} length
3. Use emoji ${analysis.emoji_usage === 'none' ? 'never' : analysis.emoji_usage === 'rare' ? 'only occasionally' : 'as they naturally would'}
4. ${analysis.hashtag_usage === 'none' || analysis.hashtag_usage === 'rare' ? 'Avoid hashtags unless very relevant' : 'Use hashtags naturally as they would'}
5. Never start with filler like "Just", "Wow", "Honestly", "I think"
6. Write what THEY would say, not what an AI thinks sounds good
7. If unsure, be more direct and less polished — real people aren't perfect

---
*Edit this file to refine the voice. Rebuild anytime with: node soul-builder.js build ${user.id}*
`;
}

// ─── Preview soul ─────────────────────────────────────────────────────────────

function previewSoul(userId) {
  const soulPath = path.join(userDir(userId), 'soul.md');
  if (!fs.existsSync(soulPath)) {
    console.log(`No soul.md found for ${userId}. Run: node soul-builder.js build ${userId}`);
    return;
  }
  console.log(fs.readFileSync(soulPath, 'utf8'));
}

// ─── Exports ──────────────────────────────────────────────────────────────────

module.exports = { buildSoul, generateSoulMd };

// ─── CLI ──────────────────────────────────────────────────────────────────────

if (require.main === module) {
  const [,, cmd, userId] = process.argv;

  if (cmd === 'build' && userId) {
    buildSoul(userId)
      .then(({ analysis }) => {
        console.log('\n📋 Analysis summary:');
        console.log(JSON.stringify(analysis, null, 2));
      })
      .catch(e => { console.error('❌ Error:', e.message); process.exit(1); });

  } else if (cmd === 'preview' && userId) {
    previewSoul(userId);

  } else {
    console.log(`Familiar Soul Builder

Usage:
  node soul-builder.js build <userId>     — Fetch tweets + analyze voice + save soul.md
  node soul-builder.js preview <userId>   — Print current soul.md

What it does:
  1. Fetches up to 100 original tweets from the user's X account
  2. Sends them to Gemini for voice analysis
  3. Generates a detailed soul.md with tone, style, examples
  4. Updates the user's personality profile
  5. The posting engine uses soul.md when generating tweets/replies
`);
  }
}
