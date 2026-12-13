# Auth recovery hints (`auth-hints`)

When a settled model request fails with an expired token, 401 authentication failure, or missing credential, `auth-hints` prints a short, path-specific re-authentication hint right below the error in Pi's transcript without modifying conversation history or triggering extra turns.

## Covered paths

| Provider / route | Hint shown |
|---|---|
| Pi direct OpenAI (`openai`) | `/login openai` (Sign in with ChatGPT or API key) |
| Pi legacy Codex (`openai-codex`) | `/login openai-codex` |
| Claude Code bridge (`claude-bridge`) | `claude auth login` |
| Google Antigravity (`antigravity`) | `agy login` |
| Pi direct Anthropic (`anthropic`) | `/login anthropic` (notes `claude auth login` for `claude-bridge`) |
| Model Gateway ChatGPT plan | `model-gateway chatgpt login` (or Myai → Settings → Models) |
| Model Gateway API-key provider | `model-gateway admin` → Connections |
| Model Gateway Databricks workspace | `model-gateway workspace repair` |
| Model Gateway client key | `pi-shared setup --with model-gateway` |

Non-auth errors (rate limits, context overflows, aborts, transient errors that Pi retries and recovers from) are ignored.
