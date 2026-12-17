import { z } from 'zod';
import {
  callJira,
  withQuery,
  getConfig,
  getProjectMetadata,
  JiraApiError,
  assertProjectKey,
  assertIssueKey,
} from './jira.js';
import { toAdf, adfToText } from './adf.js';

const issueFields = ['summary', 'description', 'status', 'issuetype', 'priority', 'labels', 'project', 'assignee', 'reporter', 'created', 'updated', 'parent'];
const toFieldList = (fields) => (fields && fields.length ? fields : issueFields);
const issueKeySchema = z.string().regex(/^[A-Z][A-Z0-9_]*-\d+$/i, 'Expected an issue key like PROJ-123');
const projectKeySchema = z.string().regex(/^[A-Z][A-Z0-9_]*$/i, 'Expected a project key like PROJ');
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected a date in YYYY-MM-DD format');
const RESERVED_FIELDS = new Set(['project', 'summary', 'issuetype', 'parent', 'description', 'issuetype', 'labels', 'priority', 'assignee', 'duedate']);

const customFieldsSchema = z
  .record(z.string(), z.any())
  .optional()
  .describe('Extra Jira fields by field ID, e.g. { "customfield_10016": 5 }');

const issueLeafSchema = z.object({
  summary: z.string().min(1).describe('Issue summary/title'),
  issueType: z.string().optional().describe('Issue type name (Story, Task, Bug, Subtask...). If omitted it is inferred from the parent.'),
  description: z.string().optional().describe('Markdown description (converted to ADF)'),
  labels: z.array(z.string()).optional(),
  priority: z.string().optional().describe('Priority name, e.g. Medium'),
  assigneeId: z.string().optional().describe('Assignee account ID'),
  dueDate: dateSchema.optional(),
  customFields: customFieldsSchema,
});

const issueBranchSchema = issueLeafSchema.extend({
  children: z.array(issueLeafSchema).optional().describe('Child issues created after this one using parent'),
});

function publicIssueUrl(key) {
  try {
    return getConfig().siteUrl + '/browse/' + key;
  } catch {
    return undefined;
  }
}

function escapeJql(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function validateCustomFields(customFields) {
  if (!customFields) return {};
  for (const key of Object.keys(customFields)) {
    if (RESERVED_FIELDS.has(key)) {
      throw new Error('customFields cannot override reserved field "' + key + '"; use the dedicated tool parameter instead.');
    }
    if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key)) {
      throw new Error('Invalid Jira field ID "' + key + '".');
    }
  }
  return customFields;
}

function buildIssueFields({ projectKey, typeName, parentKey, summary, description, labels, priority, assigneeId, dueDate, customFields }) {
  const extra = validateCustomFields(customFields);
  return {
    ...extra,
    project: { key: projectKey },
    summary,
    issuetype: { name: typeName },
    ...(parentKey ? { parent: { key: parentKey } } : {}),
    ...(description ? { description: toAdf(description) } : {}),
    ...(labels !== undefined ? { labels } : {}),
    ...(priority ? { priority: { name: priority } } : {}),
    ...(assigneeId ? { assignee: { id: assigneeId } } : {}),
    ...(dueDate ? { duedate: dueDate } : {}),
  };
}

function findIssueType(metadata, name) {
  return metadata.issueTypes.find((t) => t.name.toLowerCase() === String(name).toLowerCase());
}

function availableTypes(metadata) {
  return metadata.issueTypes.map((t) => t.name + (t.subtask ? ' (subtask)' : '')).join(', ');
}

function chooseIssueType(metadata, requested, parentType, defaultIssueType) {
  if (requested) {
    const type = findIssueType(metadata, requested);
    if (!type) {
      throw new Error('Issue type "' + requested + '" not found in project ' + metadata.key + '. Available: ' + availableTypes(metadata) + '.');
    }
    return type;
  }
  if (parentType) {
    if (parentType.subtask) {
      throw new Error('Cannot create children under a subtask in Jira.');
    }
    const parentName = parentType.name.toLowerCase();
    if (parentName === 'epic') {
      const preferred =
        metadata.issueTypes.find((t) => !t.subtask && t.name.toLowerCase() === 'story') ||
        metadata.issueTypes.find((t) => !t.subtask && t.name.toLowerCase() === 'task');
      if (!preferred) throw new Error('Project ' + metadata.key + ' has no Story or Task issue type; specify issueType explicitly.');
      return preferred;
    }
    const sub = metadata.issueTypes.find((t) => t.subtask);
    if (!sub) throw new Error('Project ' + metadata.key + ' has no subtask issue type; specify issueType explicitly.');
    return sub;
  }
  const wanted = defaultIssueType || 'Task';
  const type = findIssueType(metadata, wanted) || (!defaultIssueType ? findIssueType(metadata, 'Story') : undefined);
  if (!type) {
    throw new Error('Default issue type "' + wanted + '" not found in project ' + metadata.key + '. Available: ' + availableTypes(metadata) + '.');
  }
  return type;
}

