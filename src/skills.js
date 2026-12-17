import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'skills');
const NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_SKILL_FILES = 512;
const MAX_SKILL_BYTES = 16 * 1024 * 1024;
const DEFAULT_PAGE = 50;

function sha256(buffer) {
  return 'sha256:' + createHash('sha256').update(buffer).digest('hex');
}

function toPosix(relPath) {
  return relPath.split(path.sep).join('/');
}

function mimeTypeFor(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.md' || ext === '.markdown') return 'text/markdown';
  if (ext === '.json') return 'application/json';
  if (ext === '.txt') return 'text/plain';
  if (ext === '.yaml' || ext === '.yml') return 'application/yaml';
  if (ext === '.js' || ext === '.mjs') return 'text/javascript';
  if (ext === '.sh') return 'text/x-shellscript';
  return 'application/octet-stream';
}

function parseFrontmatter(raw, fileLabel) {
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (!normalized.startsWith('---\n')) {
    throw new Error('Skill ' + fileLabel + ' is missing YAML frontmatter starting with ---');
  }
  const end = normalized.indexOf('\n---', 4);
  if (end === -1) {
    throw new Error('Skill ' + fileLabel + ' has unterminated YAML frontmatter');
  }
  const block = normalized.slice(4, end);
  const rest = normalized.slice(end + 4).replace(/^\n/, '');
  let data;
  try {
    data = parseYaml(block);
  } catch (err) {
    throw new Error('Skill ' + fileLabel + ' has invalid YAML frontmatter: ' + err.message);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Skill ' + fileLabel + ' frontmatter must be a YAML mapping');
  }
  if (typeof data.name !== 'string' || !NAME_PATTERN.test(data.name)) {
    throw new Error('Skill ' + fileLabel + ' has invalid name "' + data.name + '"');
  }
  if (typeof data.description !== 'string' || !data.description.trim()) {
    throw new Error('Skill ' + fileLabel + ' must have a non-empty description');
  }
  return { frontmatter: data, body: rest };
}

function assertInside(root, candidate) {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(candidate);
  if (resolved !== resolvedRoot && !resolved.startsWith(resolvedRoot + path.sep)) {
    throw new Error('Refusing to read outside the skills directory');
  }
  return resolved;
}

function walkFiles(dir, baseDir, files = []) {
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const fullPath = path.join(dir, entry.name);
    const stat = fs.lstatSync(fullPath);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      walkFiles(fullPath, baseDir, files);
    } else if (stat.isFile()) {
      files.push(toPosix(path.relative(baseDir, fullPath)));
    }
  }
  return files;
}

function cloneEntry(entry) {
  return {
    uri: entry.uri,
    frontmatter: { ...entry.frontmatter },
    resources: entry.resources.map((resource) => ({ ...resource })),
  };
}

function encodeCursor(offset) {
  return Buffer.from(String(offset)).toString('base64url');
}

function decodeCursor(cursor) {
  const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
  const parsed = Number(decoded);
  if (!Number.isInteger(parsed) || parsed < 0) throw new Error('Invalid cursor');
  return parsed;
}

