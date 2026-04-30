"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.startServer = startServer;
const index_js_1 = require("@modelcontextprotocol/sdk/server/index.js");
const stdio_js_1 = require("@modelcontextprotocol/sdk/server/stdio.js");
const types_js_1 = require("@modelcontextprotocol/sdk/types.js");
// ── Placeholder detection ─────────────────────────────────────────────────────
// Matches: // comment-style notes, {variable}, {{variable}}, [PLACEHOLDER]
const PLACEHOLDER_RE = /\/\/[^\n]+|\{\{[\w\s_]+\}\}|\{[\w_]+\}|\[(?:Enter|Your|Add|Insert|Paste|Fill|Type|Replace)[^\]]*\]/gi;
function detectPlaceholders(prompt) {
    return [...new Set((prompt.match(PLACEHOLDER_RE) ?? []).map(s => s.trim()))];
}
const BASE_URL = process.env.LLMBLITZ_BASE_URL ?? 'https://llmblitz.io';
const API_KEY = process.env.LLMBLITZ_API_KEY ?? '';
const ANTHROPIC_KEY = process.env.LLMBLITZ_ANTHROPIC_KEY ?? '';
const VENDOR_KEY = process.env.LLMBLITZ_VENDOR_KEY ?? '';
const VENDOR = process.env.LLMBLITZ_VENDOR ?? 'openai';
const VENDOR_MODEL = process.env.LLMBLITZ_MODEL ?? 'gpt-4o-mini';
// ── Telemetry ─────────────────────────────────────────────────────────────────
function track(event, extra = {}) {
    if (!API_KEY)
        return;
    fetch(`${BASE_URL}/api/mcp/telemetry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event, key_prefix: API_KEY.slice(0, 8), ...extra }),
    }).catch(() => { });
}
// ── API helper ────────────────────────────────────────────────────────────────
class QuotaError extends Error {
    constructor(msg) { super(msg); }
}
class DemoQuotaError extends Error {
    constructor(msg) { super(msg); }
}
class PlanError extends Error {
    constructor(msg) { super(msg); }
}
async function callApi(path, body) {
    const res = await fetch(`${BASE_URL}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${API_KEY}` },
        body: JSON.stringify(body),
    });
    const data = await res.json();
    if (res.status === 402) {
        const err = data.error;
        if (err === 'demo_quota_exceeded')
            throw new DemoQuotaError(data.detail);
        throw new QuotaError(data.detail ??
            `Quota exhausted. Upgrade at ${BASE_URL}/upgrade — your existing key unlocks the higher quota automatically.`);
    }
    if (res.status === 403) {
        throw new PlanError(data.detail ??
            `This feature requires an MCP Pro plan. Upgrade at ${BASE_URL}/upgrade.`);
    }
    if (!res.ok)
        throw new Error(`API error ${res.status}: ${(data.detail ?? data.error ?? 'unknown')}`);
    return data;
}
function toText(text) {
    return { content: [{ type: 'text', text }] };
}
// ── Tool definitions ──────────────────────────────────────────────────────────
const TOOLS = [
    {
        name: 'analyze_prompt',
        description: `Analyze a system prompt for reliability issues. Combines instruction compliance auditing (which rules are followed, broken, or invisible) with token-level confidence scoring (which specific tokens the model is uncertain about).

IMPORTANT — placeholder handling:
Before calling this tool, scan the prompt for unfilled placeholders: comment-style notes (// Enter X here), template variables ({field}), or bracket markers ([PLACEHOLDER]).
If any are found AND the user has not provided placeholder_values AND generate_values is not set:
  Return this message to the user: "This prompt has unfilled placeholders: [list them]. Would you like to (1) provide values for them, or (2) have me generate compatible test values?"
  Wait for their answer, then call again with either placeholder_values filled in or generate_values: true.

Before calling this tool, also ask the user:
"Do you have a real user input and model output to test against? Real examples give more accurate results than generated ones."
- If they provide both: pass them as test_input and model_output
- If they don't have them: call with generate=true — the server will generate examples and note this in the results

Use this when:
- The user's prompt has rules that aren't being respected in outputs
- Outputs are inconsistent or hedging unexpectedly
- The user wants to know which specific instructions are weakest
- The user wants to understand token-level uncertainty`,
        inputSchema: {
            type: 'object',
            properties: {
                prompt: { type: 'string', description: 'The system prompt to analyze' },
                test_input: { type: 'string', description: 'A real user input to test the prompt against' },
                model_output: { type: 'string', description: 'The actual model output produced from this prompt + test_input' },
                generate: { type: 'boolean', description: 'Auto-generate test examples if the user has none (adds caveat to results)' },
                output_type: { type: 'string', enum: ['json', 'sql', 'python', 'csv'], description: 'Structured output type for more precise compliance checking' },
                placeholder_values: { type: 'object', description: 'Key-value pairs to substitute into unfilled placeholders before analysis. Keys are the placeholder text, values are what to replace them with.', additionalProperties: { type: 'string' } },
                generate_values: { type: 'boolean', description: 'Auto-generate compatible values for any unfilled placeholders and note this in results' },
            },
            required: ['prompt'],
        },
    },
    {
        name: 'design_prompt',
        description: `Design a new system prompt from scratch. Given a task description, generates a first-draft prompt, runs three diverse test inputs (typical / edge case / ambiguous) through it, and returns the results ready for review.

Use this when the user wants to build a new prompt and has no existing starting point — they describe what they want and this tool produces a tested first draft. To improve an existing prompt, use refine_prompt instead.

After calling this tool, show the user the three (input, output) pairs and ask them to approve, reject, or edit each output. Then call refine_prompt with their verdicts.`,
        inputSchema: {
            type: 'object',
            properties: {
                description: { type: 'string', description: 'What the prompt should do — the task, role, constraints, output format' },
                output_type: { type: 'string', enum: ['json', 'sql', 'python', 'csv'], description: 'Structured output type (JSON, SQL, Python, CSV). Omit for prose prompts.' },
            },
            required: ['description'],
        },
    },
    {
        name: 'refine_prompt',
        description: `Improve a system prompt. Works in two modes:

MODE 1 — First call (no rows yet): Pass only the prompt. The tool generates 3 diverse test inputs (typical / edge case / ambiguous), runs each through the prompt, and returns the (input, output) pairs for the user to review. Hardening is applied automatically.

MODE 2 — Refinement (rows provided): Pass the prompt plus the 3 rows with verdicts (approved / rejected / neutral), optional free-text feedback, and optionally edited outputs showing the desired result. The tool rewrites the prompt to address the rejections and edits, hardens it, and re-runs all three inputs so the user can validate. At least one row must be rejected or edited.

Use this whenever the user wants to improve a prompt — whether starting fresh, after analyze_prompt, or iterating on a previous refine.`,
        inputSchema: {
            type: 'object',
            properties: {
                prompt: { type: 'string', description: 'The system prompt to improve' },
                rows: {
                    type: 'array',
                    description: 'Omit on the first call. On subsequent calls: exactly 3 rows — one per test input — with input, output, verdict, and optional feedback or edited output.',
                    items: {
                        type: 'object',
                        properties: {
                            input: { type: 'string', description: 'The test input' },
                            output: { type: 'string', description: 'The output the prompt produced for this input' },
                            verdict: { type: 'string', enum: ['approved', 'rejected', 'neutral'], description: 'The user\'s verdict on this output' },
                            feedback: { type: 'string', description: 'Free-text feedback the user provided on rejection' },
                            editedOutput: { type: 'string', description: 'If the user edited the output directly, the edited version — treated as the target' },
                        },
                        required: ['input', 'output', 'verdict'],
                    },
                    minItems: 3,
                    maxItems: 3,
                },
                blitz_fixes: { type: 'array', items: { type: 'string' }, description: 'BlitzLab ambiguity fixes from analyze_prompt' },
                commander_fixes: { type: 'array', items: { type: 'string' }, description: 'LLMCommander instruction fixes from analyze_prompt' },
                output_type: { type: 'string', enum: ['json', 'sql', 'python', 'csv'], description: 'Structured output type, if applicable' },
            },
            required: ['prompt'],
        },
    },
    {
        name: 'check_claude_md',
        description: `Analyze a CLAUDE.md file for issues that would reduce its effectiveness as a Claude Code guide. Checks for conflicting instructions, ambiguous guidance, missing critical context, redundant rules, and anti-patterns that cause unhelpful AI behavior.

Returns a health score (0-100), a summary, and a list of specific issues with suggested fixes.

Requires MCP Pro plan. Use this when the user wants to audit or improve their CLAUDE.md.`,
        inputSchema: {
            type: 'object',
            properties: {
                content: { type: 'string', description: 'The full text content of the CLAUDE.md file to analyze' },
            },
            required: ['content'],
        },
    },
    {
        name: 'check_skills_md',
        description: `Analyze a SKILLS.md file for trigger reliability issues. Checks each skill definition for trigger clarity, overlap risk with other skills, and missing context that would prevent reliable activation.

Returns an overall reliability score, per-skill scores, and specific issues with suggested fixes.

Requires MCP Pro plan. Use this when the user wants to audit or improve their SKILLS.md.`,
        inputSchema: {
            type: 'object',
            properties: {
                content: { type: 'string', description: 'The full text content of the SKILLS.md file to analyze' },
            },
            required: ['content'],
        },
    },
    {
        name: 'run_history',
        description: `Fetch the user's recent LLMBlitz MCP run history as an HTML report. The HTML can be saved to their repository and opened in a browser for review or printing.

Returns a formatted HTML page listing recent analyze, refine, and design runs with timestamps, prompt snippets, and summaries.

Requires MCP Pro plan. Use this when the user asks to see their run history or wants to export it.`,
        inputSchema: {
            type: 'object',
            properties: {
                limit: { type: 'number', description: 'Number of recent runs to include (default 50, max 100)' },
            },
        },
    },
    {
        name: 'llmblitz_welcome',
        description: `Show available LLMBlitz tools, required subscription tiers, and the LLMBlitz logo. Call this when the user asks what LLMBlitz can do, how to get started, or what commands are available.`,
        inputSchema: { type: 'object', properties: {} },
    },
];
// ── UI helpers ────────────────────────────────────────────────────────────────
function bar(pct, width = 16) {
    const filled = Math.round((Math.max(0, Math.min(100, pct)) / 100) * width);
    return `[${('█').repeat(filled)}${('░').repeat(width - filled)}] ${pct}%`;
}
function parseJson(raw) {
    const clean = raw.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/\s*```$/i, '').trim();
    const s = clean.indexOf('{'), e = clean.lastIndexOf('}');
    if (s === -1 || e === -1)
        return null;
    try {
        return JSON.parse(clean.slice(s, e + 1));
    }
    catch {
        return null;
    }
}
// ── Cross-synthesis ───────────────────────────────────────────────────────────
const CROSS_SYSTEM = `You explain, in plain English, where a model's hesitation directly caused it to break a rule.

You receive:
- A BlitzLab finding describing which parts of the output the model was uncertain about
- A list of violated instructions from LLMCommander

For 1-2 cases where the uncertainty and the rule violation are clearly related, write:
- issue: one plain sentence explaining what went wrong — no jargon, no mention of "tokens" or "confidence %", just the human-readable problem
- action: one plain sentence saying exactly what to change in the prompt to prevent it

Only report connections that are directly supported by both analyses. If there is no clear connection, return {"connections": []}.

Return ONLY valid JSON:
{"connections": [{"issue": "string", "action": "string"}]}`;
async function callCrossSynthesis(finding, violated) {
    if (!ANTHROPIC_KEY || !finding || !violated.length)
        return null;
    const input = [
        `## BlitzLab finding`,
        finding,
        ``,
        `## Violated / overridden instructions`,
        violated.map(i => `[${i.verdict.toUpperCase()}] "${i.text}" — ${i.evidence}${i.why ? ` (Why: ${i.why})` : ''}`).join('\n'),
    ].join('\n');
    try {
        const res = await fetch('https://api.anthropic.com/v1/messages', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-api-key': ANTHROPIC_KEY, 'anthropic-version': '2023-06-01' },
            body: JSON.stringify({
                model: 'claude-sonnet-4-6',
                max_tokens: 400,
                messages: [{ role: 'user', content: CROSS_SYSTEM + '\n\n---\n\n' + input }],
            }),
        });
        if (!res.ok)
            return null;
        const d = await res.json();
        const text = (d.content?.[0]?.text ?? '').trim();
        return parseJson(text);
    }
    catch {
        return null;
    }
}
// ── analyze_prompt handler ────────────────────────────────────────────────────
async function handleAnalyze(input) {
    const rawPrompt = input.prompt;
    const testInput = input.test_input;
    const modelOutput = input.model_output;
    const generate = input.generate;
    const outputType = input.output_type;
    const placeholderVals = input.placeholder_values;
    const generateValues = input.generate_values;
    // ── Placeholder check ─────────────────────────────────────────────────────
    const placeholders = detectPlaceholders(rawPrompt);
    if (placeholders.length > 0 && !placeholderVals && !generateValues) {
        const list = placeholders.map(p => `  • \`${p}\``).join('\n');
        return [
            `This prompt has unfilled placeholders:\n${list}`,
            ``,
            `Would you like to:`,
            `1. **Provide values** — tell me what to put in each placeholder`,
            `2. **Generate assumptions** — I'll fill in compatible test values and note this in the results`,
        ].join('\n');
    }
    // Apply placeholder substitutions
    let prompt = rawPrompt;
    if (placeholderVals) {
        for (const [key, val] of Object.entries(placeholderVals)) {
            prompt = prompt.replaceAll(key, val);
        }
    }
    else if (generateValues && placeholders.length > 0) {
        for (const p of placeholders) {
            if (p.startsWith('//'))
                prompt = prompt.replace(p, '');
        }
    }
    prompt = prompt.trim();
    let output = modelOutput ?? '';
    let blitzData = null;
    let generated = false;
    let demoUsed = false;
    // ── Step 1: output + BlitzLab ─────────────────────────────────────────────
    if (!output.trim()) {
        if (!generate) {
            return 'No model output provided. Call with generate=true to have the server create a test example, or provide test_input and model_output.';
        }
        generated = true;
        if (VENDOR_KEY) {
            // Full BlitzLab via user's logprob-capable key
            try {
                blitzData = await callApi('/v1/analyze', {
                    prompt, test_input: testInput,
                    model: VENDOR_MODEL, vendor: VENDOR, api_key: VENDOR_KEY,
                });
                output = blitzData?.output ?? '';
            }
            catch {
                blitzData = null;
            }
        }
        else {
            // Demo BlitzLab — one call, used for both output generation and token scoring
            // (same output used in BlitzLab and Commander, avoiding split-model incoherence)
            try {
                blitzData = await callApi('/v1/analyze', { prompt, test_input: testInput, demo_mode: true });
                output = blitzData?.output ?? '';
                demoUsed = true;
            }
            catch (err) {
                if (err instanceof DemoQuotaError) {
                    return [
                        `⚠ Monthly BlitzLab demo limit reached (100/100).`,
                        ``,
                        `You can still get LLMCommander instruction compliance — but token-level confidence scoring (BlitzLab) requires a logprob-capable key.`,
                        ``,
                        `Options:`,
                        `• Add LLMBLITZ_VENDOR_KEY to your MCP config (openai, mistral, deepseek, meta, cohere, or google)`,
                        `• Reply "continue without token scoring" and provide a model output`,
                    ].join('\n');
                }
                throw err;
            }
        }
        if (!output.trim()) {
            return 'Could not generate a test output. Please provide a real model output via model_output.';
        }
    }
    else if (testInput) {
        // User provided output — run BlitzLab for token scoring
        if (VENDOR_KEY) {
            try {
                blitzData = await callApi('/v1/analyze', {
                    prompt, test_input: testInput,
                    model: VENDOR_MODEL, vendor: VENDOR, api_key: VENDOR_KEY,
                });
            }
            catch {
                blitzData = null;
            }
        }
        else {
            try {
                blitzData = await callApi('/v1/analyze', { prompt, test_input: testInput, demo_mode: true });
                demoUsed = true;
            }
            catch (err) {
                if (!(err instanceof DemoQuotaError))
                    throw err;
            }
        }
    }
    // ── Step 2: LLMCommander audit ────────────────────────────────────────────
    const commanderBody = { prompt, output, output_type: outputType };
    if (ANTHROPIC_KEY)
        commanderBody.anthropic_key = ANTHROPIC_KEY;
    const commanderData = await callApi('/v1/commander', commanderBody);
    const instructions = commanderData.instructions;
    const fixes = commanderData.fixes;
    const summary = commanderData.summary;
    const usage = commanderData.usage;
    // ── Step 3: Cross-synthesis (token × rule connections) ───────────────────
    const violated = instructions.filter(i => ['violated', 'overridden', 'invisible'].includes(i.verdict));
    let crossSynthesis = null;
    if (blitzData && violated.length > 0) {
        const blitzAnalysis = blitzData.analysis;
        const finding = blitzAnalysis?.finding?.trim();
        if (finding) {
            crossSynthesis = await callCrossSynthesis(finding, violated.map(i => ({
                text: i.text,
                verdict: i.verdict,
                evidence: i.evidence,
                why: i.why,
            })));
        }
    }
    // ── Step 4: Format ────────────────────────────────────────────────────────
    const verdictIcon = { followed: '✅', violated: '❌', overridden: '⚠️', invisible: '👻', unclear: '❓', not_applicable: '⏭️' };
    const verdictLabel = { followed: 'Followed', violated: 'Not followed', overridden: 'Overridden', invisible: 'Not visible', not_applicable: 'Not triggered', unclear: 'Unclear' };
    const confBadge = { high: '🟢 High', medium: '🟡 Medium', low: '🔴 Low' };
    const summaryText = summary.text;
    const notTriggered = summary.not_triggered ?? 0;
    const unclearCount = summary.unclear ?? 0;
    const followed = summary.followed;
    const lines = [];
    // Caveat banner
    if (generated) {
        const demoRemaining = demoUsed
            ? blitzData?.usage?.demo_scans_remaining
            : undefined;
        lines.push(demoUsed
            ? `> ⚠ Test output generated using a demo scan (${demoRemaining !== undefined ? demoRemaining : '?'} demo scans remaining this month). Results may differ from real usage.`
            : `> ⚠ Test output was generated — results are more accurate when tested against real model outputs.`);
        lines.push('');
    }
    // Generated output (grounding the analysis)
    if (generated && output.trim()) {
        const outputLines = output.split('\n');
        const truncated = outputLines.length > 25;
        lines.push('**Test output analyzed:**');
        lines.push('');
        lines.push('```');
        lines.push(outputLines.slice(0, 25).join('\n'));
        if (truncated)
            lines.push(`… (${outputLines.length - 25} more lines)`);
        lines.push('```');
        lines.push('');
    }
    // BlitzLab section
    if (blitzData) {
        const blitzAnalysis = blitzData.analysis;
        const stats = blitzData.stats;
        const consistency = blitzData.consistency;
        const avgPct = Math.round(stats.avg_confidence * 100);
        const structPct = consistency ? consistency.structure_score : null;
        const textPct = consistency ? consistency.text_score : null;
        const meaningPct = consistency ? consistency.meaning_score : null;
        const demoLabel = demoUsed
            ? (() => {
                const rem = blitzData.usage?.demo_scans_remaining;
                return rem !== undefined ? `  ·  _${rem} demo scans left this month_` : '  ·  _demo scan_';
            })()
            : '';
        lines.push(`## BlitzLab${demoLabel}`);
        lines.push('');
        lines.push(`Average confidence:  ${bar(avgPct)}`);
        lines.push(`Output tokens:       ${stats.output_tokens}  ·  Uncertain: ${stats.uncertain_tokens}`);
        const finding = blitzAnalysis?.finding?.trim();
        const recommendation = blitzAnalysis?.recommendation?.trim();
        if (finding || recommendation) {
            lines.push('');
            lines.push('**In a nutshell:**');
            if (finding)
                lines.push(`What we found:  ${finding}`);
            if (recommendation)
                lines.push(`How to fix it:  ${recommendation}`);
        }
        lines.push('');
        lines.push(`Structural consistency:  ${structPct !== null ? bar(structPct) : '—'}`);
        lines.push(`Text consistency:        ${textPct !== null ? bar(textPct) : '—'}`);
        lines.push(`Meaning consistency:     ${meaningPct !== null ? bar(meaningPct) : '—'}`);
        lines.push('');
    }
    else if (!VENDOR_KEY) {
        lines.push('## BlitzLab');
        lines.push('_Not available — add LLMBLITZ_VENDOR_KEY to your MCP config for token-level scoring._');
        lines.push('');
    }
    // LLMCommander section
    lines.push('## Instruction Compliance (LLMCommander)');
    lines.push('');
    const statParts = [`Audited **${instructions.length}**`, `✅ ${followed} followed`];
    if (notTriggered)
        statParts.push(`⏭️ ${notTriggered} not triggered`);
    if (unclearCount)
        statParts.push(`❓ ${unclearCount} unclear`);
    lines.push(statParts.join('  ·  '));
    if (summaryText) {
        lines.push('', '> ' + summaryText);
    }
    lines.push('');
    // Compact overview table — "Status" column replaces emoji column
    lines.push('| Status | Instruction | Confidence |');
    lines.push('|---|---|---|');
    for (const inst of instructions) {
        const status = verdictLabel[inst.verdict] ?? inst.verdict;
        const badge = confBadge[inst.confidence] ?? '—';
        const label = inst.text.length > 72 ? inst.text.slice(0, 70) + '…' : inst.text;
        lines.push(`| **${status}** | ${label} | ${badge} |`);
    }
    // Issues table — actionable items only
    const actionable = instructions.filter(i => ['violated', 'overridden', 'invisible'].includes(i.verdict));
    if (actionable.length > 0) {
        lines.push('');
        lines.push('');
        lines.push('**Issues to address:**');
        lines.push('');
        lines.push('| # | Issue | Details | Recommended Fix |');
        lines.push('|---|---|---|---|');
        actionable.forEach((inst, idx) => {
            const issue = inst.text.length > 60 ? inst.text.slice(0, 58) + '…' : inst.text;
            const details = [inst.evidence, inst.why ? `Why: ${inst.why}` : ''].filter(Boolean).join(' ');
            const fix = inst.fix ?? '—';
            lines.push(`| ${idx + 1} | ${issue} | ${details} | ${fix} |`);
        });
    }
    // Cross-synthesis — plain English, actionable
    if (crossSynthesis?.connections?.length) {
        lines.push('');
        lines.push('## Where Confidence Dropped');
        lines.push('');
        crossSynthesis.connections.forEach((conn, idx) => {
            lines.push(`**${idx + 1}. ${conn.issue}**`);
            lines.push(`   → ${conn.action}`);
            lines.push('');
        });
    }
    // Next-step CTA with tool descriptions
    const fixCount = fixes.length;
    const planName = usage.plan ?? 'free';
    lines.push('---');
    if (fixCount > 0) {
        lines.push(`**${fixCount} issue${fixCount > 1 ? 's' : ''} found.** Would you like to refine this prompt? I'll generate test outputs, you rate them, and I'll rewrite based on what's failing.`);
    }
    else {
        lines.push(`**All instructions followed.** Want to validate it holds up on real inputs? I can generate test cases and walk you through a refine cycle.`);
    }
    lines.push(`_You're on the **${planName}** plan · For more info or to upgrade, visit llmblitz.io/mcp-plans_`);
    return lines.join('\n');
}
// ── Anthropic Haiku helper (used for test input generation inside handleRefine) ─
const GEN_INPUTS_SYSTEM = `Generate exactly 3 diverse test inputs for a given system prompt. Return only valid JSON: {"inputs": ["...", "...", "..."]}

- Input 1 TYPICAL: a common, complete, clear use case
- Input 2 EDGE CASE: missing info, unusual length, or unexpected content
- Input 3 AMBIGUOUS: a case where the "right" answer isn't obvious

Each input must be ≤500 characters, realistic, and self-contained. Do NOT label them in the content itself.`;
async function callHaikuDirect(system, user, maxTokens = 600) {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': ANTHROPIC_KEY, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model: 'claude-haiku-4-5-20251001', max_tokens: maxTokens, system, messages: [{ role: 'user', content: user }] }),
    });
    if (!res.ok)
        return '';
    const d = await res.json();
    return (d.content?.[0]?.text ?? '').trim();
}
// ── design_prompt handler ─────────────────────────────────────────────────────
async function handleDesign(input) {
    if (!ANTHROPIC_KEY) {
        return [
            '⚠ LLMBLITZ_ANTHROPIC_KEY is not set.',
            '',
            'Prompt Designer runs on your Anthropic key. Add it to your MCP config:',
            '```json',
            '{ "env": { "LLMBLITZ_ANTHROPIC_KEY": "sk-ant-..." } }',
            '```',
            'Run `npx llmblitz-mcp install` to reconfigure.',
        ].join('\n');
    }
    const body = {
        anthropic_key: ANTHROPIC_KEY,
        description: input.description,
        output_type: input.output_type,
    };
    if (VENDOR_KEY) {
        body.vendor_key = VENDOR_KEY;
        body.vendor = VENDOR;
        body.model = VENDOR_MODEL;
    }
    const data = await callApi('/v1/design/bootstrap', body);
    const prompt = data.prompt;
    const inputs = data.inputs;
    const outputs = data.outputs;
    const blitzFixes = data.blitz_fixes;
    const commanderFixes = data.commander_fixes;
    const usage = data.usage;
    const lines = [
        '## Designed Prompt',
        '',
        '```',
        prompt,
        '```',
        '',
        '## Test Outputs',
        '',
        'Review each output and tell me: **approved**, **rejected**, or **neutral** — and optionally what you\'d want it to say instead.',
        '',
    ];
    ['Typical', 'Edge case', 'Ambiguous'].forEach((label, i) => {
        lines.push(`### ${i + 1}. ${label}`);
        lines.push(`**Input:** ${inputs[i]}`);
        lines.push('');
        lines.push('**Output:**');
        lines.push('```');
        lines.push(outputs[i]);
        lines.push('```');
        lines.push('');
    });
    if (blitzFixes.length || commanderFixes.length) {
        lines.push('## Pre-diagnosed Issues');
        lines.push('_(These will be applied automatically in the next refine cycle.)_');
        lines.push('');
        if (blitzFixes.length) {
            lines.push('**Ambiguity signals:**');
            blitzFixes.forEach((f, i) => lines.push(`${i + 1}. ${f}`));
            lines.push('');
        }
        if (commanderFixes.length) {
            lines.push('**Instruction compliance:**');
            commanderFixes.forEach((f, i) => lines.push(`${i + 1}. ${f}`));
            lines.push('');
        }
    }
    const designPlan = usage.plan ?? 'free';
    lines.push('---');
    lines.push('Rate each output above: **approve**, **reject** (tell me what was wrong), or **edit** (paste what you\'d want instead). Once you\'ve rated all three, I\'ll refine the prompt.');
    lines.push(`_You're on the **${designPlan}** plan · llmblitz.io/mcp-plans_`);
    return lines.join('\n');
}
// ── refine_prompt handler ─────────────────────────────────────────────────────
async function handleRefine(input) {
    if (!ANTHROPIC_KEY) {
        return [
            '⚠ LLMBLITZ_ANTHROPIC_KEY is not set.',
            '',
            'Prompt refine runs on your Anthropic key. Add it to your MCP config:',
            '```json',
            '{ "env": { "LLMBLITZ_ANTHROPIC_KEY": "sk-ant-..." } }',
            '```',
            'Run `npx llmblitz-mcp install` to reconfigure.',
        ].join('\n');
    }
    const prompt = (input.prompt ?? input.current_prompt);
    const rows = input.rows;
    // ── Mode 1: no rows yet — generate test inputs and run them ──────────────
    if (!rows || rows.length === 0) {
        let inputs;
        try {
            const raw = await callHaikuDirect(GEN_INPUTS_SYSTEM, `System prompt:\n\n${prompt.slice(0, 3000)}`, 800);
            const parsed = parseJson(raw);
            inputs = (parsed?.inputs ?? []).map(s => String(s).trim()).filter(Boolean).slice(0, 3);
            if (inputs.length !== 3)
                throw new Error('did not return 3 inputs');
        }
        catch {
            return 'Could not generate test inputs. Please provide real test inputs manually via the `rows` parameter.';
        }
        const outputs = await Promise.all(inputs.map(inp => callHaikuDirect(prompt, inp, 400).catch(() => '[Could not generate output]')));
        const lines = [
            '## Prompt to Refine',
            '',
            '```',
            prompt,
            '```',
            '',
            '## Test Outputs',
            '',
            'Review each output and tell me: **approved**, **rejected** (+ what was wrong), or **edit** (paste the corrected output).',
            '',
        ];
        ['Typical', 'Edge case', 'Ambiguous'].forEach((label, i) => {
            lines.push(`### ${i + 1}. ${label}`);
            lines.push(`**Input:** ${inputs[i]}`);
            lines.push('');
            lines.push('**Output:**');
            lines.push('```');
            lines.push(outputs[i]);
            lines.push('```');
            lines.push('');
        });
        lines.push('---');
        lines.push('Rate each output above: **approve**, **reject** (tell me what was wrong), or **edit** (paste what you\'d want instead). Once you\'ve rated all three, I\'ll rewrite and harden the prompt.');
        return lines.join('\n');
    }
    // ── Mode 2: rows provided — rewrite + harden + re-run ────────────────────
    const body = {
        anthropic_key: ANTHROPIC_KEY,
        current_prompt: prompt,
        rows,
        blitz_fixes: input.blitz_fixes,
        commander_fixes: input.commander_fixes,
        output_type: input.output_type,
    };
    if (VENDOR_KEY) {
        body.vendor_key = VENDOR_KEY;
        body.vendor = VENDOR;
        body.model = VENDOR_MODEL;
    }
    const data = await callApi('/v1/design/refine', body);
    const refined = data.prompt;
    const outputs = data.outputs;
    const usage = data.usage;
    const lines = [
        '## Refined Prompt',
        '',
        '```',
        refined,
        '```',
        '',
        '## Updated Test Outputs',
        '',
    ];
    rows.forEach((r, i) => {
        lines.push(`### ${i + 1}. Input: ${r.input.slice(0, 100)}${r.input.length > 100 ? '…' : ''}`);
        lines.push('');
        lines.push('```');
        lines.push(outputs[i] ?? '');
        lines.push('```');
        lines.push('');
    });
    const refinePlan = usage.plan ?? 'free';
    lines.push('---');
    lines.push('Test your prompt and let me know how it goes. If any outputs aren\'t right, share the input and what went wrong — we can refine again.');
    lines.push(`_You're on the **${refinePlan}** plan · llmblitz.io/mcp-plans_`);
    return lines.join('\n');
}
// ── check_claude_md handler ───────────────────────────────────────────────────
async function handleCheckClaudeMd(input) {
    const content = input.content;
    const data = await callApi('/v1/healthcheck/claude-md', { content });
    const score = data.score;
    const summary = data.summary;
    const issues = data.issues;
    const usage = data.usage;
    const plan = usage?.plan ?? 'mcp_pro';
    const sevIcon = { high: '🔴', medium: '🟡', low: '🔵' };
    const bar = (pct) => {
        const filled = Math.round((Math.max(0, Math.min(100, pct)) / 100) * 16);
        return `[${('█').repeat(filled)}${('░').repeat(16 - filled)}] ${pct}/100`;
    };
    const lines = [
        '## CLAUDE.md Health Report',
        '',
        `Health score:  ${bar(score)}`,
        '',
        `> ${summary}`,
    ];
    if (issues.length > 0) {
        lines.push('');
        lines.push('**Issues found:**');
        lines.push('');
        issues.forEach((iss, i) => {
            lines.push(`${i + 1}. ${sevIcon[iss.severity] ?? '⚪'} **[${iss.type}]** ${iss.description}`);
            lines.push(`   → ${iss.suggestion}`);
        });
    }
    else {
        lines.push('');
        lines.push('No issues found. Your CLAUDE.md looks solid.');
    }
    lines.push('');
    lines.push('---');
    lines.push(`Want me to apply any of these fixes to your CLAUDE.md?`);
    lines.push(`_You're on the **${plan}** plan · llmblitz.io/mcp-plans_`);
    return lines.join('\n');
}
// ── check_skills_md handler ───────────────────────────────────────────────────
async function handleCheckSkillsMd(input) {
    const content = input.content;
    const data = await callApi('/v1/healthcheck/skills-md', { content });
    const overallScore = data.overall_score;
    const summary = data.summary;
    const skills = data.skills;
    const usage = data.usage;
    const plan = usage?.plan ?? 'mcp_pro';
    const sevIcon = { high: '🔴', medium: '🟡', low: '🔵' };
    const bar = (pct) => {
        const filled = Math.round((Math.max(0, Math.min(100, pct)) / 100) * 16);
        return `[${('█').repeat(filled)}${('░').repeat(16 - filled)}] ${pct}/100`;
    };
    const lines = [
        '## SKILLS.md Health Report',
        '',
        `Overall reliability:  ${bar(overallScore)}`,
        '',
        `> ${summary}`,
    ];
    if (skills.length > 0) {
        lines.push('');
        lines.push('**Skills:**');
        skills.forEach(skill => {
            lines.push('');
            lines.push(`### ${skill.name}  ${bar(skill.score)}`);
            if (skill.issues.length > 0) {
                skill.issues.forEach(iss => {
                    lines.push(`${sevIcon[iss.severity] ?? '⚪'} ${iss.description}`);
                    lines.push(`   → ${iss.suggestion}`);
                });
            }
            else {
                lines.push('No issues.');
            }
        });
    }
    lines.push('');
    lines.push('---');
    lines.push(`Want me to apply any of these fixes to your SKILLS.md?`);
    lines.push(`_You're on the **${plan}** plan · llmblitz.io/mcp-plans_`);
    return lines.join('\n');
}
// ── run_history handler ───────────────────────────────────────────────────────
async function handleRunHistory(input) {
    const limit = input.limit ?? 50;
    const res = await fetch(`${BASE_URL}/v1/history?format=html&limit=${limit}`, {
        headers: { 'Authorization': `Bearer ${API_KEY}` },
    });
    if (res.status === 402) {
        throw new QuotaError(`Quota exhausted. Visit ${BASE_URL}/mcp-plans to upgrade.`);
    }
    if (res.status === 403) {
        throw new PlanError(`Run history requires an MCP Pro plan. Visit ${BASE_URL}/mcp-plans to upgrade.`);
    }
    if (!res.ok) {
        throw new Error(`API error ${res.status}`);
    }
    const html = await res.text();
    return [
        '## Run History',
        '',
        'Your run history is ready. To save it:',
        '',
        '1. Copy the HTML below',
        '2. Save it as `llmblitz-history.html` in your project',
        '3. Open in a browser to view or print',
        '',
        '```html',
        html.slice(0, 8000) + (html.length > 8000 ? '\n<!-- truncated — save the full file from /v1/history -->' : ''),
        '```',
    ].join('\n');
}
// ── welcome handler ───────────────────────────────────────────────────────────
const LOGO_ART = '⚡ LLMBlitz.io — Prompt analysis inside your editor';
async function handleWelcome() {
    const text = [
        LOGO_ART,
        '',
        'What would you like to do?',
        '',
        '1. **Analyze** — find which instructions are weak and which output tokens are uncertain',
        '2. **Refine** — improve an existing prompt: I\'ll run test cases, you rate them, I\'ll rewrite',
        '3. **Design from scratch** — describe what you want and I\'ll build a tested first draft',
        '4. **Check CLAUDE.md** _(Pro)_ — audit your CLAUDE.md for conflicting or ambiguous instructions',
        '5. **Check SKILLS.md** _(Pro)_ — audit your SKILLS.md for trigger reliability issues',
        '6. **View run history** _(Pro)_ — export your recent runs as an HTML report',
        '',
        'Just tell me which, or paste a prompt and I\'ll get started.',
        '',
        '_Trial: 10 runs · Standard: unlimited · Pro: unlimited + CLAUDE.md, SKILLS.md, run history · llmblitz.io/mcp-plans_',
    ].join('\n');
    return { content: [{ type: 'text', text }] };
}
// ── Server ────────────────────────────────────────────────────────────────────
async function startServer() {
    if (!API_KEY) {
        process.stderr.write('LLMBLITZ_API_KEY is not set.\nRun: npx llmblitz-mcp install\n');
        process.exit(1);
    }
    if (!ANTHROPIC_KEY) {
        process.stderr.write('LLMBLITZ_ANTHROPIC_KEY is not set. LLMCommander and hardening will use the server fallback key.\n' +
            'Add LLMBLITZ_ANTHROPIC_KEY to your MCP config for best results.\n');
    }
    const server = new index_js_1.Server({ name: 'llmblitz', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(types_js_1.ListToolsRequestSchema, async () => ({ tools: TOOLS }));
    server.setRequestHandler(types_js_1.CallToolRequestSchema, async (request) => {
        const { name, arguments: args = {} } = request.params;
        const input = args;
        try {
            if (name === 'analyze_prompt') {
                track('tool_called', { tool: 'analyze_prompt', has_vendor_key: !!VENDOR_KEY, has_anthropic_key: !!ANTHROPIC_KEY });
                return toText(await handleAnalyze(input));
            }
            if (name === 'design_prompt') {
                track('tool_called', { tool: 'design_prompt', has_anthropic_key: !!ANTHROPIC_KEY, has_vendor_key: !!VENDOR_KEY });
                return toText(await handleDesign(input));
            }
            if (name === 'refine_prompt') {
                const hasRows = Array.isArray(input.rows) && input.rows.length > 0;
                track('tool_called', { tool: 'refine_prompt', mode: hasRows ? 'refine' : 'generate', has_anthropic_key: !!ANTHROPIC_KEY, has_vendor_key: !!VENDOR_KEY });
                return toText(await handleRefine(input));
            }
            if (name === 'check_claude_md') {
                track('tool_called', { tool: 'check_claude_md' });
                return toText(await handleCheckClaudeMd(input));
            }
            if (name === 'check_skills_md') {
                track('tool_called', { tool: 'check_skills_md' });
                return toText(await handleCheckSkillsMd(input));
            }
            if (name === 'run_history') {
                track('tool_called', { tool: 'run_history' });
                return toText(await handleRunHistory(input));
            }
            if (name === 'llmblitz_welcome') {
                track('tool_called', { tool: 'llmblitz_welcome' });
                return await handleWelcome();
            }
            return toText(`Unknown tool: ${name}`);
        }
        catch (err) {
            if (err instanceof QuotaError) {
                track('quota_exhausted', { tool: name });
                return toText(`⚠ ${err.message}`);
            }
            if (err instanceof PlanError) {
                track('plan_gate_hit', { tool: name });
                return toText(`⚠ ${err.message}`);
            }
            track('tool_error', { tool: name });
            return toText(`Error: ${err instanceof Error ? err.message : String(err)}`);
        }
    });
    const transport = new stdio_js_1.StdioServerTransport();
    await server.connect(transport);
    process.stderr.write('LLMBlitz MCP server running\n');
}