function countTree(items) {
  let total = 0;
  for (const item of items ?? []) {
    total += 1 + countTree(item.children ?? []);
  }
  return total;
}

function validateTreeLimits(items) {
  const total = countTree(items);
  if (total > 150) throw new Error('Tree too large (' + total + ' issues). Maximum is 150 nodes per call.');
}

async function getParentContext(parentKeyInput, projectKeyInput) {
  const parentKey = assertIssueKey(parentKeyInput);
  const parent = await callJira('GET', withQuery('/rest/api/3/issue/' + encodeURIComponent(parentKey), { fields: 'project,issuetype' }));
  const parentProjectKey = parent?.fields?.project?.key;
  if (!parentProjectKey) throw new Error('Could not resolve project for parent ' + parentKey + '.');
  if (projectKeyInput && assertProjectKey(projectKeyInput) !== parentProjectKey.toUpperCase()) {
    throw new Error('Project ' + projectKeyInput + ' does not match parent ' + parentKey + ' project ' + parentProjectKey + '.');
  }
  return {
    key: parentKey,
    projectKey: parentProjectKey,
    rawType: parent?.fields?.issuetype ?? {},
  };
}

function resolveParentType(metadata, rawType) {
  return (
    metadata.issueTypes.find((t) => String(t.id) === String(rawType.id)) ||
    metadata.issueTypes.find((t) => t.name.toLowerCase() === String(rawType.name || '').toLowerCase()) || {
      id: rawType.id !== undefined ? String(rawType.id) : undefined,
      name: rawType.name || 'Unknown',
      subtask: Boolean(rawType.subtask),
    }
  );
}

async function createNode(item, parentCtx, metadata, options) {
  if (parentCtx && parentCtx.type && parentCtx.type.subtask) {
    throw new Error('Cannot create children under subtask ' + (parentCtx.key || parentCtx.type.name) + '.');
  }
  const type = chooseIssueType(metadata, item.issueType, parentCtx ? parentCtx.type : null, options.defaultIssueType);
  if (type.subtask && !parentCtx) {
    throw new Error('Issue type "' + type.name + '" is a subtask and requires a parentKey.');
  }
  if (type.subtask && item.children && item.children.length) {
    throw new Error('Subtask "' + item.summary + '" cannot have children.');
  }

  const parentKey = parentCtx ? parentCtx.key : undefined;
  const fields = buildIssueFields({
    projectKey: metadata.key,
    typeName: type.name,
    parentKey,
    summary: item.summary,
    description: item.description,
    labels: item.labels,
    priority: item.priority,
    assigneeId: item.assigneeId,
    dueDate: item.dueDate,
    customFields: item.customFields,
  });

  if (options.dryRun) {
    const childParent = { key: parentKey, type };
    const children = await createForest(item.children ?? [], childParent, metadata, options);
    return {
      plan: {
        summary: item.summary,
        issueType: type.name,
        parent: parentKey ?? null,
        labels: item.labels ?? [],
        priority: item.priority ?? null,
        hasDescription: Boolean(item.description),
        children: children.map((child) => child.plan),
      },
    };
  }

  const res = await callJira('POST', '/rest/api/3/issue', { fields });
  const key = res.key;
  const created = {
    key,
    id: res.id,
    summary: item.summary,
    issueType: type.name,
    parent: parentKey ?? null,
    url: publicIssueUrl(key),
  };
  options.created.push(created);

  const ctx = { key, type };
  const children = await createForest(item.children ?? [], ctx, metadata, options);
  return {
    created: {
      ...created,
      ...(children.length ? { children: children.map((child) => child.created) } : {}),
    },
  };
}

async function createForest(items, parentCtx, metadata, options) {
  const results = [];
  for (const item of items ?? []) {
    results.push(await createNode(item, parentCtx, metadata, options));
  }
  return results;
}

function attachCreatedContext(err, created) {
  if (created.length) {
    err.message = err.message + ' (created before failure: ' + created.map((c) => c.key).join(', ') + ')';
  }
  return err;
}

function normalizeSearch(data) {
  const issues = Array.isArray(data?.issues) ? data.issues : (data?.issues?.nodes ?? []);
  const total = data?.total ?? data?.issues?.total ?? issues.length;
  const result = {
    total,
    count: issues.length,
    isLast: data?.isLast ?? !data?.nextPageToken,
    issues: { nodes: issues, total },
  };
  if (data?.nextPageToken) result.nextPageToken = data.nextPageToken;
  return result;
}

async function jiraSearch({ jql, maxResults, fields, nextPageToken }) {
  const body = {
    jql,
    maxResults,
    fields: toFieldList(fields),
    ...(nextPageToken ? { nextPageToken } : {}),
  };
  try {
    return normalizeSearch(await callJira('POST', '/rest/api/3/search/jql', body));
  } catch (err) {
    if (err instanceof JiraApiError && [404, 405, 410].includes(err.status)) {
      return normalizeSearch(await callJira('POST', '/rest/api/3/search', body));
    }
    throw err;
  }
}

