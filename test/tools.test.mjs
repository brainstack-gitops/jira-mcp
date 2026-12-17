import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startFakeJira } from './helpers/fake-jira.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverEntry = path.resolve(__dirname, '..', 'src', 'index.js');

let fake;
let client;

async function call(name, args) {
  const result = await client.callTool({ name, arguments: args });
  const text = result.content?.[0]?.text ?? '';
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { isError: Boolean(result.isError), text, json };
}

function issueRequests() {
  return fake.state.requests.filter((r) => r.method === 'POST' && r.path === '/rest/api/3/issue');
}

before(async () => {
  fake = await startFakeJira();
  client = new Client({ name: 'jira-mcp-tools-test', version: '1.0.0' }, { capabilities: {} });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
    env: { ...process.env, ...fake.env },
    stderr: 'pipe',
  });
  await client.connect(transport);
});

after(async () => {
  await client?.close();
  await fake?.close();
});

test('project metadata is cached and lists Epic issue type', async () => {
  const first = await call('get_project_metadata', { projectKey: 'AA' });
  assert.equal(first.isError, false);
  assert.equal(first.json.key, 'AA');
  const epic = first.json.issueTypes.find((t) => t.name === 'Epic');
  assert.equal(epic.id, '10070');
  assert.equal(epic.subtask, false);
  const second = await call('get_project_metadata', { projectKey: 'aa' });
  assert.equal(second.isError, false);
  assert.equal(second.json.key, 'AA');
  const projectGets = fake.state.requests.filter((r) => r.method === 'GET' && r.path === '/rest/api/3/project/AA');
  assert.equal(projectGets.length, 1, 'metadata request cached');
});

test('create_epic dryRun builds a plan without writing to Jira', async () => {
  const beforeCount = issueRequests().length;
  const res = await call('create_epic', {
    projectKey: 'AA',
    summary: 'Epic de prueba',
    description: '## Objetivo\n\nTexto de prueba',
    labels: ['demo'],
    dryRun: true,
    children: [
      { summary: 'Historia A', children: [{ summary: 'Subtarea A1' }] },
      { summary: 'Tarea B', issueType: 'Task' },
    ],
  });
  assert.equal(res.isError, false, res.text);
  assert.equal(res.json.dryRun, true);
  const epic = res.json.planned[0];
  assert.equal(epic.issueType, 'Epic');
  assert.equal(epic.children[0].issueType, 'Story');
  assert.equal(epic.children[0].children[0].issueType, 'Subtask');
  assert.equal(epic.children[1].issueType, 'Task');
  assert.equal(issueRequests().length, beforeCount, 'dryRun must not POST issues');
});

test('create_epic creates Epic first then children with real parent keys, sequentially', async () => {
  const res = await call('create_epic', {
    projectKey: 'AA',
    summary: 'Epic de prueba',
    description: '## Objetivo\n\nTexto de prueba\n\n- item uno',
    labels: ['demo'],
    priority: 'Medium',
    children: [
      { summary: 'Historia A', children: [{ summary: 'Subtarea A1' }] },
      { summary: 'Tarea B', issueType: 'Task' },
    ],
  });
  assert.equal(res.isError, false, res.text);
  assert.equal(res.json.epicKey, 'AA-500');
  assert.equal(res.json.key, 'AA-500');
  assert.equal(res.json.issueType, 'Epic');
  assert.equal(res.json.createdCount, 4);
  assert.equal(res.json.url, fake.baseUrl + '/browse/AA-500');
  assert.deepEqual(fake.state.created, [
    { key: 'AA-500', type: 'Epic', parent: null },
    { key: 'AA-501', type: 'Story', parent: 'AA-500' },
    { key: 'AA-502', type: 'Subtask', parent: 'AA-501' },
    { key: 'AA-503', type: 'Task', parent: 'AA-500' },
  ]);
  const reqs = issueRequests();
  assert.equal(reqs.length, 4);
  assert.equal(reqs[0].body.fields.issuetype.name, 'Epic');
  assert.equal(reqs[0].body.fields.parent, undefined);
  assert.equal(reqs[0].body.fields.description.type, 'doc');
  assert.equal(reqs[0].body.fields.description.content[0].type, 'heading');
  assert.equal(reqs[1].body.fields.parent.key, 'AA-500');
  assert.equal(reqs[2].body.fields.parent.key, 'AA-501');
  assert.equal(reqs[3].body.fields.parent.key, 'AA-500');
  assert.equal(fake.state.issues.get('AA-502').fields.parent.key, 'AA-501');
  const tree = res.json.tree[0];
  assert.equal(tree.key, 'AA-500');
  assert.equal(tree.children.length, 2);
  assert.equal(tree.children[0].children[0].key, 'AA-502');
});

