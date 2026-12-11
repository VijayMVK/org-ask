import 'dotenv/config';
import cors from 'cors';
import express from 'express';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { resolveAskAgent } from './og-agent.js';
import {
  isGeminiConfigured,
  resolveAskFallback,
  resolveAskUnified,
} from './unified-ask.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rows = JSON.parse(
  readFileSync(join(__dirname, '../data/organic-growth.json'), 'utf-8')
);

const app = express();
const PORT = process.env.PORT || 3001;

app.use(cors());
app.use(express.json());

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    rows: rows.length,
    service: 'organic-growth-ask',
    llm: isGeminiConfigured() ? 'gemini-verified' : 'offline-limited',
    agent: isGeminiConfigured() ? 'available' : 'unavailable',
    guarantee: 'backend-verified-rows',
  });
});

async function resolveAsk(question, period, { agent, followUp }) {
  if (!isGeminiConfigured()) return resolveAskFallback(question, rows);
  if (!agent) return resolveAskUnified(question, period, rows);

  try {
    return await resolveAskAgent(question, { periodHint: period, followUp }, rows);
  } catch (err) {
    console.warn('Agent failed, using standard Ask:', err.message);
    const followUpQuestion = followUp?.question ? `${followUp.question} (${question})` : question;
    const result = await resolveAskUnified(followUpQuestion, period, rows);
    return { ...result, agentFallback: err.message };
  }
}

app.get('/api/og/rows', (_req, res) => {
  res.json({ count: rows.length, rows });
});

app.post('/api/og/ask', async (req, res) => {
  try {
    const question = (req.body?.question || '').trim();
    const period = req.body?.period;
    const agent = req.body?.agent === true;
    const followUp =
      req.body?.followUp?.question && req.body?.followUp?.clarification
        ? {
            question: String(req.body.followUp.question).slice(0, 500),
            clarification: String(req.body.followUp.clarification).slice(0, 500),
          }
        : null;

    if (!question) {
      return res.status(400).json({ error: 'question is required' });
    }

    const result = await resolveAsk(question, period, { agent, followUp });

    res.json({
      question,
      period: period || null,
      intents: result.intents,
      parseMode: result.parseMode,
      summary: result.summary,
      citations: result.citations,
      appliedFilters: result.appliedFilters,
      mode: result.mode,
      queryType: result.queryType,
      confidence: result.confidence || null,
      steps: result.steps || [],
      verification: result.verification || null,
      agentFallback: result.agentFallback || null,
      agentModel: result.agentModel || null,
    });
  } catch (err) {
    console.error('Ask error:', err);
    res.status(500).json({
      error: err.message || 'Ask request failed',
      summary:
        'The Ask service could not complete this request safely. Please try again or rephrase.',
      citations: [],
      mode: 'error-safe',
    });
  }
});

app.listen(PORT, () => {
  console.log(`Organic Growth Ask API on http://localhost:${PORT}`);
  console.log(`Loaded ${rows.length} mock OG rows (JSON — no DB)`);
  console.log(
    isGeminiConfigured()
      ? 'Hardened mode: Gemini interprets → backend verifies → grounded summary (agent mode available)'
      : 'Offline limited: catalog questions only until GEMINI_API_KEY is set'
  );
});
