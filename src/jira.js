export class JiraApiError extends Error {
  constructor(message, { status, statusText, method, path, data } = {}) {
    super(message);
    this.name = 'JiraApiError';
    this.status = status;
    this.statusText = statusText;
    this.method = method;
    this.path = path;
    this.data = data;
  }
}

export function getConfig() {
  const { JIRA_SITE_URL, JIRA_EMAIL, JIRA_API_TOKEN } = process.env;
  const missing = [];
  if (!JIRA_SITE_URL) missing.push('JIRA_SITE_URL (e.g. https://your-domain.atlassian.net)');
  if (!JIRA_EMAIL) missing.push('JIRA_EMAIL (the Atlassian account email)');
  if (!JIRA_API_TOKEN) missing.push('JIRA_API_TOKEN (API token from https://id.atlassian.com/manage-profile/security/api-tokens)');
  if (missing.length) {
    throw new Error('Missing environment variables:\n- ' + missing.join('\n- '));
  }

  let site;
  try {
    site = new URL(JIRA_SITE_URL);
  } catch {
    throw new Error('JIRA_SITE_URL must be a valid URL, e.g. https://your-domain.atlassian.net');
  }
  const localHttp = site.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(site.hostname);
  if (site.protocol !== 'https:' && !localHttp) {
    throw new Error('JIRA_SITE_URL must use https:// (http:// is only allowed for localhost in tests).');
  }
  if (site.username || site.password) {
    throw new Error('JIRA_SITE_URL must not include credentials.');
  }

  return {
    siteUrl: JIRA_SITE_URL.replace(/\/+$/, ''),
    auth: 'Basic ' + Buffer.from(`${JIRA_EMAIL}:${JIRA_API_TOKEN}`).toString('base64'),
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorDetail(data, text) {
  if (data && typeof data === 'object') {
    return (
      data.errorMessages?.join('; ') ||
      data.message ||
      data.error?.messages?.join('; ') ||
      (data.errors && Object.keys(data.errors).length
        ? Object.entries(data.errors).map(([k, v]) => `${k}: ${v}`).join('; ')
        : null) ||
      JSON.stringify(data)
    );
  }
  return text || '';
}

export async function callJira(method, path, body, options = {}) {
  const { siteUrl, auth } = getConfig();
  const headers = {
    Authorization: auth,
    Accept: 'application/json',
  };
  const init = {
    method,
    headers,
    signal: AbortSignal.timeout(options.timeoutMs ?? 30000),
  };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  const url = `${siteUrl}${path}`;
  const maxAttempts = options.retries ?? 2;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const res = await fetch(url, init);
    const text = await res.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    if (res.ok) return data;

    if ((res.status === 429 || res.status === 503) && attempt < maxAttempts) {
      const retryAfter = Number(res.headers.get('retry-after'));
      const delayMs = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 5000) : 1000;
      await sleep(delayMs);
      continue;
    }

    const detail = errorDetail(data, text);
    const suffix = detail ? `: ${detail}` : '';
    throw new JiraApiError(`Jira API ${res.status} ${res.statusText} on ${method} ${path}${suffix}`, {
      status: res.status,
      statusText: res.statusText,
      method,
      path,
      data,
    });
  }
  throw new Error(`Jira request failed after ${maxAttempts} attempts: ${method} ${path}`);
}

export function withQuery(path, params) {
  const qs = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
  return qs ? `${path}?${qs}` : path;
}

export const PROJECT_KEY_PATTERN = /^[A-Z][A-Z0-9_]*$/i;
export const ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9_]*-\d+$/i;

export function assertProjectKey(projectKey) {
  if (!PROJECT_KEY_PATTERN.test(String(projectKey))) {
    throw new Error(`Invalid project key "${projectKey}". Expected something like PROJ.`);
  }
  return String(projectKey).toUpperCase();
}

export function assertIssueKey(issueKey) {
  if (!ISSUE_KEY_PATTERN.test(String(issueKey))) {
    throw new Error(`Invalid issue key "${issueKey}". Expected something like PROJ-123.`);
  }
  return String(issueKey).toUpperCase();
}

const projectCache = new Map();

export async function getProjectMetadata(projectKey) {
  const key = assertProjectKey(projectKey);
  if (projectCache.has(key)) return projectCache.get(key);
  const project = await callJira('GET', `/rest/api/3/project/${encodeURIComponent(key)}`);
  const metadata = {
    id: project.id,
    key: project.key,
    name: project.name,
    projectTypeKey: project.projectTypeKey,
    style: project.style,
    issueTypes: (project.issueTypes ?? []).map((t) => ({
      id: t.id,
      name: t.name,
      subtask: Boolean(t.subtask),
      description: t.description,
    })),
  };
  projectCache.set(key, metadata);
  return metadata;
}

export function clearCaches() {
  projectCache.clear();
}
