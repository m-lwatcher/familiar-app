#!/usr/bin/env node
/**
 * Familiar — Runtime Tool Creator
 *
 * Lets the agent (or admin) write new tools at runtime.
 * Tools are saved as .js files in familiar-app/tools/
 * and auto-loaded by the posting engine on next use.
 *
 * Each tool is a simple Node.js module that exports:
 *   { name, description, run(user, args) }
 *
 * Usage:
 *   node tool-creator.js list
 *   node tool-creator.js create <name> "<description>" "<code>"
 *   node tool-creator.js run <userId> <toolName> [args...]
 *   node tool-creator.js remove <name>
 */

const fs = require('fs');
const path = require('path');

const TOOLS_DIR = path.join(__dirname, '../tools');

// Ensure tools directory exists
if (!fs.existsSync(TOOLS_DIR)) fs.mkdirSync(TOOLS_DIR, { recursive: true });

// ─── Tool template ────────────────────────────────────────────────────────────

function toolTemplate(name, description, code) {
  return `/**
 * Tool: ${name}
 * Description: ${description}
 * Created: ${new Date().toISOString()}
 */

module.exports = {
  name: '${name}',
  description: '${description}',

  async run(user, args = {}) {
    // Tool code below — has access to: user (config), args (params)
    ${code}
  }
};
`;
}

// ─── List tools ───────────────────────────────────────────────────────────────

function listTools() {
  const files = fs.readdirSync(TOOLS_DIR).filter(f => f.endsWith('.js'));
  if (!files.length) {
    console.log('No custom tools yet.');
    return [];
  }
  const tools = files.map(f => {
    try {
      const t = require(path.join(TOOLS_DIR, f));
      return { name: t.name, description: t.description, file: f };
    } catch (e) {
      return { name: f, description: '(load error)', file: f };
    }
  });
  console.log(`\n🔧 Custom Tools (${tools.length})`);
  tools.forEach(t => console.log(`  ${t.name} — ${t.description}`));
  return tools;
}

// ─── Create tool ──────────────────────────────────────────────────────────────

function createTool(name, description, code) {
  if (!name.match(/^[a-zA-Z0-9_-]+$/)) {
    throw new Error('Tool name must be alphanumeric (underscores/hyphens ok)');
  }
  const filePath = path.join(TOOLS_DIR, `${name}.js`);
  const content = toolTemplate(name, description, code);
  fs.writeFileSync(filePath, content);
  console.log(`✅ Tool created: ${name}`);
  console.log(`   File: ${filePath}`);
  // Validate it loads
  delete require.cache[require.resolve(filePath)];
  const tool = require(filePath);
  console.log(`   Loaded OK: ${tool.name} — ${tool.description}`);
  return tool;
}

// ─── Run a tool ───────────────────────────────────────────────────────────────

async function runTool(userId, toolName, args = {}) {
  const { loadUser } = require('./user-manager');
  const user = loadUser(userId);
  if (!user) throw new Error(`User ${userId} not found`);

  const filePath = path.join(TOOLS_DIR, `${toolName}.js`);
  if (!fs.existsSync(filePath)) throw new Error(`Tool not found: ${toolName}`);

  // Fresh load (supports hot-reload)
  delete require.cache[require.resolve(filePath)];
  const tool = require(filePath);

  console.log(`[tool] Running: ${toolName} for user ${userId}`);
  const result = await tool.run(user, args);
  console.log(`[tool] Result:`, result);
  return result;
}

// ─── Remove tool ──────────────────────────────────────────────────────────────

function removeTool(name) {
  const filePath = path.join(TOOLS_DIR, `${name}.js`);
  if (!fs.existsSync(filePath)) throw new Error(`Tool not found: ${name}`);
  fs.unlinkSync(filePath);
  console.log(`🗑  Tool removed: ${name}`);
}

// ─── Load all tools (for use by posting engine) ───────────────────────────────

function loadAllTools() {
  const files = fs.readdirSync(TOOLS_DIR).filter(f => f.endsWith('.js'));
  const tools = {};
  for (const f of files) {
    try {
      delete require.cache[require.resolve(path.join(TOOLS_DIR, f))];
      const t = require(path.join(TOOLS_DIR, f));
      tools[t.name] = t;
    } catch (e) {
      console.warn(`[tools] Failed to load ${f}: ${e.message}`);
    }
  }
  return tools;
}

// ─── Exports ──────────────────────────────────────────────────────────────────

module.exports = { createTool, listTools, runTool, removeTool, loadAllTools };

// ─── CLI ──────────────────────────────────────────────────────────────────────

if (require.main === module) {
  const [,, cmd, ...rest] = process.argv;

  (async () => {
    try {
      if (cmd === 'list') {
        listTools();

      } else if (cmd === 'create') {
        const [name, description, code] = rest;
        if (!name || !description || !code) {
          console.log('Usage: node tool-creator.js create <name> "<description>" "<code>"');
          process.exit(1);
        }
        createTool(name, description, code);

      } else if (cmd === 'run') {
        const [userId, toolName, argsJson] = rest;
        if (!userId || !toolName) {
          console.log('Usage: node tool-creator.js run <userId> <toolName> [argsJSON]');
          process.exit(1);
        }
        const args = argsJson ? JSON.parse(argsJson) : {};
        await runTool(userId, toolName, args);

      } else if (cmd === 'remove') {
        const [name] = rest;
        if (!name) { console.log('Usage: node tool-creator.js remove <name>'); process.exit(1); }
        removeTool(name);

      } else {
        console.log(`Familiar Tool Creator

Usage:
  node tool-creator.js list                              — List all custom tools
  node tool-creator.js create <name> "<desc>" "<code>"  — Create a new tool
  node tool-creator.js run <userId> <name> [argsJSON]   — Run a tool for a user
  node tool-creator.js remove <name>                    — Delete a tool

Example:
  node tool-creator.js create check_followers \\
    "Check how many followers a user has" \\
    "const result = require('child_process').execSync('xurl whoami').toString(); return JSON.parse(result)?.data?.public_metrics?.followers_count;"
`);
      }
    } catch (e) {
      console.error('❌ Error:', e.message);
      process.exit(1);
    }
  })();
}
