import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ArtifactRegistry, type ArtifactType } from '../src/artifacts/registry.ts';

export const profileId = 'artifact-profile';
const samplesDir = fileURLToPath(new URL('./fixtures/artifacts/', import.meta.url));
/** One hand-authored stand-in per supported type; producer IDs name the skills whose outputs they represent. */
export const samples: { type: ArtifactType; file: string; producerId: string }[] = [
  { type: 'document', file: 'relatorio-semanal.md', producerId: 'skill:writing-plans' },
  { type: 'slides', file: 'apresentacao.html', producerId: 'skill:frontend-design' },
  { type: 'page', file: 'pagina-inicial.html', producerId: 'skill:frontend-design' },
  { type: 'dashboard', file: 'painel-metricas.html', producerId: 'skill:impeccable' },
  { type: 'design', file: 'cartao-visual.svg', producerId: 'skill:implement-design' },
  { type: 'design_system', file: 'tokens.json', producerId: 'skill:ui-ux-pro-max' },
];

type Paths = { dir: string; sources: string; root: string; database: string };
const open = (paths: Paths) => new ArtifactRegistry({ databasePath: paths.database, profileId, root: paths.root, sourceRoots: [paths.sources] });

/** Disposable producer-output folder, managed artifact root and registry database that survive a reopen. */
export function artifactFixture(fn: (f: { paths: Paths; registry: ArtifactRegistry; reopen: () => ArtifactRegistry }) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-artifacts-'));
  const paths: Paths = { dir, sources: join(dir, 'skill-output'), root: join(dir, 'managed-artifacts'), database: join(dir, 'artifacts.db') };
  cpSync(samplesDir, paths.sources, { recursive: true });
  let registry = open(paths);
  try {
    fn({ paths, registry, reopen: () => { registry.close(); return registry = open(paths); } });
  } finally { registry.close(); rmSync(dir, { recursive: true, force: true }); }
}
