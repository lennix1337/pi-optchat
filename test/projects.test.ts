import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import {
  PROJECTS,
  knownProjects,
  loadProjectRegistry,
  projectOf,
  projectOfRepo,
  projectOfRun,
  saveProjectRegistry,
  setProjectRegistry,
} from '../src/projects.ts';

test('default project registry is empty when no user config exists', () => {
  const dir = mkdtempSync(join(tmpdir(), 'projects-empty-'));
  const prev = process.env.OPTCHAT_PROJECTS_CONFIG;
  process.env.OPTCHAT_PROJECTS_CONFIG = join(dir, 'projects.json');
  setProjectRegistry(null);
  try {
    assert.deepEqual(PROJECTS, []);
    assert.deepEqual(knownProjects(), []);
    assert.equal(projectOfRepo('anything'), undefined);
    assert.equal(projectOf('/home/dev/work/anything'), undefined);
    assert.deepEqual(loadProjectRegistry(), { version: 1, workspaceRoots: [], projects: [] });
  } finally {
    if (prev === undefined) delete process.env.OPTCHAT_PROJECTS_CONFIG;
    else process.env.OPTCHAT_PROJECTS_CONFIG = prev;
    setProjectRegistry(null);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('project registry loads workspace roots and repo rules from OPTCHAT_PROJECTS_CONFIG', () => {
  const dir = mkdtempSync(join(tmpdir(), 'projects-config-'));
  const configPath = join(dir, 'projects.json');
  const prev = process.env.OPTCHAT_PROJECTS_CONFIG;
  process.env.OPTCHAT_PROJECTS_CONFIG = configPath;
  setProjectRegistry(null);
  try {
    saveProjectRegistry({
      version: 1,
      workspaceRoots: ['/home/dev/workspaces', 'D:/code'],
      projects: [
        { project: 'web-app', repos: ['^frontend-', '^ui-kit$'] },
        { project: 'platform', repos: ['^api-'] },
      ],
    }, configPath);

    assert.deepEqual(knownProjects(), ['web-app', 'platform']);
    assert.equal(projectOfRepo('frontend-portal'), 'web-app');
    assert.equal(projectOfRepo('ui-kit'), 'web-app');
    assert.equal(projectOfRepo('api-gateway'), 'platform');
    assert.equal(projectOfRepo('unmapped-repo'), undefined);

    assert.equal(projectOf('cd /home/dev/workspaces/frontend-portal && npm test'), 'web-app');
    assert.equal(projectOf('D:\\code\\api-gateway\\src\\index.ts'), 'platform');

    const messages = [{
      role: 'assistant',
      content: [
        { type: 'toolCall', name: 'read', arguments: { path: '/home/dev/workspaces/frontend-portal/a.ts' } },
        { type: 'toolCall', name: 'read', arguments: { path: '/home/dev/workspaces/frontend-portal/b.ts' } },
        { type: 'toolCall', name: 'edit', arguments: { path: 'D:/code/api-gateway/src/main.ts' } },
      ],
    }] as unknown as AgentMessage[];
    assert.equal(projectOfRun(messages), 'platform');
  } finally {
    if (prev === undefined) delete process.env.OPTCHAT_PROJECTS_CONFIG;
    else process.env.OPTCHAT_PROJECTS_CONFIG = prev;
    setProjectRegistry(null);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('invalid project registry files fall back cleanly to an empty registry', () => {
  const dir = mkdtempSync(join(tmpdir(), 'projects-invalid-'));
  const configPath = join(dir, 'projects.json');
  const prev = process.env.OPTCHAT_PROJECTS_CONFIG;
  process.env.OPTCHAT_PROJECTS_CONFIG = configPath;
  setProjectRegistry(null);
  try {
    writeFileSync(configPath, '{not valid json');
    assert.deepEqual(knownProjects(), []);
    assert.equal(projectOfRepo('frontend-portal'), undefined);
  } finally {
    if (prev === undefined) delete process.env.OPTCHAT_PROJECTS_CONFIG;
    else process.env.OPTCHAT_PROJECTS_CONFIG = prev;
    setProjectRegistry(null);
    rmSync(dir, { recursive: true, force: true });
  }
});
