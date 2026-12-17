import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { z } from 'zod';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverEntry = path.resolve(__dirname, '..', 'src', 'index.js');
const skillFile = path.resolve(__dirname, '..', 'skills', 'jira-epic', 'SKILL.md');

async function connect(env = {}) {
  const client = new Client({ name: 'jira-mcp-test', version: '1.0.0' }, { capabilities: {} });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
    env: { ...process.env, JIRA_SITE_URL: '', JIRA_EMAIL: '', JIRA_API_TOKEN: '', ...env },
    stderr: 'pipe',
  });
  await client.connect(transport);
  return client;
}

test('protocol: capabilities, tools, resources and skills extension', async () => {
  const client = await connect();
  try {
    const caps = client.getServerCapabilities();
    assert.ok(caps.extensions, 'server declares extensions capability');
    assert.deepEqual(caps.extensions['io.modelcontextprotocol/skills'], { directoryRead: true });
    assert.ok(caps.tools);
    assert.ok(caps.resources);

    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    for (const expected of ['create_epic', 'create_issue_tree', 'create_issue', 'create_subtask', 'get_project_metadata', 'get_issue_hierarchy', 'list_epics', 'add_issues_to_epic', 'search_issues', 'update_issue']) {
      assert.ok(names.includes(expected), 'missing tool ' + expected);
    }
    assert.ok(!names.some((n) => /delete|remove/i.test(n)), 'server must not expose delete tools');
    const createEpic = tools.find((t) => t.name === 'create_epic');
    assert.equal(createEpic.annotations.readOnlyHint, false);
    const search = tools.find((t) => t.name === 'search_issues');
    assert.equal(search.annotations.readOnlyHint, true);

    // Standard resources/read of a skill.
    const listed = await client.listResources();
    const skillResource = listed.resources.find((r) => r.uri === 'skill://jira-epic/SKILL.md');
    assert.ok(skillResource, 'SKILL.md listed as resource');
    assert.equal(skillResource.mimeType, 'text/markdown');

    const read = await client.readResource({ uri: 'skill://jira-epic/SKILL.md' });
    assert.equal(read.contents.length, 1);
    assert.equal(read.contents[0].mimeType, 'text/markdown');
    const raw = fs.readFileSync(skillFile, 'utf8');
    assert.equal(read.contents[0].text, raw);

    // Skills extension: skills/list with digests matching file bytes.
    const ListSkills = z.object({ resultType: z.literal('complete'), skills: z.array(z.any()), ttlMs: z.number(), cacheScope: z.string() }).passthrough();
    const listResult = await client.request({ method: 'skills/list', params: {} }, ListSkills);
    assert.equal(listResult.skills.length, 1);
    const skill = listResult.skills[0];
    assert.equal(skill.uri, 'skill://jira-epic/SKILL.md');
    assert.equal(skill.frontmatter.name, 'jira-epic');
    assert.equal(skill.resources.length, 1);
    assert.equal(skill.resources[0].uri, 'skill://jira-epic/SKILL.md');
    assert.equal(skill.resources[0].size, Buffer.byteLength(raw));
    assert.equal(skill.resources[0].digest, 'sha256:' + createHash('sha256').update(raw).digest('hex'));

    // skills/get.
    const GetSkill = z.object({ resultType: z.literal('complete'), skill: z.any(), ttlMs: z.number(), cacheScope: z.string() }).passthrough();
    const getResult = await client.request({ method: 'skills/get', params: { uri: 'skill://jira-epic/SKILL.md' } }, GetSkill);
    assert.equal(getResult.skill.uri, skill.uri);
    assert.deepEqual(getResult.skill.resources, skill.resources);

    // Unknown skill -> JSON-RPC InvalidParams (-32602).
    await assert.rejects(
      client.request({ method: 'skills/get', params: { uri: 'skill://missing/SKILL.md' } }, GetSkill),
      (err) => err.code === -32602,
    );

    // resources/directory/read for the skill root.
    const DirRead = z.object({ resultType: z.literal('complete'), resources: z.array(z.any()), ttlMs: z.number(), cacheScope: z.string() }).passthrough();
    const dir = await client.request({ method: 'resources/directory/read', params: { uri: 'skill://jira-epic' } }, DirRead);
    assert.equal(dir.resources.length, 1);
    assert.equal(dir.resources[0].uri, 'skill://jira-epic/SKILL.md');
    assert.equal(dir.resources[0].mimeType, 'text/markdown');

    await assert.rejects(
      client.request({ method: 'resources/directory/read', params: { uri: 'skill://jira-epic/SKILL.md' } }, DirRead),
      (err) => err.code === -32602,
    );
  } finally {
    await client.close();
  }
});

test('protocol: missing credentials produce a clear tool error without crashing', async () => {
  const client = await connect();
  try {
    const result = await client.callTool({ name: 'list_projects', arguments: {} });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Missing environment variables/);
    assert.match(result.content[0].text, /JIRA_SITE_URL/);
    assert.doesNotMatch(result.content[0].text, /test-token/);
  } finally {
    await client.close();
  }
});
