export type ToolUse = { name?: string; arguments?: Record<string, unknown> };
export type Hooks = { on(event: string, handler: (event: any, ctx: any) => unknown): unknown };