export function loadSkills(rootDir = DEFAULT_ROOT) {
  const root = path.resolve(rootDir);
  const skills = [];
  const entriesByUri = new Map();
  const fileResources = new Map();
  const directories = new Map();

  if (!fs.existsSync(root)) {
    return {
      root,
      entries: () => [],
      get: () => null,
      read: () => null,
      listResources: () => [],
      readDirectory: () => null,
      list: () => ({ skills: [] }),
    };
  }

  const topDirs = fs
    .readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const dirEntry of topDirs) {
    const skillDir = assertInside(root, path.join(root, dirEntry.name));
    const skillFile = path.join(skillDir, 'SKILL.md');
    if (!fs.existsSync(skillFile) || !fs.lstatSync(skillFile).isFile()) continue;

    const rawSkill = fs.readFileSync(skillFile, 'utf8');
    const parsed = parseFrontmatter(rawSkill, dirEntry.name + '/SKILL.md');
    const name = parsed.frontmatter.name;
    if (name !== dirEntry.name) {
      throw new Error('Skill directory "' + dirEntry.name + '" does not match frontmatter name "' + name + '"');
    }

    const relFiles = walkFiles(skillDir, skillDir);
    if (relFiles.length > MAX_SKILL_FILES) {
      throw new Error('Skill ' + name + ' exceeds the limit of ' + MAX_SKILL_FILES + ' files');
    }

    const skillUri = 'skill://' + name + '/SKILL.md';
    if (entriesByUri.has(skillUri)) {
      throw new Error('Duplicate skill URI ' + skillUri);
    }
    const fileResourcesForSkill = [];
    let totalBytes = 0;

    for (const rel of relFiles) {
      const fullPath = assertInside(skillDir, path.join(skillDir, rel));
      const buffer = fs.readFileSync(fullPath);
      totalBytes += buffer.length;
      const uri = 'skill://' + name + '/' + rel;
      const resource = {
        uri,
        digest: sha256(buffer),
        size: buffer.length,
      };
      fileResourcesForSkill.push(resource);
      const mimeType = mimeTypeFor(rel);
      const isText = rel === 'SKILL.md' || mimeType.startsWith('text/') || mimeType === 'application/json' || mimeType === 'application/yaml';
      fileResources.set(uri, {
        uri,
        name: path.basename(rel),
        mimeType,
        ...(rel === 'SKILL.md' ? { description: parsed.frontmatter.description } : {}),
        skill: name,
        ...(isText ? { text: buffer.toString('utf8') } : { blob: buffer.toString('base64') }),
        digest: resource.digest,
        size: resource.size,
      });

      const parts = rel.split('/');
      for (let depth = 1; depth < parts.length; depth += 1) {
        const dirRel = parts.slice(0, depth).join('/');
        const dirUri = 'skill://' + name + '/' + dirRel;
        if (!directories.has(dirUri)) {
          directories.set(dirUri, { uri: dirUri, skill: name, children: new Map() });
        }
        const dirNode = directories.get(dirUri);
        if (depth === parts.length - 1) {
          dirNode.children.set(uri, { uri, name: parts[depth - 1], mimeType });
        } else {
          const childDirRel = parts.slice(0, depth + 1).join('/');
          const childDirUri = 'skill://' + name + '/' + childDirRel;
          dirNode.children.set(childDirUri, { uri: childDirUri, name: parts[depth], mimeType: 'inode/directory' });
        }
      }
    }

    if (totalBytes > MAX_SKILL_BYTES) {
      throw new Error('Skill ' + name + ' exceeds the limit of ' + MAX_SKILL_BYTES + ' bytes');
    }

    const rootUri = 'skill://' + name;
    const rootChildren = new Map();
    for (const rel of relFiles) {
      const [first, ...rest] = rel.split('/');
      if (rest.length === 0) {
        const uri = 'skill://' + name + '/' + rel;
        rootChildren.set(uri, { uri, name: first, mimeType: mimeTypeFor(rel) });
      } else {
        const dirUri = 'skill://' + name + '/' + first;
        rootChildren.set(dirUri, { uri: dirUri, name: first, mimeType: 'inode/directory' });
      }
    }
    directories.set(rootUri, { uri: rootUri, skill: name, children: rootChildren });

    const entry = {
      uri: skillUri,
      frontmatter: parsed.frontmatter,
      resources: fileResourcesForSkill,
    };
    entriesByUri.set(skillUri, entry);
    skills.push(entry);
  }

  return {
    root,
    entries: () => skills.map(cloneEntry),
    get(uri) {
      const entry = entriesByUri.get(uri);
      return entry ? cloneEntry(entry) : null;
    },
    read(uri) {
      const resource = fileResources.get(uri);
      if (!resource) return null;
      const copy = { ...resource };
      delete copy.skill;
      return copy;
    },
    listResources() {
      return [...fileResources.values()]
        .sort((a, b) => a.uri.localeCompare(b.uri))
        .map((resource) => ({
          uri: resource.uri,
          name: resource.name,
          mimeType: resource.mimeType,
          ...(resource.description ? { description: resource.description } : {}),
        }));
    },
    readDirectory(uri, { cursor, limit = DEFAULT_PAGE } = {}) {
      const dir = directories.get(uri);
      if (!dir) return null;
      const all = [...dir.children.values()].sort((a, b) => a.name.localeCompare(b.name));
      let start = 0;
      if (cursor) {
        try {
          start = decodeCursor(cursor);
        } catch {
          return null;
        }
      }
      const page = all.slice(start, start + limit);
      const nextCursor = start + limit < all.length ? encodeCursor(start + limit) : undefined;
      return { resources: page, nextCursor };
    },
    list({ cursor, limit = DEFAULT_PAGE } = {}) {
      let start = 0;
      if (cursor) {
        try {
          start = decodeCursor(cursor);
        } catch {
          throw new Error('Invalid cursor');
        }
      }
      const page = skills.slice(start, start + limit).map(cloneEntry);
      const nextCursor = start + limit < skills.length ? encodeCursor(start + limit) : undefined;
      return { skills: page, nextCursor };
    },
  };
}