test('create_issue infers Story under Epic and Subtask under Story, and rejects nesting under subtask', async () => {
  const story = await call('create_issue', { projectKey: 'AA', parentKey: 'AA-500', summary: 'Story inferida' });
  assert.equal(story.isError, false, story.text);
  assert.equal(story.json.key, 'AA-504');
  assert.equal(story.json.issueType, 'Story');
  assert.equal(story.json.parent, 'AA-500');

  const subtask = await call('create_issue', { projectKey: 'AA', parentKey: 'AA-501', summary: 'Subtarea inferida', description: 'Hacer **algo**' });
  assert.equal(subtask.isError, false, subtask.text);
  assert.equal(subtask.json.key, 'AA-505');
  assert.equal(subtask.json.issueType, 'Subtask');
  assert.equal(subtask.json.parent, 'AA-501');
  const stored = fake.state.issues.get('AA-505');
  assert.equal(stored.fields.description.content[0].content[1].marks[0].type, 'strong');

  const nested = await call('create_issue', { projectKey: 'AA', parentKey: 'AA-502', summary: 'No permitido' });
  assert.equal(nested.isError, true);
  assert.match(nested.text, /Cannot create children under a subtask/);

  const unknownType = await call('create_issue', { projectKey: 'AA', issueType: 'Nope', summary: 'Mal tipo' });
  assert.equal(unknownType.isError, true);
  assert.match(unknownType.text, /Available: Task, Bug, Story, Epic, Subtask/);

  const reserved = await call('create_issue', { projectKey: 'AA', summary: 'Reservado', customFields: { summary: 'otro' } });
  assert.equal(reserved.isError, true);
  assert.match(reserved.text, /reserved field/);
});

test('create_subtask uses project subtask type and surfaces Jira errors', async () => {
  const ok = await call('create_subtask', { parentKey: 'AA-501', summary: 'Subtarea directa' });
  assert.equal(ok.isError, false, ok.text);
  assert.equal(ok.json.key, 'AA-506');
  assert.equal(ok.json.issueType, 'Subtask');
  assert.equal(ok.json.parent, 'AA-501');

  const underEpic = await call('create_subtask', { parentKey: 'AA-500', summary: 'No válida en Jira' });
  assert.equal(underEpic.isError, true);
  assert.match(underEpic.text, /Jira API 400/);
  assert.match(underEpic.text, /Subtask cannot be created under an Epic/);
});

test('get_issue_hierarchy returns Epic -> children -> subtasks', async () => {
  const res = await call('get_issue_hierarchy', { issueKey: 'AA-500', depth: 2 });
  assert.equal(res.isError, false, res.text);
  assert.equal(res.json.key, 'AA-500');
  assert.equal(res.json.issueType, 'Epic');
  const children = new Map(res.json.children.map((c) => [c.key, c]));
  assert.ok(children.has('AA-501'));
  assert.ok(children.has('AA-503'));
  assert.ok(children.has('AA-504'));
  assert.equal(children.get('AA-501').issueType, 'Story');
  assert.deepEqual(children.get('AA-501').children.map((c) => c.key), ['AA-502', 'AA-505', 'AA-506']);
  assert.equal(children.get('AA-501').children[0].issueType, 'Subtask');
  assert.equal(children.get('AA-503').children, undefined);

  const shallow = await call('get_issue_hierarchy', { issueKey: 'AA-501', depth: 1, includeDescription: true });
  assert.equal(shallow.isError, false, shallow.text);
  assert.equal(shallow.json.key, 'AA-501');
  assert.equal(shallow.json.children.length, 3);
  const deep = await call('get_issue_hierarchy', { issueKey: 'AA-502', depth: 2 });
  assert.equal(deep.isError, false, deep.text);
  assert.equal(deep.json.issueType, 'Subtask');
  assert.equal(deep.json.children, undefined);
});

