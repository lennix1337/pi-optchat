#!/usr/bin/env node

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { initAssistant, pickFreePort } from '../src/ops/init.ts';

const usage = `Usage: node assistant/scripts/init.mjs [options]
Interactive first-time setup wizard for the local OptChat assistant.
Creates owner-only private directories and files, generates a random bearer token (never printed),
picks a free loopback port, writes the server config and client assistant.json, and verifies privacy.

Options:
  --profile <id>               Profile identifier (default: default)
  --dir <absolute-path>        Private storage directory for config and SQLite databases
  --config <absolute-path>     Explicit server config JSON path (default: <dir>/assistant-config.json)
  --port <1..65535>            Loopback port (default: auto-picked free port)
  --client-dir <absolute-path> Profile directory for client assistant.json (use --no-client to skip)
  --no-client                  Skip writing client assistant.json
  --notifications              Enable local notifications consent
  --executor-dir <abs-path>    Enable draft executor with this Pi agent directory
  --executor-channels <list>   Comma-separated channels for draft executor (e.g. Pessoal,Voz)
  --executor-provider <name>   Optional pinned executor provider
  --executor-model <name>      Optional pinned executor model
  --google-client <abs-path>   Import Google Desktop app client JSON into the local vault
  --google-connections <list>  Comma-separated Google connection names (e.g. pessoal,trabalho)
  --google-tz <IANA>           Time zone for Google daily briefing
  --google-daily-at <HH:MM>    Daily briefing time (default: 08:00)
  --projects-file <abs-path>   Path for projects.json registry (default: <OPTCHAT_HOME>/projects.json)
  --overwrite                  Overwrite an existing config without prompting
  --backup                     Back up an existing config before writing
  --non-interactive            Run without interactive prompts using provided flags/defaults
  --help                       Show this help message`;

function optchatHome() {
  return resolve(process.env.OPTCHAT_HOME ?? join(homedir(), '.optchat'));
}

async function promptText(rl, question, fallback) {
  const suffix = fallback ? ` [${fallback}]` : '';
  const answer = (await rl.question(`${question}${suffix}: `)).trim();
  return answer || fallback;
}

async function promptYesNo(rl, question, defaultYes = false) {
  const hint = defaultYes ? '[S/n]' : '[s/N]';
  const answer = (await rl.question(`${question} ${hint}: `)).trim().toLowerCase();
  if (!answer) return defaultYes;
  return ['s', 'sim', 'y', 'yes'].includes(answer);
}

function splitCsv(value) {
  return String(value ?? '').split(',').map(part => part.trim()).filter(Boolean);
}

