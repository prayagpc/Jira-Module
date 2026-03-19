import fs from "fs";
export function createJiraClient(config) {
  const { baseUrl, email, apiToken } = config ?? {};
  const base = baseUrl?.replace(/\/$/, '');

  function getAuthHeader() {
    if (!email || !apiToken || !base) return null;
    const encoded = Buffer.from(`${email}:${apiToken}`, 'utf8').toString('base64');
    return `Basic ${encoded}`;
  }

  return {
    async getIssue(issueKey, expand = 'names') {
      const auth = getAuthHeader();
      if (!auth) return null;
      const url = new URL(`/rest/api/3/issue/${encodeURIComponent(issueKey)}`, base);
      if (expand) url.searchParams.set('expand', expand);
      try {
        const res = await fetch(url.toString(), {
          method: 'GET',
          headers: { Accept: 'application/json', Authorization: auth },
        });
        if (!res.ok) return null;
        return await res.json();
      } catch {
        return null;
      }
    },

    toUserStory(issue) {
      return toUserStory(issue);
    },
  };
}

export function toUserStory(issue) {
  console.log(issue);
 fs.appendFileSync("log.txt", JSON.stringify(issue, null, 2) + "\n");
  const fields = issue?.fields ?? {};
  const description = getTextField(fields.description);
  const labels = Array.isArray(fields.labels) ? fields.labels : [];
  const acceptanceCriteria = getAcceptanceCriteria(fields, description, issue?.names ?? {});
  const repositoryReferences = extractRepositoryReferences(fields, description);

  return {
    // Canonical ticket identity
    key: issue?.key ?? '',
    id: issue?.id ?? '',
    ticketId: issue?.key ?? '',

    // Core work content
    summary: fields.summary ?? '',
    title: fields.summary ?? '',
    description,
    acceptanceCriteria,
    labels,

    // Project and flow metadata
    type: fields.issuetype?.name ?? '',
    projectKey: fields.project?.key ?? '',
    status: fields.status?.name ?? '',
    priority: fields.priority?.name ?? null,

    // Ownership
    assignee: fields.assignee?.displayName ?? fields.assignee?.accountId ?? null,

    // Automation links and references
    repositoryReferences,
    automationFields: {
      ticketId: issue?.key ?? '',
      title: fields.summary ?? '',
      description,
      labels,
      acceptanceCriteria,
      repositoryReferences,
    },
  };
}

function contentToString(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node.content)) return node.content.map(contentToString).join('');
  if (node.text) return node.text;
  return '';
}

function getTextField(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    return value.map((entry) => getTextField(entry)).filter(Boolean).join('\n').trim();
  }
  if (value?.content) return contentToString(value);
  if (typeof value?.text === 'string') return value.text;
  if (typeof value?.value === 'string') return value.value;
  return '';
}

function getAcceptanceCriteria(fields, description, fieldNames) {
  const isAcceptanceLike = (keyOrName) => {
    const token = String(keyOrName ?? '').toLowerCase();
    return token.includes('acceptance') || token.includes('done criteria') || token.includes('definition of done');
  };

  for (const [key, value] of Object.entries(fields)) {
    const keyLower = (key || '').toLowerCase();
    const displayName = fieldNames?.[key] ?? '';
    if (isAcceptanceLike(keyLower) || isAcceptanceLike(displayName)) {
      const criteria = getTextField(value).trim();
      if (criteria) return criteria;
    }
  }

  // Fallback for teams that keep criteria in the description body.
  const fromDescription = extractSectionByHeading(description, [
    'acceptance criteria',
    'acceptance criterion',
    'acceptance tests',
    'done criteria',
    'definition of done',
  ]);
  if (fromDescription) return fromDescription;

  return '';
}

function extractSectionByHeading(text, headingCandidates) {
  if (!text) return '';

  const escaped = headingCandidates.map((h) => h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const headingPattern = new RegExp(`(?:^|\\n)\\s*(?:#+\\s*)?(?:${escaped.join('|')})\\s*:?\\s*(?:\\n|$)`, 'i');
  const match = headingPattern.exec(text);
  if (!match) return '';

  const start = match.index + match[0].length;
  const remainder = text.slice(start);
  const nextHeading = /\n\s*(?:#+\s+[^\n]+|[A-Z][^\n]{1,80}:)\s*\n/.exec(remainder);
  const section = nextHeading ? remainder.slice(0, nextHeading.index) : remainder;
  return section.trim();
}

function extractRepositoryReferences(fields, description) {
  const refs = new Set();

  function addFromText(text) {
    if (!text || typeof text !== 'string') return;

    const markdownLinkRegex = /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g;
    let match = markdownLinkRegex.exec(text);
    while (match) {
      const url = normalizeRepoUrl(match[2]);
      if (url) refs.add(url);
      match = markdownLinkRegex.exec(text);
    }

    const plainUrlRegex = /https?:\/\/[^\s|\]]+/g;
    const plainMatches = text.match(plainUrlRegex) ?? [];
    for (const candidate of plainMatches) {
      const url = normalizeRepoUrl(candidate);
      if (url) refs.add(url);
    }
  }

  addFromText(description);

  // Scan known URL-like fields, including custom fields that may hold references.
  for (const value of Object.values(fields)) {
    if (typeof value === 'string') {
      addFromText(value);
      continue;
    }
    if (Array.isArray(value)) {
      for (const entry of value) {
        if (typeof entry === 'string') addFromText(entry);
      }
    }
  }

  return Array.from(refs);
}

function normalizeRepoUrl(url) {
  if (!url) return null;
  const cleaned = String(url).trim().replace(/[),.;]+$/, '');
  if (!/^https?:\/\//i.test(cleaned)) return null;
  if (/github\.com|gitlab\.com|bitbucket\.org/i.test(cleaned)) return cleaned;
  return null;
}
