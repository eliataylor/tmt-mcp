#!/usr/bin/env node
/**
 * Send a one-shot chat prompt to a local OpenAI-compatible llama-server.
 *
 * DeepSeek-R1 distills think before answering. Cap that with --reasoning-budget
 * (llama.cpp `reasoning_budget_tokens`), or start llama-server with
 * `--reasoning-budget N`. Temperature does little to stop the monologue.
 *
 * Usage:
 *   node scripts/local-llm-prompt.mjs "Say hello in one sentence."
 *   node scripts/local-llm-prompt.mjs --reasoning-budget 64 --verbose "..."
 *   node scripts/local-llm-prompt.mjs --model <id> --base-url http://127.0.0.1:8080/v1 "..."
 *   echo "hello" | node scripts/local-llm-prompt.mjs
 */
import { readFileSync } from 'node:fs';

function parseArgs(argv) {
  const args = {
    baseUrl: process.env.LOCAL_LLM_BASE_URL || 'http://127.0.0.1:8080/v1',
    model: process.env.LOCAL_LLM_MODEL || null,
    temperature: 0.6,
    maxTokens: 1024,
    reasoningBudget: null,
    verbose: false,
    promptParts: [],
  };
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--base-url') args.baseUrl = argv[++i];
    else if (arg === '--model') args.model = argv[++i];
    else if (arg === '--temperature') args.temperature = Number(argv[++i]);
    else if (arg === '--max-tokens') args.maxTokens = Number(argv[++i]);
    else if (arg === '--reasoning-budget') args.reasoningBudget = Number(argv[++i]);
    else if (arg === '--verbose' || arg === '-v') args.verbose = true;
    else if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg.startsWith('-')) {
      console.error(`Unknown option: ${arg}`);
      process.exit(1);
    } else args.promptParts.push(arg);
  }
  return args;
}

async function readStdinIfPiped() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8').trim();
}

async function fetchJson(url, init) {
  const res = await fetch(url, init);
  const text = await res.text();
  let body;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!res.ok) {
    const detail = typeof body === 'string' ? body : JSON.stringify(body, null, 2);
    throw new Error(`${res.status} ${res.statusText} from ${url}\n${detail}`);
  }
  return body;
}

const args = parseArgs(process.argv);
if (args.help) {
  console.log(readFileSync(new URL(import.meta.url), 'utf8').split('*/')[0].replace(/^#!.*\n/, ''));
  process.exit(0);
}

const stdinPrompt = await readStdinIfPiped();
const prompt = [...args.promptParts, stdinPrompt].filter(Boolean).join(' ').trim();
if (!prompt) {
  console.error('Pass a prompt as arguments and/or on stdin.');
  process.exit(1);
}

const baseUrl = args.baseUrl.replace(/\/+$/, '');

let model = args.model;
if (!model) {
  const models = await fetchJson(`${baseUrl}/models`);
  model = models?.data?.[0]?.id;
  if (!model) {
    console.error(`No models listed at ${baseUrl}/models; pass --model explicitly.`);
    process.exit(1);
  }
  if (args.verbose) console.error(`Using model: ${model}`);
}

const body = {
  model,
  messages: [{ role: 'user', content: prompt }],
  temperature: args.temperature,
  max_tokens: args.maxTokens,
};
if (Number.isFinite(args.reasoningBudget)) {
  body.reasoning_budget_tokens = args.reasoningBudget;
}

const started = Date.now();
const completion = await fetchJson(`${baseUrl}/chat/completions`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

const choice = completion?.choices?.[0];
const message = choice?.message || {};
const content = typeof message.content === 'string' ? message.content.trim() : '';
const reasoning =
  typeof message.reasoning_content === 'string' ? message.reasoning_content.trim() : '';

if (args.verbose) {
  const timings = completion?.timings;
  const usage = completion?.usage;
  console.error(`Elapsed: ${((Date.now() - started) / 1000).toFixed(1)}s`);
  if (usage) {
    console.error(
      `Tokens: prompt=${usage.prompt_tokens} completion=${usage.completion_tokens}` +
        (choice?.finish_reason ? ` finish=${choice.finish_reason}` : '')
    );
  }
  if (timings?.predicted_per_second != null) {
    console.error(`Speed: ${Number(timings.predicted_per_second).toFixed(1)} tok/s`);
  }
  if (reasoning) {
    console.error('── reasoning ──');
    console.error(reasoning);
  }
  console.error('── content ──');
  console.log(content || '(empty)');
  process.exit(content ? 0 : 1);
}

if (!content) {
  if (choice?.finish_reason === 'length' && reasoning) {
    console.error(
      'Empty content: the model spent max_tokens on reasoning. Raise --max-tokens or pass --reasoning-budget N.'
    );
  } else {
    console.error('No message.content in response:');
    console.error(JSON.stringify(completion, null, 2));
  }
  process.exit(1);
}

process.stdout.write(content.endsWith('\n') ? content : `${content}\n`);
