# Context, memory view and summary models: what is set and why

Read this before you change a context limit, the memory view or a summary model. Each value below was chosen by replaying one
profile's real history (December 2026, Opus 5.6 and Sonnet 5.6). Measure again before you change one: lowering a limit to save
money has cost more, because every cut writes the cache again.

## The settings

| Setting | Value measured best | What it does | Why not more or less |
|---|---|---|---|
| `carryTurnsK` | 200 | Earlier turns stay word for word while the prompt cache is warm | 47.8% in sight for US$443 in four days. At 100: 44.0% for US$424. At 400, with `refreshTokensK` 500: 51.6% for US$483, and answers start about 1 s later above 400K tokens |
| `refreshTokensK` | 250 | When a turn passes this, its work moves into the view | At 20 a turn was cut 934 times in four days, at the same cost as 96 |
| `contextBudgetK` | 360 | Ceiling of the whole request | Must stay above fixed part and state (about 42K) + view (about 63K) + `refreshTokensK`, or it cuts first |
| `memoryViewKB` | 128 | Size of the summarized past | Four times the size takes what is in sight only from 33% to 45% |
| `compactor` | Sonnet 5.6, thinking off | Writes most summaries | Haiku 5.5 thinking: 25 false statements against 7 and 9 serious against 2, in 84 judgements; four times slower |
| `deepCompactor` | Opus 5.6, medium | Writes the summaries of 16 messages or more, 6% of them | Half of the serious errors were there. Opus medium 3, Sonnet high 6, Sonnet off 8, in 120 |
| `workerCompactAtTokens` | 200000 | When a contract worker compacts | At 120000 workers stopped 559 times in eight days; at 200000, 200 times |

`carryTurnsK`, `memoryViewKB` and `workerCompactAtTokens` have their own defaults in `src/settings.ts`; a profile sets the rest.

## Tokens are counted per model

Every limit above is in real tokens of the model that receives the request. `src/run-context.ts` converts characters with
`charsPerToken` and leaves room for the output with `reservedOutput`. One text of 30,000 characters (code, Portuguese, command
output) sent to every model of an account in December 2026:

| Models | Characters per token of that text | Used in the limits |
|---|---|---|
| Claude Opus 4.7 to 5.6, Sonnet 5 to 5.6, Haiku 5.5, Fable 5 and 5.1 | 2.26 | 2 |
| Claude Opus, Sonnet and Haiku 4.5 and 4.6 | 2.82 | 2.5 |
| GPT-5.6 Luna, GPT-6 to 6.3 | 3.40 | 3.2 |
| Gemini 2.5 to 3.6, Gemma 4 | 2.86 | 2.6 |
| Any other | not measured | 4, as Pi assumes |

The values used are lower because real tool results are denser: 2.03 on Claude 5 and 3.2 on GPT-6, in 1,948 of them. A newer model
of a family takes the family's value; measure it again when its tokenizer changes.

Where a contract worker compacts, with `workerCompactAtTokens` at 200000:

| Model | Compacts at | Why |
|---|---|---|
| Claude with a 1M window, GPT, Gemini, Gemma 4 | 200,000 | The setting |
| Haiku 5.5 | 90,000 | Above 100,000 tokens its price is five times higher |
| Claude 4.5 (200K window) | 126,000 | Window less 64,000 of output and a 5% margin |

GPT models on Codex count only input in their window: with 272,000 declared, they took 285,297 input tokens.

## How the parts fit

- `src/index.ts` (`goOn`): a turn goes on from the last request, or starts from the view. Lines that reach the memory outside a
  turn, such as a worker's quiet note, are told in the next turn's state (`noticeOutside`).
- `src/transcript.ts`: builds the request (`carriedTurns`, `budgetContext`, `refreshPoint`).
- `src/memory.ts`: the view and its merge order (`SIZE_WEIGHT` 0.6; the recipe's is 1).
- `src/profiles.ts` (`compactorFor`): which model writes a summary.
- [victor-recipe.md](victor-recipe.md): what comes from the original recipe and where this departs from it.

## Measure again

| Question | Command | Cost |
|---|---|---|
| How much of what it needs is in sight? | `node scripts/context-lab/view.mjs --profile NAME --case 64:128:0.6:200` | Free, 30 s |
| What would it cost? | `node scripts/context-lab/cost.mjs --case 128:200:250` | Free, 10 s |
| Which model summarizes most faithfully? | `node --experimental-transform-types scripts/context-lab/summaries.ts --profile NAME --writer claude-sonnet-5-6:off --writer claude-opus-5-6:medium --deep --items 120` | Calls the models, about US$5 |

Give each command several cases and compare them; the absolute numbers are estimates. "In sight" counts names, paths and ids
found in the context as text, so it does not prove better answers. Leave tool steps out of a summary comparison unless the judge
sees the call and its result.

## Tried and left out

- **A prompt rule against "planned told as done"**: serious errors 3 → 1 in the first 100 summaries, no gain in the next 220.
- **A one-hour cache for the kept turns**: 45.8% in sight against 45.0%, for a dearer write.
- **Checking ids in merges by program**: fewer than 3 wrong in 10,000.
