import { basename } from 'node:path';
import { createEditToolDefinition, createReadToolDefinition, createWriteToolDefinition, type ExtensionAPI } from '@earendil-works/pi-coding-agent';

interface Running { tool: string; args: string; parent?: string; done: Promise<void>; end: () => void }

/**
 * Pi runs the calls of one step together, so a `read` of a file the same step creates (a screenshot, then a look at it) found no file,
 * or the one from before. This `read` first waits for the calls the step made before it that name the file; nothing else waits.
 * Only calls with the same parent count: a read made by a script never waits for that script.
 * A step that writes or edits runs whole in the order asked, Pi's own `sequential` mode: a command sent after an edit ran on the file from before it.
 */
export function registerInOrder(pi: ExtensionAPI, cwd: string) {
  const running = new Map<string, Running>(), read = createReadToolDefinition(cwd);
  pi.on('turn_start', () => running.clear());
  pi.on('tool_execution_start', event => {
    const { promise: done, resolve: end } = Promise.withResolvers<void>();
    running.set(event.toolCallId, { tool: event.toolName, args: JSON.stringify(event.args ?? null), parent: event.parentToolCallId, done, end });
  });
  pi.on('tool_execution_end', event => { running.get(event.toolCallId)?.end(); running.delete(event.toolCallId); });
  const before = (id: string, path: string) => {
    const own = running.get(id), name = basename(path), calls = [...running];
    return !own || !name ? [] : calls.slice(0, calls.findIndex(([other]) => other === id))
      .filter(([, call]) => call.tool !== 'read' && call.parent === own.parent && call.args.includes(name)).map(([, call]) => call.done);
  };
  pi.registerTool({ ...createWriteToolDefinition(cwd), executionMode: 'sequential' });
  pi.registerTool({ ...createEditToolDefinition(cwd), executionMode: 'sequential' });
  pi.registerTool({ ...read, async execute(id, args, signal, onUpdate, ctx) {
    const writers = before(id, args.path);
    if (writers.length) await Promise.race([Promise.all(writers), new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }))]);
    return read.execute(id, args, signal, onUpdate, ctx);
  } });
}