async function run() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        profile: { type: 'string' },
        dir: { type: 'string' },
        config: { type: 'string' },
        port: { type: 'string' },
        'client-dir': { type: 'string' },
        'no-client': { type: 'boolean' },
        notifications: { type: 'boolean' },
        'executor-dir': { type: 'string' },
        'executor-channels': { type: 'string' },
        'executor-provider': { type: 'string' },
        'executor-model': { type: 'string' },
        'google-client': { type: 'string' },
        'google-connections': { type: 'string' },
        'google-tz': { type: 'string' },
        'google-daily-at': { type: 'string' },
        'projects-file': { type: 'string' },
        overwrite: { type: 'boolean' },
        backup: { type: 'boolean' },
        'non-interactive': { type: 'boolean' },
        help: { type: 'boolean' },
      },
      strict: true,
    }));
  } catch {
    console.error(usage);
    process.exitCode = 2;
    return;
  }

  if (values.help) {
    process.stdout.write(`${usage}\n`);
    return;
  }

  const interactive = !values['non-interactive'] && Boolean(process.stdin.isTTY);
  const rl = interactive ? createInterface({ input: process.stdin, output: process.stderr }) : null;

  try {
    if (interactive) {
      console.error('OptChat Assistant · Assistente de configuração inicial');
      console.error('O token gerado será salvo apenas nos arquivos privados (nunca impresso no terminal).\n');
    }

    const home = optchatHome();
    const profileId = interactive
      ? await promptText(rl, 'Nome do perfil (profileId)', values.profile ?? 'default')
      : (values.profile ?? 'default');

    const defaultStorageDir = values.dir ?? join(home, 'assistant', profileId);
    const storageDir = resolve(interactive
      ? await promptText(rl, 'Diretório privado de armazenamento', defaultStorageDir)
      : defaultStorageDir);
    if (!isAbsolute(storageDir)) throw new Error('invalid_storage_dir');

    const configPath = resolve(values.config ?? join(storageDir, 'assistant-config.json'));

    let overwrite = Boolean(values.overwrite);
    let backup = Boolean(values.backup);
    if (existsSync(configPath) && !overwrite && !backup) {
      if (!interactive) throw new Error('config_exists');
      const confirmBackup = await promptYesNo(
        rl,
        `Já existe uma configuração em ${configPath}. Fazer backup e recriar?`,
        false,
      );
      if (!confirmBackup) {
        console.error('Cancelado. Nenhum arquivo existente foi alterado.');
        process.exitCode = 1;
        return;
      }
      backup = true;
    }

    const suggestedPort = values.port ? Number(values.port) : await pickFreePort();
    const portAnswer = interactive
      ? await promptText(rl, 'Porta loopback (127.0.0.1)', String(suggestedPort))
      : String(suggestedPort);
    const port = Number(portAnswer);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid_port');

    let clientDir;
    if (!values['no-client']) {
      const defaultClientDir = values['client-dir'] ?? join(home, 'profiles', profileId);
      if (interactive && !values['client-dir']) {
        const writeClient = await promptYesNo(rl, `Salvar assistant.json do cliente em ${defaultClientDir}?`, true);
        if (writeClient) clientDir = resolve(defaultClientDir);
      } else {
        clientDir = resolve(defaultClientDir);
      }
    }

    let notifications = values.notifications ? true : undefined;
    if (interactive && notifications === undefined) {
      if (await promptYesNo(rl, 'Ativar notificações locais (texto fixo, sem conteúdo de tarefas)?', false)) {
        notifications = true;
      }
    }

    let executor;
    if (values['executor-dir']) {
      const channels = splitCsv(values['executor-channels'] ?? 'Pessoal,Voz');
      executor = {
        agentDir: resolve(values['executor-dir']),
        channels: channels.length ? channels : ['Pessoal'],
        ...(values['executor-provider'] && values['executor-model']
          ? { provider: values['executor-provider'], model: values['executor-model'] }
          : {}),
      };
    } else if (interactive && await promptYesNo(rl, 'Configurar executor de rascunhos (opcional)?', false)) {
      const agentDir = resolve(await promptText(rl, 'Diretório de credenciais Pi (agentDir)', join(homedir(), '.pi', 'agent')));
      const channelsRaw = await promptText(rl, 'Canais autorizados (separados por vírgula)', 'Pessoal,Voz');
      const channels = splitCsv(channelsRaw);
      const provider = (await promptText(rl, 'Provedor fixo (deixe vazio para rotacionar contas)', '')).trim();
      const model = provider ? (await promptText(rl, 'Modelo fixo', '')).trim() : '';
      executor = {
        agentDir,
        channels: channels.length ? channels : ['Pessoal'],
        ...(provider && model ? { provider, model } : {}),
      };
    }

    let google;
    if (values['google-client'] || values['google-connections']) {
      google = {
        ...(values['google-client'] ? { clientJsonPath: resolve(values['google-client']) } : {}),
        ...(values['google-connections'] ? { connections: splitCsv(values['google-connections']) } : {}),
        ...(values['google-tz'] ? { timeZone: values['google-tz'] } : {}),
        ...(values['google-daily-at'] ? { dailyAt: values['google-daily-at'] } : {}),
      };
    } else if (interactive && await promptYesNo(rl, 'Configurar credenciais desktop do Google (somente leitura, opcional)?', false)) {
      const clientFile = (await promptText(rl, 'Caminho do JSON "Desktop app" baixado do Google Cloud (vazio para pular)', '')).trim();
      const connections = splitCsv(await promptText(rl, 'Nomes das conexões para resumo diário (ex.: pessoal,trabalho; vazio para pular)', ''));
      const defaultTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const timeZone = connections.length ? await promptText(rl, 'Fuso horário (IANA)', defaultTz) : undefined;
      const dailyAt = connections.length ? await promptText(rl, 'Horário do resumo diário (HH:MM)', '08:00') : undefined;
      if (clientFile || connections.length) {
        google = {
          ...(clientFile ? { clientJsonPath: resolve(clientFile) } : {}),
          ...(connections.length ? { connections, timeZone, dailyAt } : {}),
        };
      }
    }

    let projects;
    if (interactive && await promptYesNo(rl, 'Configurar pastas de repositórios e canais de projeto (projects.json, opcional)?', false)) {
      const rootsRaw = await promptText(rl, 'Pastas raiz de repositórios (separadas por vírgula, ex.: /home/voce/code)', '');
      const workspaceRoots = splitCsv(rootsRaw);
      const rules = [];
      for (;;) {
        const project = (await promptText(rl, 'Nome do canal/projeto (vazio para finalizar)', '')).trim();
        if (!project) break;
        const repos = splitCsv(await promptText(rl, `Padrões de repositório para "${project}" (regex separados por vírgula, ex.: ^meu-app)`, `^${project}`));
        if (repos.length) rules.push({ project, repos });
      }
      if (workspaceRoots.length || rules.length) {
        projects = {
          filePath: resolve(values['projects-file'] ?? join(home, 'projects.json')),
          workspaceRoots,
          rules,
        };
      }
    }

    const result = await initAssistant({
      profileId,
      storageDir,
      configPath,
      port,
      ...(clientDir ? { clientDir } : {}),
      ...(notifications !== undefined ? { notifications } : {}),
      ...(executor ? { executor } : {}),
      ...(google ? { google } : {}),
      ...(projects ? { projects } : {}),
      overwrite,
      backup,
    });

    if (interactive) {
      console.error('\nConfiguração criada e verificada com permissões restritas ao usuário:');
      console.error(`  Configuração do servidor: ${result.configPath}`);
      console.error(`  Endpoint loopback:        ${result.endpoint}`);
      if (result.clientConfigPath) console.error(`  Cliente assistant.json:   ${result.clientConfigPath}`);
      if (result.googleClientId) console.error(`  Cliente Google salvo:     ${result.googleClientId}`);
      if (result.projectsConfigPath) console.error(`  Registro de projetos:     ${result.projectsConfigPath}`);
      if (result.backupPath) console.error(`  Backup anterior:          ${result.backupPath}`);
      console.error(`\nPróximo passo:\n  ${result.startCommand}`);
    } else {
      console.log(JSON.stringify({ result: 'initialized', ...result }));
    }
  } finally {
    rl?.close();
  }
}

run().catch(error => {
  const message = error instanceof Error ? error.message : String(error);
  const code = /^[a-z][a-z_]*$/.test(message) ? message : 'unexpected';
  console.error(`Init failed (${code})${code === 'config_exists' ? ': configuration already exists; pass --backup or --overwrite to replace it.' : ''}`);
  process.exitCode = 1;
});