function formatHierarchyNode(issue, depth, includeDescription) {
  const f = issue.fields ?? {};
  const node = {
    key: issue.key,
    summary: f.summary,
    issueType: f.issuetype?.name,
    status: f.status?.name,
    parent: f.parent?.key ?? null,
    labels: f.labels ?? [],
    priority: f.priority?.name ?? null,
    assignee: f.assignee?.displayName ?? f.assignee?.accountId ?? null,
    url: publicIssueUrl(issue.key),
  };
  if (includeDescription && f.description) node.description = adfToText(f.description);
  if (depth < 0) return node;
  return node;
}

async function fetchChildren(key, maxChildren) {
  const result = await jiraSearch({
    jql: 'parent = ' + key + ' ORDER BY key ASC',
    maxResults: maxChildren,
    fields: ['summary', 'issuetype', 'status', 'priority', 'labels', 'assignee', 'parent', 'description'],
  });
  return result.issues.nodes;
}

async function buildHierarchy(issueKey, depth, includeDescription, maxChildren) {
  const root = await callJira(
    'GET',
    withQuery('/rest/api/3/issue/' + encodeURIComponent(issueKey), {
      fields: 'summary,issuetype,status,priority,labels,assignee,parent,project,description',
    }),
  );
  let nodeCount = 1;

  async function build(issue, remainingDepth) {
    const node = formatHierarchyNode(issue, remainingDepth, includeDescription);
    if (remainingDepth <= 0) return node;
    if (String(issue.fields?.issuetype?.subtask || '').toLowerCase() === 'true') return node;
    const children = await fetchChildren(issue.key, maxChildren);
    if (!children.length) return node;
    const childNodes = [];
    for (const child of children) {
      if (nodeCount >= 300) {
        node.truncated = true;
        break;
      }
      nodeCount += 1;
      childNodes.push(await build(child, remainingDepth - 1));
    }
    node.children = childNodes;
    return node;
  }

  return build(root, depth);
}

async function createSingleIssue({ projectKey, parentKey, defaultIssueType, item, dryRun }) {
  let parentCtx = null;
  let resolvedProjectKey;
  if (parentKey) {
    const parent = await getParentContext(parentKey, projectKey);
    resolvedProjectKey = parent.projectKey;
    parentCtx = { key: parent.key, rawType: parent.rawType };
  } else {
    resolvedProjectKey = assertProjectKey(projectKey);
  }
  const metadata = await getProjectMetadata(resolvedProjectKey);
  if (parentCtx) parentCtx.type = resolveParentType(metadata, parentCtx.rawType);

  const type = chooseIssueType(metadata, item.issueType, parentCtx ? parentCtx.type : null, defaultIssueType);
  if (type.subtask && !parentCtx) {
    throw new Error('Issue type "' + type.name + '" is a subtask and requires a parentKey.');
  }
  if (parentCtx && parentCtx.type && parentCtx.type.subtask) {
    throw new Error('Cannot create children under subtask ' + parentCtx.key + '.');
  }

  const fields = buildIssueFields({
    projectKey: metadata.key,
    typeName: type.name,
    parentKey: parentCtx ? parentCtx.key : undefined,
    summary: item.summary,
    description: item.description,
    labels: item.labels,
    priority: item.priority,
    assigneeId: item.assigneeId,
    dueDate: item.dueDate,
    customFields: item.customFields,
  });

  if (dryRun) {
    return {
      dryRun: true,
      planned: {
        projectKey: metadata.key,
        issueType: type.name,
        summary: item.summary,
        parent: parentCtx ? parentCtx.key : null,
        labels: item.labels ?? [],
        priority: item.priority ?? null,
        hasDescription: Boolean(item.description),
      },
    };
  }

  const res = await callJira('POST', '/rest/api/3/issue', { fields });
  return {
    key: res.key,
    id: res.id,
    self: res.self,
    url: publicIssueUrl(res.key),
    projectKey: metadata.key,
    issueType: type.name,
    summary: item.summary,
    parent: parentCtx ? parentCtx.key : null,
  };
}

