import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { verifyJiraWebhookSignature } from './verifySignature.js';

const ISSUE_EVENTS = new Set(['jira:issue_created', 'jira:issue_updated']);

function normalizeToken(value) {
  return String(value ?? '').trim().toLowerCase();
}

function splitCsv(value) {
  if (!value || typeof value !== 'string') return [];
  return value
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

function extractStatusTransition(payload) {
  const items = Array.isArray(payload?.changelog?.items) ? payload.changelog.items : [];
  const statusItem = items.find((item) => normalizeToken(item?.field) === 'status');
  if (!statusItem) return null;
  return {
    from: statusItem.fromString ?? null,
    to: statusItem.toString ?? null,
  };
}

function extractAddedLabels(payload) {
  const items = Array.isArray(payload?.changelog?.items) ? payload.changelog.items : [];
  const labelsItem = items.find((item) => normalizeToken(item?.field) === 'labels');
  if (!labelsItem) return [];

  const before = splitCsv(labelsItem.fromString);
  const after = splitCsv(labelsItem.toString);
  const beforeSet = new Set(before.map(normalizeToken));
  return after.filter((label) => !beforeSet.has(normalizeToken(label)));
}

function evaluateTrigger(payload, config) {
  const event = payload?.webhookEvent;
  const reasons = [];

  const trackedStatuses = new Set((config?.triggerOnStatuses ?? []).map(normalizeToken).filter(Boolean));
  const trackedLabels = new Set((config?.triggerOnLabels ?? []).map(normalizeToken).filter(Boolean));

  const statusTransition = extractStatusTransition(payload);
  const addedLabels = extractAddedLabels(payload);

  if (event === 'jira:issue_created' && config?.triggerOnIssueCreated) {
    reasons.push('issue_created');
  }

  if (event === 'jira:issue_updated' && statusTransition?.to) {
    const nextStatus = normalizeToken(statusTransition.to);
    if (trackedStatuses.has(nextStatus)) {
      reasons.push(`status_changed:${statusTransition.from ?? '(none)'}->${statusTransition.to}`);
    }
  }

  if (event === 'jira:issue_updated' && trackedLabels.size > 0 && addedLabels.length > 0) {
    const matchingLabels = addedLabels.filter((label) => trackedLabels.has(normalizeToken(label)));
    if (matchingLabels.length > 0) {
      reasons.push(`label_added:${matchingLabels.join(',')}`);
    }
  }

  return {
    shouldTrigger: reasons.length > 0,
    reasons,
    statusTransition,
    addedLabels,
  };
}

function toUniqueLowerSet(values) {
  return new Set((values ?? []).map(normalizeToken).filter(Boolean));
}

function isValidRepositoryUrl(value) {
  if (!value || typeof value !== 'string') return false;
  try {
    const parsed = new URL(value);
    if (!['http:', 'https:'].includes(parsed.protocol)) return false;
    return /github\.com|gitlab\.com|bitbucket\.org/i.test(parsed.hostname);
  } catch {
    return false;
  }
}

function hasClearDescription(description, minLength) {
  const text = String(description ?? '').replace(/\s+/g, ' ').trim();
  if (text.length < minLength) return false;
  const wordCount = text.split(' ').filter(Boolean).length;
  return wordCount >= 8;
}

function validateTicket(userStory, config) {
  const errors = [];
  const labels = Array.isArray(userStory?.labels) ? userStory.labels : [];
  const labelSet = toUniqueLowerSet(labels);
  const allowedLabelSet = toUniqueLowerSet(config?.allowedLabels);

  const repositoryReferences = Array.isArray(userStory?.repositoryReferences)
    ? userStory.repositoryReferences
    : [];
  const validRepositoryReferences = repositoryReferences.filter(isValidRepositoryUrl);

  if (config?.requireRepositoryReference && validRepositoryReferences.length === 0) {
    errors.push('Missing valid repository reference (GitHub/GitLab/Bitbucket URL).');
  }

  if (config?.requireDescription && !hasClearDescription(userStory?.description, config?.minDescriptionLength ?? 40)) {
    errors.push(`Description is unclear or too short (minimum ${config?.minDescriptionLength ?? 40} characters and meaningful content).`);
  }

  if (config?.requireLabels && labels.length === 0) {
    errors.push('At least one label is required.');
  }

  if (allowedLabelSet.size > 0) {
    const matchingAllowedLabels = labels.filter((label) => allowedLabelSet.has(normalizeToken(label)));
    if (matchingAllowedLabels.length === 0) {
      errors.push(`Ticket must contain at least one allowed label: ${Array.from(allowedLabelSet).join(', ')}`);
    }
  }

  if (config?.requireAcceptanceCriteria) {
    const criteriaText = String(userStory?.acceptanceCriteria ?? '').replace(/\s+/g, ' ').trim();
    if (criteriaText.length < (config?.minAcceptanceCriteriaLength ?? 20)) {
      errors.push(`Acceptance criteria is required (minimum ${config?.minAcceptanceCriteriaLength ?? 20} characters).`);
    }
  }

  return {
    isValid: errors.length === 0,
    errors,
    checks: {
      labels,
      validRepositoryReferences,
      descriptionLength: String(userStory?.description ?? '').trim().length,
      acceptanceCriteriaLength: String(userStory?.acceptanceCriteria ?? '').trim().length,
    },
  };
}

function classifyTicketValidationFailure(ticket, validationErrors) {
  const missing = [];

  if (!normalizeInlineText(ticket?.ticketId || ticket?.key)) missing.push('ticketId');
  if (!normalizeInlineText(ticket?.title || ticket?.summary)) missing.push('title');
  if (!normalizeMultilineText(ticket?.description)) missing.push('description');
  if (!Array.isArray(ticket?.labels) || ticket.labels.length === 0) missing.push('labels');

  const hasMissingMessage = (validationErrors ?? []).some((msg) =>
    /missing|required|at least one label/i.test(String(msg))
  );

  const category = missing.length > 0 || hasMissingMessage ? 'incomplete_ticket' : 'invalid_ticket';

  return {
    category,
    missingFields: missing,
    errors: Array.isArray(validationErrors) ? validationErrors : [],
  };
}

function normalizeInlineText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function normalizeMultilineText(value) {
  const text = String(value ?? '').replace(/\r\n/g, '\n');
  const normalizedLines = text
    .split('\n')
    .map((line) => line.trimEnd())
    .map((line) => line.replace(/[ \t]{2,}/g, ' '));

  const collapsed = [];
  for (const line of normalizedLines) {
    const isBlank = line.trim() === '';
    const previousBlank = collapsed.length > 0 && collapsed[collapsed.length - 1] === '';
    if (isBlank && previousBlank) continue;
    collapsed.push(isBlank ? '' : line);
  }

  return collapsed.join('\n').trim();
}

function normalizeLabelList(labels) {
  const values = Array.isArray(labels) ? labels : [];
  const seen = new Set();
  const result = [];

  for (const label of values) {
    const cleaned = normalizeInlineText(label);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(cleaned);
  }

  return result;
}

function normalizeStringList(values) {
  const list = Array.isArray(values) ? values : [];
  const seen = new Set();
  const result = [];
  for (const value of list) {
    const cleaned = normalizeInlineText(value);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(cleaned);
  }
  return result;
}

function extractSubtasksFromDescription(description) {
  const subtasksText = extractSectionByHeading(description, ['subtasks']);
  return extractListItems(subtasksText, { allowPlainLines: false });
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

  // Remove markdown wrappers like *Heading:*, _Heading_, **Heading**.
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

function cleanAndNormalizeTicketData(ticket) {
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

function createStructuredTaskObject(ticket, context = {}) {
  const taskId = ticket?.ticketId || ticket?.key || '';

  return {
    taskId,
    source: 'jira-webhook',
    taskType: ticket?.taskClassification || 'improvement',
    title: ticket?.title || ticket?.summary || '',
    summary: ticket?.summary || ticket?.title || '',
    description: ticket?.description || '',
    acceptanceCriteria: ticket?.acceptanceCriteria || '',
    descriptionFields: {
      includes: ticket?.descriptionFields?.includes || [],
      subtasks: ticket?.descriptionFields?.subtasks || [],
      definitionOfDoneItems: ticket?.descriptionFields?.definitionOfDoneItems || [],
      technicalNotes: {
        backend: ticket?.descriptionFields?.backendNotes || [],
        frontend: ticket?.descriptionFields?.frontendNotes || [],
        security: ticket?.descriptionFields?.securityNotes || [],
        database: ticket?.descriptionFields?.databaseNotes || [],
      },
    },
    repository: {
      primary: ticket?.primaryRepository || null,
      references: Array.isArray(ticket?.repositoryReferences) ? ticket.repositoryReferences : [],
    },
    ticket: {
      key: ticket?.key || '',
      id: ticket?.id || '',
      projectKey: ticket?.projectKey || '',
      issueType: ticket?.type || '',
      status: ticket?.status || '',
      priority: ticket?.priority || null,
      assignee: ticket?.assignee || null,
      labels: Array.isArray(ticket?.labels) ? ticket.labels : [],
    },
    pipeline: {
      triggerEvent: context?.event || '',
      triggerReasons: Array.isArray(context?.triggerReasons) ? context.triggerReasons : [],
      validationPassed: Boolean(context?.validationPassed),
      automationStarted: Boolean(context?.automationStarted),
      receivedAt: new Date().toISOString(),
    },
  };
}

function splitAcceptanceCriteria(text) {
  const value = normalizeMultilineText(text);
  if (!value) return [];

  const lines = value
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => line.replace(/^[-*#]\s+/, '').replace(/^\d+[.)]\s+/, '').trim())
    .filter(Boolean);

  if (lines.length === 0) return [value];
  return lines;
}

function deriveCodeGenerationGoal(taskType) {
  if (taskType === 'bug-fix') {
    return 'Fix the reported defect with minimal scope and prevent regression.';
  }
  if (taskType === 'feature') {
    return 'Implement the requested feature end-to-end with tests.';
  }
  return 'Improve implementation quality (refactor/optimization) while preserving expected behavior.';
}

function buildLlmResponse({
  outcome,
  event,
  issueKey,
  payloadTicket,
  userStory,
  task,
  triggerDecision,
  validationDecision,
  automationStarted,
  validationFailure,
}) {
  const sourceTicket = userStory?.key ? userStory : payloadTicket;
  const sourceTask = task ?? createStructuredTaskObject(sourceTicket ?? {}, {
    event,
    triggerReasons: triggerDecision?.reasons ?? [],
    validationPassed: validationDecision?.isValid ?? false,
    automationStarted: Boolean(automationStarted),
  });

  const acceptanceCriteria = splitAcceptanceCriteria(sourceTask?.acceptanceCriteria);
  const constraints = [
    'Respect existing project structure and coding conventions.',
    'Add or update tests for new behavior or bug fixes.',
    sourceTask?.taskType === 'improvement'
      ? 'Preserve externally visible behavior while refactoring.'
      : 'Implement behavior exactly as requested in the ticket.',
  ];

  return {
    schemaVersion: '1.0',
    purpose: 'llm-code-generation-input',
    status: {
      outcome,
      event,
      triggerMatched: Boolean(triggerDecision?.shouldTrigger),
      validationPassed: Boolean(validationDecision?.isValid),
      automationStarted: Boolean(automationStarted),
    },
    ticketContext: {
      issueKey: issueKey || sourceTask?.ticket?.key || sourceTask?.taskId || '',
      issueType: sourceTask?.ticket?.issueType || '',
      projectKey: sourceTask?.ticket?.projectKey || '',
      summary: sourceTask?.summary || sourceTask?.title || '',
      description: sourceTask?.description || '',
      labels: sourceTask?.ticket?.labels || [],
      priority: sourceTask?.ticket?.priority || null,
      assignee: sourceTask?.ticket?.assignee || null,
    },
    repository: {
      primary: sourceTask?.repository?.primary || null,
      references: sourceTask?.repository?.references || [],
    },
    requirements: {
      taskType: sourceTask?.taskType || 'improvement',
      goal: deriveCodeGenerationGoal(sourceTask?.taskType || 'improvement'),
      acceptanceCriteria,
      subtasks: sourceTask?.descriptionFields?.subtasks || [],
      constraints,
      triggerReasons: triggerDecision?.reasons || [],
    },
    validation: {
      isValid: Boolean(validationDecision?.isValid),
      errors: validationDecision?.errors || [],
      failure: validationFailure || null,
    },
    taskObject: sourceTask,
    trace: {
      generatedAt: new Date().toISOString(),
      event,
      issueKey: issueKey || '',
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

function extractCoreTicketFromWebhookIssue(issue) {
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

export function createJiraRouter(options) {
  const {
    secret,
    enrichFromApi = true,
    capturePayloads = false,
    captureDir = 'samples/webhooks/captured',
    captureResponses = false,
    responseDir = 'samples/webhooks/responses',
    triggerOnIssueCreated = true,
    triggerOnStatuses = ['Ready for Development'],
    triggerOnLabels = [],
    validation = {},
    jiraClient,
    verifySignature = verifyJiraWebhookSignature,
    onTicketReceived,
  } = options;

  const router = express.Router();

  function sanitizeFilePart(value, fallback) {
    if (!value || typeof value !== 'string') return fallback;
    const cleaned = value.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
    return cleaned || fallback;
  }

  function captureWebhookPayload(req, payload, event, issueKey) {
    if (!capturePayloads) return;

    try {
      const now = new Date();
      const timestamp = now.toISOString().replace(/[:.]/g, '-');
      const fileName = `${timestamp}-${sanitizeFilePart(event, 'unknown_event')}-${sanitizeFilePart(issueKey, 'no_issue')}.json`;
      const absoluteDir = path.resolve(captureDir);
      const absolutePath = path.join(absoluteDir, fileName);

      fs.mkdirSync(absoluteDir, { recursive: true });

      const captured = {
        capturedAt: now.toISOString(),
        headers: {
          'content-type': req.headers['content-type'],
          'user-agent': req.headers['user-agent'],
          'x-atlassian-webhook-identifier': req.headers['x-atlassian-webhook-identifier'],
          'x-atlassian-webhook-retry': req.headers['x-atlassian-webhook-retry'],
          'x-atlassian-webhook-flow': req.headers['x-atlassian-webhook-flow'],
          'x-hub-signature': req.headers['x-hub-signature'],
        },
        payload,
      };

      fs.writeFileSync(absolutePath, JSON.stringify(captured, null, 2), 'utf8');
      console.log('[Jira webhook] Captured payload:', absolutePath);
    } catch (err) {
      console.error('[Jira webhook] Capture failed:', err?.message || err);
    }
  }

  function captureFinalResponse(responsePayload, statusCode, event, issueKey, outcome, llmPayload) {
    if (!captureResponses) return;

    try {
      const now = new Date();
      const timestamp = now.toISOString().replace(/[:.]/g, '-');
      const safeOutcome = sanitizeFilePart(outcome || 'result', 'result');
      const safeEvent = sanitizeFilePart(event || 'no_event', 'no_event');
      const safeIssueKey = sanitizeFilePart(issueKey || 'no_issue', 'no_issue');
      const fileName = `${timestamp}-${safeOutcome}-${safeEvent}-${safeIssueKey}.json`;
      const absoluteDir = path.resolve(responseDir);
      const absolutePath = path.join(absoluteDir, fileName);

      fs.mkdirSync(absoluteDir, { recursive: true });
      fs.writeFileSync(
        absolutePath,
        JSON.stringify(
          {
            capturedAt: now.toISOString(),
            statusCode,
            outcome,
            event,
            issueKey,
            response: responsePayload,
          },
          null,
          2
        ),
        'utf8'
      );

      if (llmPayload) {
        const llmFileName = `${timestamp}-${safeOutcome}-${safeEvent}-${safeIssueKey}-llm.json`;
        const llmPath = path.join(absoluteDir, llmFileName);
        fs.writeFileSync(
          llmPath,
          JSON.stringify(
            {
              capturedAt: now.toISOString(),
              statusCode,
              outcome,
              event,
              issueKey,
              llmResponse: llmPayload,
            },
            null,
            2
          ),
          'utf8'
        );
      }

      console.log('[Jira webhook] Captured final response:', absolutePath);
    } catch (err) {
      console.error('[Jira webhook] Response capture failed:', err?.message || err);
    }
  }

  function sendJson(res, statusCode, payload, context = {}) {
    const llmResponse = context.llmResponse ?? null;
    const payloadToSend = llmResponse ? { ...payload, llmResponse } : payload;

    captureFinalResponse(
      payloadToSend,
      statusCode,
      context.event,
      context.issueKey,
      context.outcome,
      llmResponse
    );
    res.status(statusCode).json(payloadToSend);
  }

  router.post(
    '/',
    express.raw({ type: 'application/json' }),
    async (req, res) => {
      const rawBody = req.body;
      const signatureHeader = req.headers['x-hub-signature'];

      if (secret) {
        const valid = verifySignature(rawBody, signatureHeader, secret);
        if (!valid) {
          console.log('[Jira webhook] Rejected: invalid signature');
          sendJson(
            res,
            401,
            { error: 'Invalid webhook signature' },
            { outcome: 'rejected_invalid_signature', event: 'no_event', issueKey: 'no_issue' }
          );
          return;
        }
      }

      let payload;
      try {
        payload = JSON.parse(rawBody.toString('utf8'));
      } catch {
        console.log('[Jira webhook] Rejected: invalid JSON body');
        sendJson(
          res,
          400,
          { error: 'Invalid JSON body' },
          { outcome: 'rejected_invalid_json', event: 'no_event', issueKey: 'no_issue' }
        );
        return;
      }

      const event = payload.webhookEvent;
      const incomingIssueKey = payload?.issue?.key ?? 'no_issue';
      captureWebhookPayload(req, payload, event ?? 'no_event', incomingIssueKey);

      if (!ISSUE_EVENTS.has(event)) {
        console.log('[Jira webhook] Skipped: event not handled:', event);
        sendJson(
          res,
          200,
          { received: true, skipped: true, reason: 'Event not handled' },
          { outcome: 'skipped_event_not_handled', event, issueKey: incomingIssueKey }
        );
        return;
      }

      const issueFromPayload = payload.issue;
      if (!issueFromPayload?.key) {
        console.log('[Jira webhook] Skipped: no issue in payload');
        sendJson(
          res,
          200,
          { received: true, skipped: true, reason: 'No issue in payload' },
          { outcome: 'skipped_no_issue', event, issueKey: 'no_issue' }
        );
        return;
      }

      const payloadTicket = cleanAndNormalizeTicketData(extractCoreTicketFromWebhookIssue(issueFromPayload));

      const triggerDecision = evaluateTrigger(payload, {
        triggerOnIssueCreated,
        triggerOnStatuses,
        triggerOnLabels,
      });

      if (!triggerDecision.shouldTrigger) {
        console.log('[Jira webhook] Ignored: trigger rule not matched');
        console.log('  Event:', event, '| Issue:', issueFromPayload.key);
        console.log('  Configured status triggers:', (triggerOnStatuses ?? []).join(', ') || '(none)');
        console.log('  Configured label triggers:', (triggerOnLabels ?? []).join(', ') || '(none)');

        sendJson(
          res,
          200,
          {
            received: true,
            ignored: true,
            reason: 'Trigger rule not matched',
            event,
            issueKey: issueFromPayload.key,
            payloadTicket,
            triggerReasons: triggerDecision.reasons,
          },
          {
            outcome: 'ignored_trigger_not_matched',
            event,
            issueKey: issueFromPayload.key,
            llmResponse: buildLlmResponse({
              outcome: 'ignored_trigger_not_matched',
              event,
              issueKey: issueFromPayload.key,
              payloadTicket,
              userStory: null,
              task: null,
              triggerDecision,
              validationDecision: { isValid: true, errors: [], checks: {} },
              automationStarted: false,
              validationFailure: null,
            }),
          }
        );
        return;
      }

      let issue = issueFromPayload;
      if (enrichFromApi && jiraClient?.getIssue) {
        const full = await jiraClient.getIssue(issueFromPayload.key);
        if (full) issue = full;
      }

      const toUserStory = jiraClient?.toUserStory ?? (() => ({}));
      const enrichedUserStory = toUserStory(issue);
      const userStory = cleanAndNormalizeTicketData(enrichedUserStory?.key ? enrichedUserStory : payloadTicket);

      const validationDecision = validation?.enabled === false
        ? { isValid: true, errors: [], checks: {} }
        : validateTicket(userStory, validation);
      const shouldStartAutomation = triggerDecision.shouldTrigger && validationDecision.isValid;
      const taskObject = createStructuredTaskObject(userStory, {
        event,
        triggerReasons: triggerDecision.reasons,
        validationPassed: validationDecision.isValid,
        automationStarted: shouldStartAutomation,
      });

      // Console output for testing: confirm webhook received when you create/update an issue in Jira
      console.log('\n[Jira webhook] Received:', event);
      console.log('  Issue:', userStory.key, '—', userStory.summary || '(no summary)');
      console.log('  Project:', userStory.projectKey, '| Type:', userStory.type);
      if (triggerDecision.statusTransition) {
        console.log('  Status transition:', triggerDecision.statusTransition.from, '->', triggerDecision.statusTransition.to);
      }
      if (triggerDecision.addedLabels.length > 0) {
        console.log('  Labels added:', triggerDecision.addedLabels.join(', '));
      }
      if (userStory.description) console.log('  Description:', userStory.description.slice(0, 80) + (userStory.description.length > 80 ? '...' : ''));
      if (triggerDecision.shouldTrigger) {
        console.log('  Triggered pipeline:', triggerDecision.reasons.join(' | '));
      }
      if (!validationDecision.isValid) {
        console.log('  Validation failed:', validationDecision.errors.join(' | '));
      }
      if (shouldStartAutomation) {
        console.log('  Automation start: yes');
      } else {
        console.log('  Automation start: no');
      }
      console.log('');

      if (!validationDecision.isValid) {
        const validationFailure = classifyTicketValidationFailure(userStory, validationDecision.errors);
        console.log('[Jira webhook] Rejected ticket:', userStory.key || '(no-key)', '| Category:', validationFailure.category);
        if (validationFailure.missingFields.length > 0) {
          console.log('  Missing fields:', validationFailure.missingFields.join(', '));
        }

        sendJson(
          res,
          200,
          {
            received: true,
            rejected: true,
            reason: 'Ticket validation failed',
            errorType: validationFailure.category,
            event,
            issueKey: userStory.key,
            payloadTicket,
            userStory,
            task: taskObject,
            triggerReasons: triggerDecision.reasons,
            validation: validationDecision,
            validationFailure,
            automationStarted: false,
          },
          {
            outcome: 'rejected_validation_failed',
            event,
            issueKey: userStory.key,
            llmResponse: buildLlmResponse({
              outcome: 'rejected_validation_failed',
              event,
              issueKey: userStory.key,
              payloadTicket,
              userStory,
              task: taskObject,
              triggerDecision,
              validationDecision,
              automationStarted: false,
              validationFailure,
            }),
          }
        );
        return;
      }

      sendJson(
        res,
        200,
        {
          received: true,
          event,
          payloadTicket,
          userStory,
          task: taskObject,
          issueKey: userStory.key,
          triggered: triggerDecision.shouldTrigger,
          triggerReasons: triggerDecision.reasons,
          validation: validationDecision,
          automationStarted: shouldStartAutomation,
        },
        {
          outcome: 'processed_success',
          event,
          issueKey: userStory.key,
          llmResponse: buildLlmResponse({
            outcome: 'processed_success',
            event,
            issueKey: userStory.key,
            payloadTicket,
            userStory,
            task: taskObject,
            triggerDecision,
            validationDecision,
            automationStarted: shouldStartAutomation,
            validationFailure: null,
          }),
        }
      );

      // Run downstream worker (e.g. GitHub clone) after response is sent — non-blocking
      if (shouldStartAutomation && typeof onTicketReceived === 'function') {
        setImmediate(() => {
          Promise.resolve(onTicketReceived(userStory, event, triggerDecision, validationDecision, taskObject)).catch((err) => {
            console.error('[Jira webhook] onTicketReceived error:', err?.message || err);
          });
        });
      }
    }
  );

  return router;
}
