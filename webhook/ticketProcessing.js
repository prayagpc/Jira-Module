import {
  normalizeInlineText,
  normalizeLabelList,
  normalizeMultilineText,
  normalizeStringList,
  normalizeToken,
} from './text.js';

const SECTION_HEADINGS = [
  'acceptance criteria',
  'acceptance criterion',
  'acceptance tests',
  'definition of done',
  'done criteria',
  'dod',
  'technical notes',
  'implementation notes',
  'backend',
  'api',
  'frontend',
  'ui',
  'security',
  'database',
  'db',
  'subtasks',
  'this includes',
  'includes',
];

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeHeadingText(line) {
  let value = String(line ?? '').trim();
  value = value.replace(/^h[1-6]\.\s*/i, '');
  value = value.replace(/^\{color:[^}]+\}\s*/i, '');
  value = value.replace(/\{color\}\s*$/i, '');

  for (let i = 0; i < 3; i += 1) {
    const unwrapped = value.replace(/^([*_`~]+)\s*(.*?)\s*\1\s*$/, '$2').trim();
    if (unwrapped === value) break;
    value = unwrapped;
  }

  return value.trim();
}

function matchHeadingLine(line, candidates) {
  const heading = normalizeHeadingText(line);
  if (!heading) return null;

  for (const candidate of candidates) {
    const pattern = new RegExp(
      `^${escapeRegExp(candidate)}(?:\\s*\\([^)]{1,40}\\))?\\s*(?::\\s*-*|-+)?\\s*(.*)$`,
      'i'
    );
    const match = pattern.exec(heading);
    if (match) {
      const trailing = String(match[1] ?? '').trim();
      return { candidate, trailing };
    }
  }

  return null;
}

function extractSectionByHeading(text, headingCandidates, options = {}) {
  if (!text) return '';
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  const findCandidates = headingCandidates.map((c) => String(c).trim()).filter(Boolean);
  const stopCandidates = Array.isArray(options.stopHeadings) && options.stopHeadings.length > 0
    ? options.stopHeadings
    : SECTION_HEADINGS;

  let collecting = false;
  const collected = [];

  for (const line of lines) {
    if (!collecting) {
      const startMatch = matchHeadingLine(line, findCandidates);
      if (!startMatch) continue;
      collecting = true;
      if (startMatch.trailing) {
        collected.push(startMatch.trailing);
      }
      continue;
    }

    if (matchHeadingLine(line, stopCandidates)) break;
    collected.push(line);
  }

  return normalizeMultilineText(collected.join('\n'));
}

function extractListItems(text, options = {}) {
  const { allowPlainLines = false } = options;
  const value = normalizeMultilineText(
    String(text ?? '').replace(/\{code(?::[^}]*)?\}/gi, '\n')
  );
  if (!value) return [];

  const lines = value.split('\n').map((line) => line.trim());
  const items = [];
  for (const line of lines) {
    if (!line) continue;
    const listMatch = /^(?:[-*]\s+|\d+[.)]\s+|\[[ xX]\]\s+)(.+)$/.exec(line);
    if (listMatch) {
      items.push(listMatch[1].trim());
      continue;
    }
    if (allowPlainLines) items.push(line);
  }

  return normalizeStringList(items);
}

function extractSubtasksFromDescription(description) {
  const subtasksText = extractSectionByHeading(description, ['subtasks']);
  return extractListItems(subtasksText, { allowPlainLines: false });
}

function extractDescriptionFields(description, acceptanceCriteria) {
  const includesText = extractSectionByHeading(description, ['this includes', 'includes']);
  const definitionOfDoneText = extractSectionByHeading(description, ['definition of done', 'dod', 'done criteria']);
  const technicalNotesText = extractSectionByHeading(
    description,
    ['technical notes', 'implementation notes'],
    { stopHeadings: ['subtasks', 'acceptance criteria', 'definition of done', 'done criteria', 'dod'] }
  );
  const backendText = extractSectionByHeading(description, ['backend', 'api']);
  const frontendText = extractSectionByHeading(description, ['frontend', 'ui']);
  const securityText = extractSectionByHeading(description, ['security']);
  const databaseText = extractSectionByHeading(description, ['database', 'db']);

  return {
    subtasks: extractSubtasksFromDescription(description),
    acceptanceCriteriaText: normalizeMultilineText(acceptanceCriteria),
    includes: extractListItems(includesText, { allowPlainLines: true }),
    definitionOfDoneText,
    definitionOfDoneItems: extractListItems(definitionOfDoneText, { allowPlainLines: true }),
    technicalNotesText,
    backendNotes: extractListItems(backendText, { allowPlainLines: true }),
    frontendNotes: extractListItems(frontendText, { allowPlainLines: true }),
    securityNotes: extractListItems(securityText, { allowPlainLines: true }),
    databaseNotes: extractListItems(databaseText, { allowPlainLines: true }),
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

function normalizeRepoUrl(url) {
  if (!url) return null;
  const cleaned = String(url).trim().replace(/[),.;]+$/, '');
  if (!/^https?:\/\//i.test(cleaned)) return null;
  if (/github\.com|gitlab\.com|bitbucket\.org/i.test(cleaned)) return cleaned;
  return null;
}

function extractRepositoryReferences(fields, description) {
  const refs = new Set();

  function addFromText(text) {
    if (!text || typeof text !== 'string') return;

    const markdownLinkRegex = /\[[^\]]+\]\((https?:\/\/[^)\s]+)\)/g;
    let match = markdownLinkRegex.exec(text);
    while (match) {
      const url = normalizeRepoUrl(match[1]);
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
  for (const value of Object.values(fields ?? {})) {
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

function getAcceptanceCriteria(fields, description) {
  for (const [key, value] of Object.entries(fields ?? {})) {
    const token = String(key).toLowerCase();
    if (token.includes('acceptance') || token.includes('done criteria') || token.includes('definition of done')) {
      const text = getTextField(value).trim();
      if (text) return text;
    }
  }

  return extractSectionByHeading(description, [
    'acceptance criteria',
    'acceptance criterion',
    'acceptance tests',
    'done criteria',
    'definition of done',
  ]);
}

function normalizeRepositoryList(urls) {
  const values = Array.isArray(urls) ? urls : [];
  const seen = new Set();
  const result = [];

  for (const value of values) {
    const normalized = normalizeRepoUrl(value);
    if (!normalized) continue;
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(normalized);
  }

  return result;
}

function choosePrimaryRepository(urls) {
  const candidates = normalizeRepositoryList(urls);
  if (candidates.length === 0) return null;

  const rank = (url) => {
    try {
      const parsed = new URL(url);
      const segments = parsed.pathname.split('/').filter(Boolean);
      return segments.length <= 2 ? 0 : 1;
    } catch {
      return 2;
    }
  };

  const sorted = [...candidates].sort((a, b) => rank(a) - rank(b));
  return sorted[0] ?? null;
}

function classifyTaskType(ticket) {
  const labels = Array.isArray(ticket?.labels) ? ticket.labels : [];
  const normalizedLabels = labels.map((label) => normalizeToken(label));
  const text = normalizeToken([
    ticket?.type,
    ticket?.title,
    ticket?.summary,
    ticket?.description,
    ticket?.acceptanceCriteria,
    normalizedLabels.join(' '),
  ].join(' '));

  const hasLabel = (set) => normalizedLabels.some((label) => set.has(label));
  const hasKeyword = (keywords) => keywords.some((word) => text.includes(word));

  const bugLabels = new Set(['bug', 'defect', 'hotfix', 'incident', 'production-bug', 'sev1', 'sev2']);
  const featureLabels = new Set(['feature', 'story', 'enhancement', 'new-feature', 'capability']);
  const improvementLabels = new Set(['improvement', 'refactor', 'tech-debt', 'optimization', 'cleanup']);

  if (hasLabel(bugLabels) || hasKeyword(['bug', 'defect', 'fix', 'incident', 'hotfix'])) {
    return 'bug-fix';
  }
  if (hasLabel(improvementLabels) || hasKeyword(['refactor', 'improve', 'optimize', 'technical debt', 'cleanup'])) {
    return 'improvement';
  }
  if (hasLabel(featureLabels) || hasKeyword(['feature', 'implement', 'new', 'user story', 'add support'])) {
    return 'feature';
  }

  const issueType = normalizeToken(ticket?.type);
  if (issueType.includes('bug') || issueType.includes('incident')) return 'bug-fix';
  if (issueType.includes('refactor') || issueType.includes('improvement')) return 'improvement';
  if (issueType.includes('story') || issueType.includes('feature') || issueType.includes('task')) return 'feature';

  return 'improvement';
}

export function extractCoreTicketFromWebhookIssue(issue) {
  const fields = issue?.fields ?? {};
  const description = getTextField(fields.description);
  const labels = Array.isArray(fields.labels) ? fields.labels : [];
  const acceptanceCriteria = getAcceptanceCriteria(fields, description);
  const repositoryReferences = extractRepositoryReferences(fields, description);
  const descriptionFields = extractDescriptionFields(description, acceptanceCriteria);

  return {
    key: issue?.key ?? '',
    id: issue?.id ?? '',
    ticketId: issue?.key ?? '',
    summary: fields.summary ?? '',
    title: fields.summary ?? '',
    description,
    acceptanceCriteria,
    descriptionFields,
    labels,
    type: fields.issuetype?.name ?? '',
    projectKey: fields.project?.key ?? '',
    status: fields.status?.name ?? '',
    priority: fields.priority?.name ?? null,
    assignee: fields.assignee?.displayName ?? fields.assignee?.accountId ?? null,
    repositoryReferences,
    automationFields: {
      ticketId: issue?.key ?? '',
      title: fields.summary ?? '',
      description,
      labels,
      acceptanceCriteria,
      subtasks: descriptionFields.subtasks,
      repositoryReferences,
    },
  };
}

export function cleanAndNormalizeTicketData(ticket) {
  const normalized = {
    key: normalizeInlineText(ticket?.key),
    id: normalizeInlineText(ticket?.id),
    ticketId: normalizeInlineText(ticket?.ticketId || ticket?.key),
    summary: normalizeInlineText(ticket?.summary),
    title: normalizeInlineText(ticket?.title || ticket?.summary),
    description: normalizeMultilineText(ticket?.description),
    acceptanceCriteria: normalizeMultilineText(ticket?.acceptanceCriteria),
    labels: normalizeLabelList(ticket?.labels),
    type: normalizeInlineText(ticket?.type),
    projectKey: normalizeInlineText(ticket?.projectKey),
    status: normalizeInlineText(ticket?.status),
    priority: normalizeInlineText(ticket?.priority) || null,
    assignee: normalizeInlineText(ticket?.assignee) || null,
    repositoryReferences: normalizeRepositoryList(ticket?.repositoryReferences),
    descriptionFields: {
      subtasks: normalizeStringList(ticket?.descriptionFields?.subtasks),
      acceptanceCriteriaText: normalizeMultilineText(ticket?.descriptionFields?.acceptanceCriteriaText),
      includes: normalizeStringList(ticket?.descriptionFields?.includes),
      definitionOfDoneText: normalizeMultilineText(ticket?.descriptionFields?.definitionOfDoneText),
      definitionOfDoneItems: normalizeStringList(ticket?.descriptionFields?.definitionOfDoneItems),
      technicalNotesText: normalizeMultilineText(ticket?.descriptionFields?.technicalNotesText),
      backendNotes: normalizeStringList(ticket?.descriptionFields?.backendNotes),
      frontendNotes: normalizeStringList(ticket?.descriptionFields?.frontendNotes),
      securityNotes: normalizeStringList(ticket?.descriptionFields?.securityNotes),
      databaseNotes: normalizeStringList(ticket?.descriptionFields?.databaseNotes),
    },
  };

  normalized.primaryRepository = choosePrimaryRepository(normalized.repositoryReferences);
  normalized.taskClassification = classifyTaskType(normalized);

  if (!normalized.ticketId) normalized.ticketId = normalized.key;

  normalized.automationFields = {
    ticketId: normalized.ticketId,
    title: normalized.title,
    description: normalized.description,
    labels: normalized.labels,
    acceptanceCriteria: normalized.acceptanceCriteria,
    subtasks: normalized.descriptionFields.subtasks,
    definitionOfDoneItems: normalized.descriptionFields.definitionOfDoneItems,
    repositoryReferences: normalized.repositoryReferences,
    primaryRepository: normalized.primaryRepository,
    taskClassification: normalized.taskClassification,
  };

  return normalized;
}