const tools = [
  {
    name: 'list_boards',
    description: 'List all Jira Scrum/Kanban boards visible to the user.',
    inputSchema: z.object({
      type: z.enum(['scrum', 'kanban', 'simple']).optional().describe('Filter by board type'),
      name: z.string().optional().describe('Filter by board name'),
    }),
    handler: async ({ type, name }) => {
      return callJira('GET', withQuery('/rest/agile/1.0/board', { type, name, maxResults: 100 }));
    },
  },
  {
    name: 'list_projects',
    description: 'List Jira projects. Use the project key to create issues.',
    inputSchema: z.object({}),
    handler: async () => {
      return callJira('GET', '/rest/api/3/project');
    },
  },
  {
    name: 'get_project_metadata',
    description: 'Get a project with its issue types (Epic, Story, Task, Bug, subtask) and style. Cached per process.',
    inputSchema: z.object({
      projectKey: projectKeySchema.describe('Project key, e.g. PROJ'),
    }),
    handler: async ({ projectKey }) => getProjectMetadata(projectKey),
  },
  {
    name: 'get_sprints',
    description: 'List sprints for a board. Filter by state: future, active, or closed.',
    inputSchema: z.object({
      boardId: z.number().int().describe('Board (rapid view) ID'),
      state: z.enum(['active', 'future', 'closed']).optional().describe('Sprint state filter'),
    }),
    handler: async ({ boardId, state }) => {
      return callJira('GET', withQuery('/rest/agile/1.0/board/' + boardId + '/sprint', { state, maxResults: 100 }));
    },
  },
  {
    name: 'create_sprint',
    description: 'Create a future sprint on a board. endDate is required to later start it.',
    inputSchema: z.object({
      name: z.string().min(1).describe('Sprint name'),
      boardId: z.number().int().describe('Board (origin board) ID'),
      goal: z.string().optional().describe('Sprint goal'),
      startDate: z.string().optional().describe('ISO 8601 start date, e.g. 2026-08-10T09:00:00.000Z'),
      endDate: z.string().optional().describe('ISO 8601 end date, e.g. 2026-08-24T17:00:00.000Z'),
    }),
    handler: async ({ name, boardId, goal, startDate, endDate }) => {
      return callJira('POST', '/rest/agile/1.0/sprint', {
        name,
        originBoardId: boardId,
        ...(goal !== undefined ? { goal } : {}),
        ...(startDate !== undefined ? { startDate } : {}),
        ...(endDate !== undefined ? { endDate } : {}),
      });
    },
  },
  {
    name: 'start_sprint',
    description: 'Start a future sprint. If it lacks dates, provide startDate/endDate.',
    inputSchema: z.object({
      sprintId: z.number().int().describe('Sprint ID'),
      startDate: z.string().optional().describe('ISO 8601 start date'),
      endDate: z.string().optional().describe('ISO 8601 end date'),
    }),
    handler: async ({ sprintId, startDate, endDate }) => {
      let body = { state: 'active' };
      if (startDate !== undefined || endDate !== undefined) {
        body = { ...body, ...(startDate !== undefined ? { startDate } : {}), ...(endDate !== undefined ? { endDate } : {}) };
      } else {
        const sprint = await callJira('GET', '/rest/agile/1.0/sprint/' + sprintId);
        body = { ...body, ...(sprint.startDate ? { startDate: sprint.startDate } : {}), ...(sprint.endDate ? { endDate: sprint.endDate } : {}) };
      }
      return callJira('POST', '/rest/agile/1.0/sprint/' + sprintId, body);
    },
  },
  {
    name: 'close_sprint',
    description: 'Close (stop) an active sprint.',
    inputSchema: z.object({
      sprintId: z.number().int().describe('Sprint ID'),
    }),
    handler: async ({ sprintId }) => {
      return callJira('POST', '/rest/agile/1.0/sprint/' + sprintId, { state: 'closed' });
    },
  },
  {
    name: 'get_sprint_issues',
    description: 'List issues in a sprint.',
    inputSchema: z.object({
      boardId: z.number().int().describe('Board (rapid view) ID'),
      sprintId: z.number().int().describe('Sprint ID'),
    }),
    handler: async ({ boardId, sprintId }) => {
      return callJira('GET', '/rest/agile/1.0/board/' + boardId + '/sprint/' + sprintId + '/issue?maxResults=100');
    },
  },
  {
    name: 'move_issues_to_sprint',
    description: 'Move one or more issues into a sprint.',
    inputSchema: z.object({
      sprintId: z.number().int().describe('Sprint ID'),
      issues: z.array(issueKeySchema).min(1),
    }),
    handler: async ({ sprintId, issues }) => {
      await callJira('POST', '/rest/agile/1.0/sprint/' + sprintId + '/issue', { issues });
      return { moved: issues.length, issues };
    },
  },
  {
    name: 'move_issues_to_backlog',
    description: 'Move one or more issues back to the backlog.',
    inputSchema: z.object({
      issues: z.array(issueKeySchema).min(1),
    }),
    handler: async ({ issues }) => {
      await callJira('POST', '/rest/agile/1.0/backlog/issue', { issues });
      return { moved: issues.length, issues };
    },
  },
  {
    name: 'get_sprint_report',
    description: 'Get the sprint health report (completed vs remaining) for a sprint.',
    inputSchema: z.object({
      boardId: z.number().int().describe('Board (rapid view) ID'),
      sprintId: z.number().int().describe('Sprint ID'),
    }),
    handler: async ({ boardId, sprintId }) => {
      return callJira('GET', '/rest/greenhopper/1.0/rapid/charts/sprintreport?rapidViewId=' + boardId + '&sprintId=' + sprintId);
    },
  },
  {
    name: 'get_velocity_report',
    description: 'Get the velocity chart report for a board.',
    inputSchema: z.object({
      boardId: z.number().int().describe('Board (rapid view) ID'),
    }),
    handler: async ({ boardId }) => {
      return callJira('GET', '/rest/greenhopper/1.0/rapid/charts/velocity?rapidViewId=' + boardId);
    },
  },
  {
    name: 'create_epic',
    description:
      'Create a Jira Epic in a project, optionally with a children tree (stories/tasks and their subtasks). ' +
      'Descriptions are Markdown. Children are created after the Epic using parent. Use dryRun:true to preview without writing.',
    inputSchema: z.object({
      projectKey: projectKeySchema.describe('Project key, e.g. PROJ'),
      summary: z.string().min(1).describe('Epic summary/title'),
      description: z.string().optional().describe('Markdown description (converted to ADF)'),
      labels: z.array(z.string()).optional(),
      priority: z.string().optional().describe('Priority name, e.g. Medium'),
      assigneeId: z.string().optional().describe('Assignee account ID'),
      dueDate: dateSchema.optional(),
      customFields: customFieldsSchema,
      children: z.array(issueBranchSchema).optional().describe('Stories/tasks to create under the Epic, each with optional subtasks'),
      dryRun: z.boolean().optional().default(false).describe('Validate and return the plan without writing to Jira'),
    }),
    handler: async (args) => {
      const projectKey = assertProjectKey(args.projectKey);
      const metadata = await getProjectMetadata(projectKey);
      const epicType = findIssueType(metadata, 'Epic');
      if (!epicType || epicType.subtask) {
        throw new Error('Project ' + projectKey + ' has no Epic issue type. Available: ' + availableTypes(metadata) + '.');
      }
      const children = args.children ?? [];
      validateTreeLimits(children);

      const epicItem = {
        type: epicType,
        summary: args.summary,
        description: args.description,
        labels: args.labels,
        priority: args.priority,
        assigneeId: args.assigneeId,
        dueDate: args.dueDate,
        customFields: args.customFields,
      };

      if (args.dryRun) {
        const options = { dryRun: true, defaultIssueType: null, created: [] };
        const childPlans = await createForest(children, { key: null, type: epicType }, metadata, options);
        return {
          dryRun: true,
          projectKey,
          planned: [
            {
              summary: args.summary,
              issueType: epicType.name,
              parent: null,
              labels: args.labels ?? [],
              priority: args.priority ?? null,
              hasDescription: Boolean(args.description),
              children: childPlans.map((c) => c.plan),
            },
          ],
        };
      }

      const fields = buildIssueFields({
        projectKey,
        typeName: epicType.name,
        summary: epicItem.summary,
        description: epicItem.description,
        labels: epicItem.labels,
        priority: epicItem.priority,
        assigneeId: epicItem.assigneeId,
        dueDate: epicItem.dueDate,
        customFields: epicItem.customFields,
      });
      const res = await callJira('POST', '/rest/api/3/issue', { fields });
      const epicKey = res.key;
      const created = [
        {
          key: epicKey,
          id: res.id,
          summary: args.summary,
          issueType: epicType.name,
          parent: null,
          url: publicIssueUrl(epicKey),
        },
      ];
      const options = { dryRun: false, defaultIssueType: null, created };
      let childResults = [];
      try {
        childResults = await createForest(children, { key: epicKey, type: epicType }, metadata, options);
      } catch (err) {
        throw attachCreatedContext(err, created);
      }
      return {
        key: epicKey,
        epicKey,
        id: res.id,
        url: publicIssueUrl(epicKey),
        projectKey,
        issueType: epicType.name,
        summary: args.summary,
        parent: null,
        createdCount: created.length,
        created,
        ...(childResults.length ? { tree: [{ ...created[0], children: childResults.map((c) => c.created) }] } : {}),
      };
    },
  },
  {
    name: 'create_issue_tree',
    description:
      'Create a tree of issues under an existing parent (e.g. an Epic or Story) or at project root. ' +
      'Items have optional children; parents are always created before children. Use dryRun:true to preview.',
    inputSchema: z.object({
      projectKey: projectKeySchema.optional().describe('Project key; inferred from parentKey when omitted'),
      parentKey: issueKeySchema.optional().describe('Existing parent issue key (Epic, Story, Task...). May be omitted to create top-level issues.'),
      defaultIssueType: z.string().optional().describe('Issue type used for top-level items without issueType, e.g. Story or Task'),
      items: z.array(issueBranchSchema).min(1).max(25).describe('Issues to create; children go one level deeper'),
      dryRun: z.boolean().optional().default(false),
    }),
    handler: async (args) => {
      validateTreeLimits(args.items);
      if (!args.projectKey && !args.parentKey) {
        throw new Error('Provide projectKey or parentKey.');
      }
      let metadata;
      let parentCtx = null;
      if (args.parentKey) {
        const parent = await getParentContext(args.parentKey, args.projectKey);
        metadata = await getProjectMetadata(parent.projectKey);
        parentCtx = { key: parent.key, type: resolveParentType(metadata, parent.rawType) };
        if (parentCtx.type.subtask) {
          throw new Error('Cannot create children under subtask ' + parentCtx.key + '.');
        }
      } else {
        metadata = await getProjectMetadata(args.projectKey);
        if (args.defaultIssueType) {
          // Validate early.
          chooseIssueType(metadata, args.defaultIssueType, null, args.defaultIssueType);
        }
      }
      const options = { dryRun: Boolean(args.dryRun), defaultIssueType: args.defaultIssueType ?? null, created: [] };
      try {
        const results = await createForest(args.items, parentCtx, metadata, options);
        if (args.dryRun) {
          return {
            dryRun: true,
            projectKey: metadata.key,
            parent: parentCtx ? parentCtx.key : null,
            planned: results.map((r) => r.plan),
          };
        }
        return {
          projectKey: metadata.key,
          parent: parentCtx ? parentCtx.key : null,
          createdCount: options.created.length,
          created: options.created,
          tree: results.map((r) => r.created),
        };
      } catch (err) {
        throw attachCreatedContext(err, options.created);
      }
    },
  },
  {
    name: 'create_issue',
    description:
      'Create a Jira issue (Epic, Story, Task, Bug, Subtask...). Issue type is inferred from the parent when omitted ' +
      '(Story/Task under Epic, subtask under Story/Task). Descriptions are Markdown. Use dryRun:true to preview.',
    inputSchema: z.object({
      projectKey: projectKeySchema.describe('Project key, e.g. PROJ'),
      summary: z.string().min(1).describe('Issue summary/title'),
      issueType: z.string().optional().describe('Issue type name. Defaults to Subtask/Story/Task based on parentKey.'),
      parentKey: issueKeySchema.optional().describe('Parent issue key (Epic, Story, Task...)'),
      description: z.string().optional().describe('Markdown description (converted to ADF)'),
      labels: z.array(z.string()).optional(),
      priority: z.string().optional().describe('Priority name, e.g. High'),
      assigneeId: z.string().optional().describe('Assignee account ID'),
      dueDate: dateSchema.optional(),
      customFields: customFieldsSchema,
      dryRun: z.boolean().optional().default(false),
    }),
    handler: async (args) => {
      return createSingleIssue({
        projectKey: args.projectKey,
        parentKey: args.parentKey,
        defaultIssueType: null,
        item: args,
        dryRun: Boolean(args.dryRun),
      });
    },
  },
  {
    name: 'create_subtask',
    description: 'Create a subtask under a parent issue. Project and subtask type are inferred from the parent/project metadata.',
    inputSchema: z.object({
      parentKey: issueKeySchema.describe('Parent issue key, e.g. PROJ-123'),
      summary: z.string().min(1).describe('Subtask summary/title'),
      issueType: z.string().optional().describe('Override subtask type name; defaults to the project subtask type'),
      projectKey: projectKeySchema.optional().describe('Optional; must match the parent project'),
      description: z.string().optional().describe('Markdown description'),
      labels: z.array(z.string()).optional(),
      priority: z.string().optional(),
      assigneeId: z.string().optional(),
      dueDate: dateSchema.optional(),
      customFields: customFieldsSchema,
      dryRun: z.boolean().optional().default(false),
    }),
    handler: async (args) => {
      const parent = await getParentContext(args.parentKey, args.projectKey);
      const metadata = await getProjectMetadata(parent.projectKey);
      const parentType = resolveParentType(metadata, parent.rawType);
      if (parentType.subtask) throw new Error('Cannot create a subtask under another subtask.');
      if (args.issueType) {
        const requested = findIssueType(metadata, args.issueType);
        if (!requested) throw new Error('Issue type "' + args.issueType + '" not found. Available: ' + availableTypes(metadata) + '.');
        if (!requested.subtask) {
          return createSingleIssue({ projectKey: parent.projectKey, parentKey: parent.key, defaultIssueType: null, item: args, dryRun: Boolean(args.dryRun) });
        }
      }
      const subType = args.issueType ? findIssueType(metadata, args.issueType) : metadata.issueTypes.find((t) => t.subtask);
      if (!subType) throw new Error('Project ' + metadata.key + ' has no subtask issue type.');
      const fields = buildIssueFields({
        projectKey: metadata.key,
        typeName: subType.name,
        parentKey: parent.key,
        summary: args.summary,
        description: args.description,
        labels: args.labels,
        priority: args.priority,
        assigneeId: args.assigneeId,
        dueDate: args.dueDate,
        customFields: args.customFields,
      });
      if (args.dryRun) {
        return {
          dryRun: true,
          planned: { projectKey: metadata.key, issueType: subType.name, summary: args.summary, parent: parent.key, hasDescription: Boolean(args.description) },
        };
      }
      const res = await callJira('POST', '/rest/api/3/issue', { fields });
      return {
        key: res.key,
        id: res.id,
        self: res.self,
        url: publicIssueUrl(res.key),
        projectKey: metadata.key,
        issueType: subType.name,
        summary: args.summary,
        parent: parent.key,
      };
    },
  },
  {
    name: 'get_issue',
    description: 'Get a single issue by key. Set plainDescription:true to include a readable Markdown-ish description instead of raw ADF.',
    inputSchema: z.object({
      issueKey: issueKeySchema.describe('Issue key, e.g. PROJ-123'),
      fields: z.array(z.string()).optional().describe('Fields to return'),
      plainDescription: z.boolean().optional().default(false),
    }),
    handler: async ({ issueKey, fields, plainDescription }) => {
      const select = toFieldList(fields);
      const issue = await callJira('GET', withQuery('/rest/api/3/issue/' + encodeURIComponent(issueKey), { fields: select.join(',') }));
      if (plainDescription && issue?.fields && issue.fields.description) {
        const text = adfToText(issue.fields.description);
        issue.fields.descriptionText = text;
        if (select.includes('description')) delete issue.fields.description;
      }
      return issue;
    },
  },
  {
    name: 'get_issue_hierarchy',
    description: 'Get an issue with its descendants (Epic -> children -> subtasks, Story -> subtasks). Bounded depth to keep output small.',
    inputSchema: z.object({
      issueKey: issueKeySchema.describe('Root issue key'),
      depth: z.number().int().min(0).max(2).optional().default(2).describe('Levels of descendants to fetch (0 = root only)'),
      includeDescription: z.boolean().optional().default(false),
      maxChildren: z.number().int().min(1).max(100).optional().default(100),
    }),
    handler: async ({ issueKey, depth, includeDescription, maxChildren }) => {
      const key = assertIssueKey(issueKey);
      return buildHierarchy(key, depth ?? 2, Boolean(includeDescription), maxChildren ?? 100);
    },
  },
  {
    name: 'search_issues',
    description: 'Search issues with JQL. Uses Jira Cloud /search/jql with fallback to legacy /search.',
    inputSchema: z.object({
      jql: z.string().min(1).describe('JQL query, e.g. project = PROJ AND issuetype = Epic'),
      maxResults: z.number().int().min(1).max(100).default(50),
      fields: z.array(z.string()).optional().describe('Fields to return'),
      nextPageToken: z.string().optional().describe('Pagination token from a previous search_issues response'),
    }),
    handler: async ({ jql, maxResults, fields, nextPageToken }) => {
      return jiraSearch({ jql, maxResults: maxResults ?? 50, fields, nextPageToken });
    },
  },
  {
    name: 'list_epics',
    description: 'List Epics of a project (optionally filtered by status), newest first.',
    inputSchema: z.object({
      projectKey: projectKeySchema.describe('Project key, e.g. PROJ'),
      status: z.string().optional().describe('Exact status name filter, e.g. To Do'),
      maxResults: z.number().int().min(1).max(100).default(50),
      nextPageToken: z.string().optional(),
    }),
    handler: async ({ projectKey, status, maxResults, nextPageToken }) => {
      const key = assertProjectKey(projectKey);
      let jql = 'project = ' + key + ' AND issuetype = Epic';
      if (status) jql += ' AND status = "' + escapeJql(status) + '"';
      jql += ' ORDER BY created DESC';
      const result = await jiraSearch({
        jql,
        maxResults: maxResults ?? 50,
        fields: ['summary', 'status', 'labels', 'priority', 'created', 'updated', 'issuetype', 'project'],
        nextPageToken,
      });
      const epics = result.issues.nodes.map((issue) => {
        const f = issue.fields ?? {};
        return {
          key: issue.key,
          summary: f.summary,
          status: f.status?.name ?? null,
          labels: f.labels ?? [],
          priority: f.priority?.name ?? null,
          created: f.created ?? null,
          updated: f.updated ?? null,
          url: publicIssueUrl(issue.key),
        };
      });
      return { total: result.total, count: epics.length, isLast: result.isLast, ...(result.nextPageToken ? { nextPageToken: result.nextPageToken } : {}), epics };
    },
  },
  {
    name: 'add_issues_to_epic',
    description: 'Attach existing issues (stories, tasks, bugs) to an Epic by setting their parent field. Processes up to 50 keys and reports failures.',
    inputSchema: z.object({
      epicKey: issueKeySchema.describe('Target Epic key'),
      issueKeys: z.array(issueKeySchema).min(1).max(50),
    }),
    handler: async ({ epicKey, issueKeys }) => {
      const epic = assertIssueKey(epicKey);
      const info = await callJira('GET', withQuery('/rest/api/3/issue/' + encodeURIComponent(epic), { fields: 'issuetype' }));
      const typeName = info?.fields?.issuetype?.name ?? '';
      if (typeName.toLowerCase() !== 'epic') {
        throw new Error('Issue ' + epic + ' is of type "' + typeName + '", not Epic.');
      }
      const updated = [];
      const failed = [];
      for (const rawKey of issueKeys) {
        const key = assertIssueKey(rawKey);
        if (key === epic) {
          failed.push({ key, error: 'Cannot add an Epic to itself.' });
          continue;
        }
        try {
          await callJira('PUT', '/rest/api/3/issue/' + encodeURIComponent(key), { fields: { parent: { key: epic } } });
          updated.push(key);
        } catch (err) {
          failed.push({ key, error: err.message });
        }
      }
      return { epicKey: epic, updatedCount: updated.length, updated, failed };
    },
  },
  {
    name: 'update_issue',
    description:
      'Edit an issue (summary, Markdown description, labels, priority, assignee, due date, parent, custom fields). ' +
      'Pass assigneeId:null to unassign. Returns updated field names.',
    inputSchema: z.object({
      issueKey: issueKeySchema.describe('Issue key, e.g. PROJ-123'),
      summary: z.string().min(1).optional(),
      description: z.string().optional().describe('Markdown description (replaces existing)'),
      labels: z.array(z.string()).optional(),
      priority: z.string().optional(),
      assigneeId: z.string().nullable().optional().describe('Assignee account ID; null unassigns'),
      dueDate: dateSchema.optional(),
      parentKey: issueKeySchema.optional().describe('Move the issue under a new parent (Epic, Story, Task...)'),
      customFields: customFieldsSchema,
    }),
    handler: async (args) => {
      const key = assertIssueKey(args.issueKey);
      const extra = validateCustomFields(args.customFields);
      const fields = {
        ...extra,
        ...(args.summary !== undefined ? { summary: args.summary } : {}),
        ...(args.description !== undefined ? { description: toAdf(args.description) } : {}),
        ...(args.labels !== undefined ? { labels: args.labels } : {}),
        ...(args.priority !== undefined ? { priority: { name: args.priority } } : {}),
        ...(args.assigneeId === null ? { assignee: null } : args.assigneeId !== undefined ? { assignee: { id: args.assigneeId } } : {}),
        ...(args.dueDate !== undefined ? { duedate: args.dueDate } : {}),
        ...(args.parentKey !== undefined ? { parent: { key: assertIssueKey(args.parentKey) } } : {}),
      };
      if (!Object.keys(fields).length) {
        throw new Error('Nothing to update. Provide summary, description, labels, priority, assigneeId, dueDate, parentKey, or customFields.');
      }
      await callJira('PUT', '/rest/api/3/issue/' + encodeURIComponent(key), { fields });
      return { updated: key, updatedFields: Object.keys(fields), fields };
    },
  },
  {
    name: 'transition_issue',
    description: 'Move an issue to another workflow status by transition name (e.g. In Progress, Done) or ID.',
    inputSchema: z.object({
      issueKey: issueKeySchema.describe('Issue key, e.g. PROJ-123'),
      transition: z.string().min(1).describe('Transition name (e.g. "In Progress", "Done") or numeric ID'),
    }),
    handler: async ({ issueKey, transition }) => {
      const key = assertIssueKey(issueKey);
      const { transitions } = await callJira('GET', '/rest/api/3/issue/' + encodeURIComponent(key) + '/transitions');
      const list = transitions ?? [];
      const match = list.find((t) => String(t.id) === String(transition)) || list.find((t) => t.name.toLowerCase() === String(transition).toLowerCase());
      if (!match) {
        throw new Error('Transition "' + transition + '" not found. Available: ' + (list.map((t) => t.name + ' (' + t.id + ')').join(', ') || 'none'));
      }
      await callJira('POST', '/rest/api/3/issue/' + encodeURIComponent(key) + '/transitions', { transition: { id: String(match.id) } });
      return { issueKey: key, transition: { id: String(match.id), name: match.name, to: match.to?.name } };
    },
  },
  {
    name: 'add_comment',
    description: 'Add a comment to an issue. Body is Markdown (converted to ADF).',
    inputSchema: z.object({
      issueKey: issueKeySchema.describe('Issue key, e.g. PROJ-123'),
      body: z.string().min(1).describe('Comment body in Markdown'),
    }),
    handler: async ({ issueKey, body }) => {
      const key = assertIssueKey(issueKey);
      return callJira('POST', '/rest/api/3/issue/' + encodeURIComponent(key) + '/comment', { body: toAdf(body) });
    },
  },
];

export { tools };
