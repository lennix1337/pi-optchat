import { Type } from 'typebox';
import { stringEnum } from './string-enum.ts';
import { WORKER_KINDS } from './crew.ts';
import { PAGE } from './memory.ts';
import { FIND } from './zoom-navigation.ts';

export const CWD_DOC = 'Project directory (~ allowed; loads its AGENTS.md). Default: current cwd.';

const freezeTree = <T>(value: T): T => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Reflect.ownKeys(value)) freezeTree(Reflect.get(value, key));
    Object.freeze(value);
  }
  return value;
};

const spawnTask = { task: Type.String(), cwd: Type.Optional(Type.String({ description: CWD_DOC })),
    kind: Type.Optional(stringEnum(WORKER_KINDS, { description: 'Manager-mode worker (requires contract); profile sets model per kind in your provider/account unless model is given.' })),
    model: Type.Optional(Type.String({ description: 'Explicit model as provider/model; overrides kind tier/account (unknown fails).' })),
    project: Type.Optional(Type.String({ description: 'Area (folder, name, or repo) whose specialist briefs the worker; default from cwd.' })),
    peer: Type.Optional(Type.String({ minLength: 1, description: 'Author run id to pair with via tell_peer (same project, max 6 info-only messages, copied to you).' })),
    mcp: Type.Optional(Type.Boolean({ description: 'true loads external MCP via codemode (default only for hard); false skips.' })) };

/** Static tool schemas are shared; each child still gets fresh tools and session-bound closures. */
export const childToolSchemas = freezeTree({
  spawn: Type.Object({ tasks: Type.Array(Type.Object({ ...spawnTask,
    commitmentId: Type.Optional(Type.String({ description: 'Open commitment ID to link before start.' })) }, { additionalProperties: false }), { minItems: 1 }) }, { additionalProperties: false }),
  delegate: Type.Object({ tasks: Type.Array(Type.Object(spawnTask, { additionalProperties: false }), { minItems: 1 }) }, { additionalProperties: false }),
  tell: Type.Object({ id: Type.String(), message: Type.String() }, { additionalProperties: false }),
  retarget: Type.Object({ id: Type.String(), message: Type.String(), model: Type.Optional(Type.String({ description: 'Exact provider/model; omitted preserves the saved model.' })), thinking: Type.Optional(stringEnum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const, { description: 'Omitted preserves the saved thinking level.' })) }, { additionalProperties: false }),
  parent: Type.Object({ message: Type.String() }, { additionalProperties: false }),
  peer: Type.Object({ message: Type.String() }, { additionalProperties: false }),
  specialistMemory: Type.Object({ id: Type.Optional(Type.Integer({ minimum: 0 })), n: Type.Optional(Type.Integer({ minimum: 1 })),
    findText: Type.Optional(Type.String({ minLength: 1, maxLength: FIND.maxText })), offset: Type.Optional(Type.Integer({ minimum: 0 })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: PAGE })), run: Type.Optional(Type.String({ minLength: 1, description: 'A run id of your own project: opens its transcript.' })),
    append: Type.Optional(Type.String({ minLength: 1 })), edits: Type.Optional(Type.Array(Type.Object({ oldText: Type.String({ minLength: 1 }), newText: Type.String() }, { additionalProperties: false }), { minItems: 1 })) }, { additionalProperties: false }),
});
