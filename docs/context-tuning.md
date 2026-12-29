# Context, memory view and summary models: what is set and why

Read this before you change a context limit, the memory view or a summary model. Each value below was chosen by replaying one
profile's real history (December 2026, Opus 5.6 and Sonnet 5.6). Measure again before you change one: lowering a limit to save
money has cost more, because every cut writes the cache again.

## The settings

| Setting | Value measured best | What it does | Why not more or less |
|---|---|---|---|
| `carryTurnsK` | 200 | Earlier turns stay word for word while the prompt cache is warm | Shows more per dollar than a larger view. At 350: 56% in sight for 7% more cost, and answers start about 1 s later above 400K tokens |
| `refreshTokensK` | 250 | When a turn passes this, its work moves into the view | At 20 a turn was cut 934 times in four days, at the same cost as 96 |
| `contextBudgetK` | 330 | Ceiling of the whole request | Must stay above fixed part (about 24K) + view (about 35K) + `refreshTokensK`, or it cuts first |
| `memoryViewKB` | 128 | Size of the summarized past | Four times the size takes what is in sight only from 33% to 45% |
| `compactor` | Sonnet 5.6, thinking off | Writes most summaries | Haiku 5.5 thinking: 25 false statements against 7 and 9 serious against 2, in 84 judgements; four times slower |
| `deepCompactor` | Opus 5.6, medium | Writes the summaries of 16 messages or more, 6% of them | Half of the serious errors were there. Opus medium 3, Sonnet high 6, Sonnet off 8, in 120 |
| `workerCompactAtTokens` | 200000 | When a contract worker compacts | At 120000 workers stopped 559 times in eight days; at 200000, 200 times |

`carryTurnsK`, `memoryViewKB` and `workerCompactAtTokens` have their own defaults in `src/settings.ts`; a profile sets the rest.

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