test('add_issues_to_epic attaches existing issues and validates target is Epic', async () => {
  const loose = await call('create_issue', { projectKey: 'AA', summary: 'Issue suelta' });
  assert.equal(loose.isError, false, loose.text);
  const looseKey = loose.json.key;
  assert.equal(loose.json.issueType, 'Task');

  const attached = await call('add_issues_to_epic', { epicKey: 'AA-500', issueKeys: [looseKey] });
  assert.equal(attached.isError, false, attached.text);
  assert.deepEqual(attached.json.updated, [looseKey]);
  assert.equal(attached.json.updatedCount, 1);
  assert.equal(attached.json.failed.length, 0);
  assert.equal(fake.state.issues.get(looseKey).fields.parent.key, 'AA-500');

  const wrongTarget = await call('add_issues_to_epic', { epicKey: 'AA-501', issueKeys: [looseKey] });
  assert.equal(wrongTarget.isError, true);
  assert.match(wrongTarget.text, /not Epic/);
});

test('list_epics filters by project, status and maps compact fields', async () => {
  const all = await call('list_epics', { projectKey: 'AA' });
  assert.equal(all.isError, false, all.text);
  assert.equal(all.json.total, 1);
  assert.equal(all.json.epics[0].key, 'AA-500');
  assert.equal(all.json.epics[0].summary, 'Epic de prueba');
  assert.equal(all.json.epics[0].status, 'To Do');
  assert.equal(all.json.epics[0].url, fake.baseUrl + '/browse/AA-500');

  const done = await call('list_epics', { projectKey: 'AA', status: 'Done' });
  assert.equal(done.isError, false, done.text);
  assert.equal(done.json.epics.length, 0);
});

test('update_issue edits markdown, assignee, parent and custom fields', async () => {
  const loose = await call('create_issue', { projectKey: 'AA', summary: 'Para editar', labels: ['a'] });
  const key = loose.json.key;
  const updated = await call('update_issue', {
    issueKey: key,
    description: '## Nuevo\n\nCon **negrita**',
    labels: ['b', 'c'],
    assigneeId: 'acc-123',
    dueDate: '2026-12-31',
    parentKey: 'AA-503',
    customFields: { customfield_10016: 5 },
  });
  assert.equal(updated.isError, false, updated.text);
  assert.equal(updated.json.updated, key);
  assert.ok(updated.json.updatedFields.includes('description'));
  assert.ok(updated.json.updatedFields.includes('parent'));
  const stored = fake.state.issues.get(key);
  assert.equal(stored.fields.labels[1], 'c');
  assert.equal(stored.fields.assignee.id, 'acc-123');
  assert.equal(stored.fields.duedate, '2026-12-31');
  assert.equal(stored.fields.parent.key, 'AA-503');
  assert.equal(stored.fields.customfield_10016, 5);
  assert.equal(stored.fields.description.content[0].type, 'heading');

  const unassign = await call('update_issue', { issueKey: key, assigneeId: null });
  assert.equal(unassign.isError, false, unassign.text);
  assert.equal(fake.state.issues.get(key).fields.assignee, null);

  const empty = await call('update_issue', { issueKey: key });
  assert.equal(empty.isError, true);
  assert.match(empty.text, /Nothing to update/);
});

