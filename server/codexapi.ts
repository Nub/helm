import type { FastifyInstance } from 'fastify';
import { cancelSignIn, gptStatus, startSignIn } from './codex.ts';
import { get, now } from './db.ts';
import { gptLimitedUntil } from './gptbuilder.ts';

/** GPT builders' tokens this week (token_usage account 'gpt', apart from Claude's) and GPT's usage limit. */
const builders = () => ({
  tokensWeek: Number(get("SELECT COALESCE(SUM(tokens), 0) AS n FROM token_usage WHERE account = 'gpt' AND at >= ?", now() - 7 * 86_400_000)?.n ?? 0),
  limitedUntil: gptLimitedUntil(),
});

// GPT through Codex (server/codex.ts): Setup › GPT shows the sign-in state and runs the device-code sign-in. Behind the
// same sign-in as the rest of /api (the guard in api.ts).
export function registerCodexApi(app: FastifyInstance) {
  app.get('/api/gpt', async () => ({ ...(await gptStatus()), builders: builders() }));
  app.post('/api/gpt/signin', async () => {
    await startSignIn();
    return gptStatus();
  });
  app.delete('/api/gpt/signin', async () => {
    cancelSignIn();
    return gptStatus();
  });
}
