import { Type } from 'typebox';
import { stringEnum } from './string-enum.ts';
import { WORKER_KINDS } from './crew.ts';
import { PAGE } from './memory.ts';
import { FIND } from './zoom-navigation.ts';

export const CWD_DOC = 'Project directory the subagent works in (~ allowed); its AGENTS.md files load from there. Defaults to your current directory.';

const freezeTree = <T>(value: T): T => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Reflect.ownKeys(value)) freezeTree(Reflect.get(value, key));
    Object.freeze(value);
  }
  return value;
};

const EFFORTS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
const spawnTask = { task: Type.String(), cwd: Type.Optional(Type.String({ description: CWD_DOC })),
    kind: Type.Optional(stringEnum(WORKER_KINDS, { description: 'Manager mode worker; the task must then be a contract. Unless `model` is given, the profile\'s route of the kind runs on the account whose quota should be spent first.' })),
    model: Type.Optional(Type.String({ description: 'Explicit model as provider/model, e.g. anthropic-account-2/sonnet or openai-codex-account-2/terra (a family name is its newest version) or an exact id. Overrides the kind\'s model, keeps its effort, and may use any account or provider; one that does not exist fails the spawn instead of being replaced. Omit it to spend your own quota.' })),
    thinking: Type.Optional(stringEnum(EFFORTS, { description: 'Effort for this task, with or without `model`; omitted keeps the kind\'s.' })),
    project: Type.Optional(Type.String({ description: 'Area (its folder, name or one of its repos) whose specialist briefs the worker; default from cwd.' })),
    mcp: Type.Optional(Type.Boolean({ description: 'true gives a worker the external MCP servers, called from codemode; only hard has them without it. false leaves them out.' })) };

/** Static tool schemas are shared; each child still gets fresh tools and session-bound closures. */
export const childToolSchemas = freezeTree({
  spawn: Type.Object({ tasks: Type.Array(Type.Object({ ...spawnTask,
    commitmentId: Type.Optional(Type.String({ description: 'ID of an existing open commitment to link to this run before it starts.' })) }, { additionalProperties: false }), { minItems: 1 }) }, { additionalProperties: false }),
  delegate: Type.Object({ tasks: Type.Array(Type.Object(spawnTask, { additionalProperties: false }), { minItems: 1 }) }, { additionalProperties: false }),
  tell: Type.Object({ id: Type.String(), message: Type.String() }, { additionalProperties: false }),
  retarget: Type.Object({ id: Type.String(), message: Type.String(), model: Type.Optional(Type.String({ description: 'provider/model, exact or a family name for its newest version; omitted preserves the saved model.' })), thinking: Type.Optional(stringEnum(EFFORTS, { description: 'Omitted preserves the saved thinking level.' })) }, { additionalProperties: false }),
  parent: Type.Object({ message: Type.String() }, { additionalProperties: false }),
  specialistMemory: Type.Object({ id: Type.Optional(Type.Integer({ minimum: 0 })), n: Type.Optional(Type.Integer({ minimum: 1 })),
    findText: Type.Optional(Type.String({ minLength: 1, maxLength: FIND.maxText })), offset: Type.Optional(Type.Integer({ minimum: 0 })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: PAGE })), run: Type.Optional(Type.String({ minLength: 1, description: 'A run id of your own project: opens its transcript.' })),
    append: Type.Optional(Type.String({ minLength: 1 })), edits: Type.Optional(Type.Array(Type.Object({ oldText: Type.String({ minLength: 1 }), newText: Type.String() }, { additionalProperties: false }), { minItems: 1 })) }, { additionalProperties: false }),
});
