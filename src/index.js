#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tools } from './tools.js';
import { loadSkills } from './skills.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const envFile = path.resolve(__dirname, '..', '.env');
if (fs.existsSync(envFile) && typeof process.loadEnvFile === 'function') {
  try {
    process.loadEnvFile(envFile);
  } catch (err) {
    console.error('Could not load local .env: ' + err.message);
  }
}

const catalog = loadSkills();
const SKILLS_EXTENSION = 'io.modelcontextprotocol/skills';
const READ_ONLY_TOOLS = new Set([
  'list_boards',
  'list_projects',
  'get_project_metadata',
  'get_sprints',
  'get_sprint_issues',
  'get_sprint_report',
  'get_velocity_report',
  'get_issue',
  'get_issue_hierarchy',
  'search_issues',
  'list_epics',
]);

function ok(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

function wrap(handler) {
  return async (args) => {
    try {
      return ok(await handler(args));
    } catch (err) {
      return { content: [{ type: 'text', text: err.message }], isError: true };
    }
  };
}

function createServer() {
  const skillUris = catalog.entries().map((entry) => entry.uri);
  const instructions =
    'Servidor MCP local para Jira Cloud (proyectos, Epics, historias, tareas, subtareas, sprints y busqueda JQL). ' +
    'Usa create_epic o create_issue_tree para crear jerarquias (Epic primero, hijos con parent). ' +
    'Antes de cualquier escritura, muestra un preview compacto y pide confirmacion explicita al usuario (Si/No); usa dryRun:true para previsualizar sin escribir. ' +
    'Las descripciones y comentarios se pasan en Markdown y se convierten a ADF. ' +
    (skillUris.length
      ? 'Skills del servidor (extension ' + SKILLS_EXTENSION + '): ' + skillUris.join(', ') + '. Lee skill://jira-epic/SKILL.md con resources/read (o skills/get) para el flujo de Epics.'
      : '');

  const server = new McpServer(
    { name: 'jira-mcp', version: '1.2.0' },
    {
      capabilities: {
        tools: {},
        resources: {},
        extensions: {
          [SKILLS_EXTENSION]: { directoryRead: true },
        },
      },
      instructions,
    },
  );

  for (const tool of tools) {
    const annotations = READ_ONLY_TOOLS.has(tool.name)
      ? { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
      : { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations,
      },
      wrap(tool.handler),
    );
  }

  // Expose every skill file as a standard MCP resource (readable via resources/read).
  for (const resource of catalog.listResources()) {
    server.registerResource(
      resource.name,
      resource.uri,
      {
        mimeType: resource.mimeType,
        ...(resource.description ? { description: resource.description } : {}),
      },
      async (uri) => {
        const found = catalog.read(uri.toString());
        if (!found) {
          throw new McpError(ErrorCode.InvalidParams, 'Skill resource not found: ' + uri.toString());
        }
        const content = found.text !== undefined ? { text: found.text } : { blob: found.blob };
        return {
          contents: [
            {
              uri: uri.toString(),
              mimeType: found.mimeType,
              ...content,
            },
          ],
        };
      },
    );
  }

  // MCP Skills extension: skills/list, skills/get, resources/directory/read.
  const listSkillsSchema = z
    .object({
      method: z.literal('skills/list'),
      params: z
        .object({
          cursor: z.string().optional(),
        })
        .passthrough()
        .optional(),
    })
    .passthrough();

  const getSkillSchema = z
    .object({
      method: z.literal('skills/get'),
      params: z
        .object({
          uri: z.string(),
        })
        .passthrough(),
    })
    .passthrough();

  const directoryReadSchema = z
    .object({
      method: z.literal('resources/directory/read'),
      params: z
        .object({
          uri: z.string(),
          cursor: z.string().optional(),
        })
        .passthrough(),
    })
    .passthrough();

  server.server.setRequestHandler(listSkillsSchema, async (request) => {
    let page;
    try {
      page = catalog.list({ cursor: request.params?.cursor });
    } catch (err) {
      throw new McpError(ErrorCode.InvalidParams, err.message);
    }
    return {
      resultType: 'complete',
      skills: page.skills,
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      ttlMs: 300000,
      cacheScope: 'public',
    };
  });

  server.server.setRequestHandler(getSkillSchema, async (request) => {
    const entry = catalog.get(request.params.uri);
    if (!entry) {
      throw new McpError(ErrorCode.InvalidParams, 'Unknown skill URI: ' + request.params.uri);
    }
    return {
      resultType: 'complete',
      skill: entry,
      ttlMs: 300000,
      cacheScope: 'public',
    };
  });

  server.server.setRequestHandler(directoryReadSchema, async (request) => {
    const dir = catalog.readDirectory(request.params.uri, { cursor: request.params.cursor });
    if (!dir) {
      throw new McpError(ErrorCode.InvalidParams, 'Directory not found: ' + request.params.uri);
    }
    return {
      resultType: 'complete',
      resources: dir.resources,
      ...(dir.nextCursor ? { nextCursor: dir.nextCursor } : {}),
      ttlMs: 300000,
      cacheScope: 'public',
    };
  });

  return server;
}

if (process.argv.includes('--version') || process.argv.includes('-v')) {
  console.log('1.2.0');
  process.exit(0);
}

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log('jira-mcp - local MCP server for Jira Cloud');
  console.log('');
  console.log('Usage: node src/index.js [--tools] [--skills] [--version] [--help]');
  console.log('  --tools    Print the tool list and exit');
  console.log('  --skills   Print the skill list and exit');
  console.log('  --version  Print the package version');
  console.log('  --help     Print this help');
  process.exit(0);
}

if (process.argv.includes('--tools')) {
  console.log('jira-mcp - ' + tools.length + ' tools:\n');
  for (const tool of tools) console.log('- ' + tool.name + ': ' + tool.description);
  process.exit(0);
}

if (process.argv.includes('--skills')) {
  const entries = catalog.entries();
  console.log('jira-mcp - ' + entries.length + ' skills:\n');
  for (const entry of entries) {
    console.log('- ' + entry.uri + ' (' + entry.resources.length + ' files): ' + entry.frontmatter.description);
  }
  process.exit(0);
}

const server = createServer();
console.error('jira-mcp MCP server ready (' + tools.length + ' tools, ' + catalog.entries().length + ' skills)');
const transport = new StdioServerTransport();
await server.connect(transport);
