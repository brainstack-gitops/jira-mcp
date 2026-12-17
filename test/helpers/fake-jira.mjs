import http from 'node:http';

const ISSUE_TYPES = [
  { id: '10067', name: 'Task', description: 'Task', subtask: false },
  { id: '10068', name: 'Bug', description: 'Bug', subtask: false },
  { id: '10069', name: 'Story', description: 'Story', subtask: false },
  { id: '10070', name: 'Epic', description: 'Epic', subtask: false },
  { id: '10071', name: 'Subtask', description: 'Subtask', subtask: true },
];

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      if (!raw) return resolve(undefined);
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve(raw);
      }
    });
  });
}

function send(res, status, data) {
  if (data === undefined) {
    res.writeHead(status);
    res.end();
    return;
  }
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

export async function startFakeJira({ email = 'test@example.com', token = 'test-token' } = {}) {
  const expectedAuth = 'Basic ' + Buffer.from(email + ':' + token).toString('base64');
  const state = {
    requests: [],
    issues: new Map(),
    nextKey: 500,
    forceLegacySearch: false,
    created: [],
  };

  function now() {
    return new Date().toISOString();
  }

  function getTypeByName(name) {
    return ISSUE_TYPES.find((t) => t.name.toLowerCase() === String(name).toLowerCase());
  }

  function parentKeyOf(fields) {
    return fields?.parent?.key ?? null;
  }

  function serialize(issue) {
    return { id: issue.id, key: issue.key, self: issue.self, fields: issue.fields };
  }

  function matchesJql(issue, jql) {
    const parentMatch = /parent\s*=\s*([A-Z][A-Z0-9_]*-\d+)/i.exec(jql);
    if (parentMatch) {
      return parentKeyOf(issue.fields) === parentMatch[1].toUpperCase();
    }
    const projectMatch = /project\s*=\s*([A-Z][A-Z0-9_]*)/i.exec(jql);
    if (projectMatch && issue.fields.project.key !== projectMatch[1].toUpperCase()) return false;
    const typeMatch = /issuetype\s*=\s*"?([A-Za-z][A-Za-z ]*?)(?="|\s+AND\b|\s+OR\b|\s+ORDER\b|$)/i.exec(jql);
    if (typeMatch && issue.fields.issuetype.name.toLowerCase() !== typeMatch[1].trim().toLowerCase()) return false;
    const statusMatch = /status\s*=\s*"([^"]+)"/i.exec(jql);
    if (statusMatch && issue.fields.status.name !== statusMatch[1]) return false;
    return true;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const method = req.method;
    const pathName = url.pathname;
    const body = await readBody(req);
    state.requests.push({ method, path: pathName + url.search, body });

    if (req.headers.authorization !== expectedAuth) {
      return send(res, 401, { errorMessages: ['Unauthorized'] });
    }

    if (method === 'GET' && pathName === '/rest/api/3/project') {
      return send(res, 200, [{ id: '10033', key: 'AA', name: 'Demo Project' }]);
    }

    if (method === 'GET' && pathName === '/rest/api/3/project/AA') {
      return send(res, 200, {
        id: '10033',
        key: 'AA',
        name: 'Demo Project',
        projectTypeKey: 'software',
        style: 'next-gen',
        issueTypes: ISSUE_TYPES,
      });
    }

    if (method === 'POST' && pathName === '/rest/api/3/issue') {
      const fields = body?.fields ?? {};
      const type = getTypeByName(fields.issuetype?.name);
      if (!type) return send(res, 400, { errorMessages: ['Issue type is required and must exist.'] });
      if (!fields.summary) return send(res, 400, { errorMessages: ['Summary is required.'] });
      let parentIssue = null;
      if (fields.parent?.key) {
        parentIssue = state.issues.get(fields.parent.key);
        if (!parentIssue) return send(res, 400, { errors: { parent: 'Parent issue does not exist.' } });
        if (parentIssue.fields.issuetype.subtask) {
          return send(res, 400, { errorMessages: ['A subtask cannot be the parent of another issue.'] });
        }
      } else if (type.subtask) {
        return send(res, 400, { errorMessages: ['A subtask requires a parent.'] });
      }
      if (type.subtask && parentIssue && parentIssue.fields.issuetype.name === 'Epic') {
        return send(res, 400, { errorMessages: ['Subtask cannot be created under an Epic.'] });
      }
      const key = 'AA-' + state.nextKey++;
      const id = String(100000 + (state.nextKey - 500));
      const storedFields = {
        summary: fields.summary,
        description: fields.description,
        project: { id: '10033', key: 'AA', name: 'Demo Project' },
        issuetype: { id: type.id, name: type.name, subtask: type.subtask },
        status: { name: 'To Do' },
        labels: fields.labels ?? [],
        priority: fields.priority ?? null,
        assignee: fields.assignee ?? null,
        reporter: { accountId: 'reporter-1', displayName: 'Test Reporter' },
        parent: parentIssue ? { key: parentIssue.key } : null,
        duedate: fields.duedate ?? null,
        created: now(),
        updated: now(),
        ...Object.fromEntries(Object.entries(fields).filter(([k]) => k.startsWith('customfield_'))),
      };
      const issue = { id, key, self: 'http://127.0.0.1/rest/api/3/issue/' + id, fields: storedFields };
      state.issues.set(key, issue);
      state.created.push({ key, type: type.name, parent: parentIssue ? parentIssue.key : null });
      return send(res, 201, { id, key, self: issue.self });
    }

    const issueMatch = /^\/rest\/api\/3\/issue\/([A-Z][A-Z0-9_]*-\d+)(\/transitions|\/comment)?$/.exec(pathName);
    if (issueMatch) {
      const key = issueMatch[1];
      const suffix = issueMatch[2] || '';
      const issue = state.issues.get(key);
      if (!issue) return send(res, 404, { errorMessages: ['Issue does not exist: ' + key] });

      if (method === 'GET' && suffix === '') {
        const selected = url.searchParams.get('fields');
        if (!selected) return send(res, 200, serialize(issue));
        const fields = {};
        for (const name of selected.split(',')) {
          fields[name] = issue.fields[name] ?? null;
        }
        return send(res, 200, { id: issue.id, key: issue.key, self: issue.self, fields });
      }

      if (method === 'PUT' && suffix === '') {
        const fields = body?.fields ?? {};
        if (fields.parent?.key) {
          const newParent = state.issues.get(fields.parent.key);
          if (!newParent) return send(res, 400, { errors: { parent: 'Parent issue does not exist.' } });
          issue.fields.parent = { key: newParent.key };
        }
        for (const [name, value] of Object.entries(fields)) {
          if (name === 'parent') continue;
          issue.fields[name] = value;
        }
        issue.fields.updated = now();
        return send(res, 204);
      }

      if (method === 'GET' && suffix === '/transitions') {
        return send(res, 200, {
          transitions: [
            { id: '11', name: 'In Progress', to: { name: 'In Progress' } },
            { id: '31', name: 'Done', to: { name: 'Done' } },
          ],
        });
      }

      if (method === 'POST' && suffix === '/transitions') {
        const id = String(body?.transition?.id);
        if (id === '11') issue.fields.status = { name: 'In Progress' };
        else if (id === '31') issue.fields.status = { name: 'Done' };
        else return send(res, 400, { errorMessages: ['Unknown transition'] });
        return send(res, 204);
      }

      if (method === 'POST' && suffix === '/comment') {
        return send(res, 201, { id: 'comment-1', body: body?.body });
      }
    }

    if (method === 'POST' && pathName === '/rest/api/3/search/jql') {
      if (state.forceLegacySearch || String(body?.jql || '').includes('FALLBACK')) {
        return send(res, 410, { errorMessages: ['The requested API has been removed.'] });
      }
      const jql = String(body?.jql || '');
      const matched = [...state.issues.values()]
        .filter((issue) => matchesJql(issue, jql))
        .sort((a, b) => Number(a.key.split('-')[1]) - Number(b.key.split('-')[1]));
      return send(res, 200, { issues: matched.slice(0, body?.maxResults ?? 50).map(serialize), isLast: true });
    }

    if (method === 'POST' && pathName === '/rest/api/3/search') {
      const jql = String(body?.jql || '');
      const matched = [...state.issues.values()].filter((issue) => matchesJql(issue, jql));
      return send(res, 200, { issues: matched.map(serialize), total: matched.length, maxResults: body?.maxResults ?? 50, startAt: 0 });
    }

    if (method === 'GET' && pathName === '/rest/agile/1.0/board/67/sprint') {
      return send(res, 200, { values: [{ id: 7, name: 'Sprint 7', state: 'future' }] });
    }

    if (method === 'POST' && pathName === '/rest/agile/1.0/sprint') {
      return send(res, 201, { id: 8, name: body?.name, originBoardId: body?.originBoardId });
    }

    if (method === 'POST' && /^\/rest\/agile\/1\.0\/sprint\/\d+\/issue$/.test(pathName)) {
      return send(res, 204);
    }

    if (method === 'POST' && pathName === '/rest/agile/1.0/backlog/issue') {
      return send(res, 204);
    }

    return send(res, 404, { errorMessages: ['No fake route for ' + method + ' ' + pathName] });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = 'http://127.0.0.1:' + port;

  return {
    server,
    baseUrl,
    state,
    env: {
      JIRA_SITE_URL: baseUrl,
      JIRA_EMAIL: email,
      JIRA_API_TOKEN: token,
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