test('search_issues uses /search/jql and falls back to legacy /search', async () => {
  const res = await call('search_issues', { jql: 'project = AA AND issuetype = Epic', maxResults: 10 });
  assert.equal(res.isError, false, res.text);
  assert.equal(res.json.total, 1);
  assert.equal(res.json.issues.nodes[0].key, 'AA-500');

  const beforeReqs = fake.state.requests.length;
  const fallback = await call('search_issues', { jql: 'project = AA AND issuetype = Epic AND FALLBACK' });
  assert.equal(fallback.isError, false, fallback.text);
  assert.ok(fallback.json.issues.nodes.length >= 1);
  const recent = fake.state.requests.slice(beforeReqs).map((r) => r.method + ' ' + r.path);
  assert.deepEqual(recent, ['POST /rest/api/3/search/jql', 'POST /rest/api/3/search']);
});

test('create_issue_tree creates nested issues under an existing Epic', async () => {
  const dry = await call('create_issue_tree', {
    parentKey: 'AA-500',
    dryRun: true,
    items: [{ summary: 'Tree story', children: [{ summary: 'Tree subtask' }] }],
  });
  assert.equal(dry.isError, false, dry.text);
  assert.equal(dry.json.dryRun, true);
  assert.equal(dry.json.planned[0].issueType, 'Story');
  assert.equal(dry.json.planned[0].children[0].issueType, 'Subtask');

  const beforeCount = issueRequests().length;
  const res = await call('create_issue_tree', {
    parentKey: 'AA-500',
    items: [{ summary: 'Tree story', children: [{ summary: 'Tree subtask', description: 'detalle' }] }],
  });
  assert.equal(res.isError, false, res.text);
  assert.equal(res.json.createdCount, 2);
  assert.equal(res.json.created[0].parent, 'AA-500');
  assert.equal(res.json.created[1].parent, res.json.created[0].key);
  assert.equal(issueRequests().length, beforeCount + 2);

  const withProject = await call('create_issue_tree', { projectKey: 'AA', items: [{ summary: 'Top one' }], dryRun: true });
  assert.equal(withProject.isError, false, withProject.text);
  assert.equal(withProject.json.planned[0].issueType, 'Task');

  const missing = await call('create_issue_tree', { items: [{ summary: 'Sin proyecto' }] });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /Provide projectKey or parentKey/);
});

test('existing sprint, transition, comment and issue tools remain functional', async () => {
  const sprints = await call('get_sprints', { boardId: 67 });
  assert.equal(sprints.isError, false, sprints.text);
  assert.equal(sprints.json.values[0].name, 'Sprint 7');

  const createdSprint = await call('create_sprint', { name: 'Sprint 9', boardId: 67, goal: 'Meta' });
  assert.equal(createdSprint.isError, false, createdSprint.text);
  assert.equal(createdSprint.json.name, 'Sprint 9');

  const moved = await call('move_issues_to_sprint', { sprintId: 7, issues: ['AA-503'] });
  assert.equal(moved.isError, false, moved.text);
  assert.equal(moved.json.moved, 1);

  const transition = await call('transition_issue', { issueKey: 'AA-500', transition: 'Done' });
  assert.equal(transition.isError, false, transition.text);
  assert.equal(transition.json.transition.name, 'Done');
  const after = await call('get_issue', { issueKey: 'AA-500', fields: ['summary', 'status'], plainDescription: false });
  assert.equal(after.isError, false, after.text);
  assert.equal(after.json.fields.status.name, 'Done');

  const comment = await call('add_comment', { issueKey: 'AA-500', body: 'Comentario **ok**' });
  assert.equal(comment.isError, false, comment.text);
  assert.equal(comment.json.body.type, 'doc');

  const badKey = await call('get_issue', { issueKey: 'no-es-key' });
  assert.equal(badKey.isError, true);
});

test('missing Epic issue type in project returns a clear error', async () => {
  const original = fake.state.requests.length;
  const res = await call('create_epic', { projectKey: 'ZZ', summary: 'Proyecto sin datos' });
  assert.equal(res.isError, true);
  assert.match(res.text, /Jira API 404/);
  assert.ok(fake.state.requests.length > original);
});
