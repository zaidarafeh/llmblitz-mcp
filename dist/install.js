"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.install = install;
const fs = __importStar(require("fs"));
const http = __importStar(require("http"));
const os = __importStar(require("os"));
const path = __importStar(require("path"));
const readline = __importStar(require("readline"));
const BASE_URL = 'https://llmblitz.io';
// ── Config file locations ─────────────────────────────────────────────────────
function claudeDesktopConfigPath() {
    switch (process.platform) {
        case 'darwin':
            return path.join(os.homedir(), 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
        case 'win32':
            return path.join(process.env.APPDATA ?? os.homedir(), 'Claude', 'claude_desktop_config.json');
        case 'linux':
            return path.join(os.homedir(), '.config', 'Claude', 'claude_desktop_config.json');
        default:
            return null;
    }
}
function claudeCodeConfigPath() {
    return path.join(os.homedir(), '.claude', 'settings.json');
}
// ── Config read/write ─────────────────────────────────────────────────────────
function readJson(filePath) {
    try {
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
    catch {
        return {};
    }
}
function writeJson(filePath, data) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
}
function injectServer(config, apiKey, anthropicKey) {
    const mcpServers = (config.mcpServers ?? {});
    mcpServers['llmblitz'] = {
        command: 'npx',
        args: ['llmblitz-mcp'],
        env: { LLMBLITZ_API_KEY: apiKey, LLMBLITZ_ANTHROPIC_KEY: anthropicKey },
    };
    return { ...config, mcpServers };
}
// ── Prompt helper ─────────────────────────────────────────────────────────────
function prompt(question) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    return new Promise(resolve => rl.question(question, ans => { rl.close(); resolve(ans.trim()); }));
}
// ── Open browser (best-effort) ────────────────────────────────────────────────
function openBrowser(url) {
    try {
        const { execSync } = require('child_process');
        const cmd = process.platform === 'darwin' ? 'open'
            : process.platform === 'win32' ? 'start'
                : 'xdg-open';
        execSync(`${cmd} "${url}"`, { stdio: 'ignore' });
    }
    catch { /* silent — URL is printed anyway */ }
}
// ── Local callback server ─────────────────────────────────────────────────────
// Starts a temporary HTTP server on a random port. The /mcp-connect page POSTs
// the API key back to it once the user signs in, so the installer never needs
// the user to manually copy-paste anything.
function startCallbackServer() {
    return new Promise((resolve, reject) => {
        let resolveKey;
        let rejectKey;
        const keyPromise = new Promise((res, rej) => {
            resolveKey = res;
            rejectKey = rej;
        });
        const server = http.createServer((req, res) => {
            res.setHeader('Access-Control-Allow-Origin', 'https://llmblitz.io');
            res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
            res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
            if (req.method === 'OPTIONS') {
                res.writeHead(204);
                res.end();
                return;
            }
            if (req.method === 'POST' && req.url === '/callback') {
                let body = '';
                req.on('data', (chunk) => { body += chunk.toString(); });
                req.on('end', () => {
                    try {
                        const parsed = JSON.parse(body);
                        const apiKey = parsed.api_key ?? '';
                        if (!apiKey.startsWith('blitz_live_')) {
                            res.writeHead(400);
                            res.end('Invalid key');
                            return;
                        }
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ ok: true }));
                        server.close();
                        resolveKey(apiKey);
                    }
                    catch {
                        res.writeHead(400);
                        res.end('Bad request');
                    }
                });
            }
            else {
                res.writeHead(404);
                res.end();
            }
        });
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            resolve({ port: addr.port, waitForKey: () => keyPromise });
        });
        // Shut down and reject if nothing arrives within 5 minutes
        setTimeout(() => {
            server.close();
            rejectKey(new Error('timeout'));
        }, 5 * 60 * 1000);
    });
}
// ── Installer ─────────────────────────────────────────────────────────────────
async function install() {
    console.log('\n╔══════════════════════════════════════╗');
    console.log('║     LLMBlitz MCP Installer           ║');
    console.log('╚══════════════════════════════════════╝\n');
    // Step 1: Start local callback server and open browser
    let apiKey;
    try {
        const { port, waitForKey } = await startCallbackServer();
        const connectUrl = `${BASE_URL}/mcp-connect?callback_port=${port}`;
        console.log(`Opening ${connectUrl} in your browser…\n`);
        openBrowser(connectUrl);
        console.log(`If the browser didn't open, visit:\n  ${connectUrl}\n`);
        console.log('Sign in and your key will be sent to the installer automatically.');
        console.log('Waiting… (times out in 5 minutes)\n');
        apiKey = await waitForKey();
        console.log('✓ Key received.\n');
    }
    catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg === 'timeout') {
            console.error('\nTimed out waiting for authorization. Run the installer again to retry.\n');
        }
        else {
            console.error(`\nAuthorization failed: ${msg}\n`);
        }
        process.exit(1);
    }
    // Step 2: Anthropic key — detect from environment first, only ask if missing
    let anthropicKey = process.env.ANTHROPIC_API_KEY ?? '';
    if (anthropicKey) {
        console.log(`✓ Found ANTHROPIC_API_KEY in environment — using it for compliance auditing and hardening.`);
    }
    else {
        console.log('─────────────────────────────────────────');
        console.log('Anthropic API key not found in environment.');
        console.log('Used for instruction compliance auditing and prompt hardening.');
        console.log('Runs on your key — usage goes to your Anthropic account.\n');
        anthropicKey = await prompt('Anthropic API key (sk-ant-...): ');
        if (!anthropicKey || !anthropicKey.startsWith('sk-ant-')) {
            console.error('\nInvalid Anthropic key — keys start with "sk-ant-". Please try again.\n');
            process.exit(1);
        }
    }
    // Step 3: Write config files
    const targets = [];
    const desktopPath = claudeDesktopConfigPath();
    if (desktopPath)
        targets.push({ label: 'Claude Desktop', filePath: desktopPath });
    targets.push({ label: 'Claude Code (global)', filePath: claudeCodeConfigPath() });
    console.log('\nWriting MCP config to:');
    for (const { label, filePath } of targets) {
        try {
            const existing = readJson(filePath);
            const updated = injectServer(existing, apiKey, anthropicKey);
            writeJson(filePath, updated);
            console.log(`  ✓ ${label}: ${filePath}`);
        }
        catch (err) {
            console.warn(`  ✗ ${label}: could not write — ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    // Step 4: Optional vendor key for token-level BlitzLab scoring
    console.log('\n─────────────────────────────────────────');
    console.log('Optional: token-level confidence scoring (BlitzLab)');
    console.log('Requires an OpenAI-compatible key. Without it, you get 100 free demo scans/month');
    console.log('using our gpt-4o-mini key, then compliance-only analysis.\n');
    const addVendor = await prompt('Add a vendor key now? (y/N): ');
    if (addVendor.toLowerCase() === 'y') {
        const vendorKey = await prompt('Vendor API key (e.g. sk-...): ');
        const vendorName = await prompt('Vendor [openai/mistral/deepseek/meta/cohere/google] (default: openai): ') || 'openai';
        const vendorModel = await prompt('Model (default: gpt-4o-mini): ') || 'gpt-4o-mini';
        for (const { label, filePath } of targets) {
            try {
                const config = readJson(filePath);
                const servers = (config.mcpServers ?? {});
                if (servers['llmblitz']) {
                    const envBlock = (servers['llmblitz'].env ?? {});
                    envBlock['LLMBLITZ_VENDOR_KEY'] = vendorKey;
                    envBlock['LLMBLITZ_VENDOR'] = vendorName;
                    envBlock['LLMBLITZ_MODEL'] = vendorModel;
                    servers['llmblitz'].env = envBlock;
                    config.mcpServers = servers;
                    writeJson(filePath, config);
                    console.log(`  ✓ ${label}: vendor config added`);
                }
            }
            catch { /* silent */ }
        }
    }
    // Done
    console.log('\n╔══════════════════════════════════════╗');
    console.log('║  Installation complete               ║');
    console.log('╚══════════════════════════════════════╝\n');
    console.log('Restart Claude Desktop or Claude Code to activate.\n');
    console.log('Try: "Analyze this prompt for me"\n');
}
