import type {
  AggregateMergeInput,
  AnalysisCategory,
  BatchSummary,
  MemoryInput,
  TaxonomyRuleDefinition,
} from '@mem9/contracts';
import { RE2 } from 're2-wasm';

import { sha256Hex } from './hash';
import {
  compareCategoryPriority,
  deriveTaxonomyCategories,
  inferFallbackCategory,
  selectDefaultCategory,
} from './taxonomy-categories';

export interface NormalizedMemory {
  id: string;
  content: string;
  normalizedContent: string;
  contentHash: string;
  createdAt: Date;
  metadata: Record<string, unknown>;
}

export interface AnalyzedMemory extends NormalizedMemory {
  category: AnalysisCategory;
  confidence: number;
  tags: string[];
}

const facetStopWords = new Set([
  'a',
  'am',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'been',
  'being',
  'but',
  'by',
  'can',
  'could',
  'did',
  'do',
  'does',
  'done',
  'for',
  'from',
  'had',
  'has',
  'have',
  'he',
  'her',
  'hers',
  'herself',
  'him',
  'himself',
  'his',
  'i',
  'if',
  'in',
  'into',
  'is',
  'it',
  'its',
  'itself',
  'may',
  'me',
  'might',
  'mine',
  'my',
  'myself',
  'of',
  'on',
  'or',
  'our',
  'ours',
  'ourselves',
  'shall',
  'she',
  'should',
  'so',
  'than',
  'that',
  'the',
  'their',
  'theirs',
  'them',
  'themselves',
  'then',
  'there',
  'these',
  'they',
  'this',
  'those',
  'to',
  'too',
  'us',
  'very',
  'was',
  'we',
  'were',
  'what',
  'when',
  'where',
  'which',
  'who',
  'whom',
  'why',
  'will',
  'with',
  'would',
  'you',
  'your',
  'yours',
  'yourself',
  'yourselves',
  '的',
  '了',
  '和',
  '是',
  '在',
  '我',
  '也',
  '一个',
  '一些',
  '一样',
  '一直',
  '一下',
  '一种',
  '一般',
  '不是',
  '不会',
  '不能',
  '不用',
  '不过',
  '他们',
  '她们',
  '它们',
  '你们',
  '我们',
  '你',
  '你的',
  '你们的',
  '他',
  '他的',
  '他们的',
  '她',
  '她的',
  '她们的',
  '它',
  '它的',
  '我的',
  '我们的',
  '自己',
  '以及',
  '因为',
  '所以',
  '如果',
  '但是',
  '并且',
  '而且',
  '或者',
  '然后',
  '还有',
  '已经',
  '还是',
  '可以',
  '可能',
  '没有',
  '就是',
  '其实',
  '比较',
  '非常',
  '特别',
  '这样',
  '那样',
  '这个',
  '那个',
  '这些',
  '那些',
  '这里',
  '那里',
  '什么',
  '的话',
  '时候',
]);

function normalizeFacetToken(token: string): string {
  return token.trim().toLowerCase();
}

export function isMeaningfulFacetToken(token: string): boolean {
  const normalizedToken = normalizeFacetToken(token);

  return normalizedToken.length > 1 && /[\p{L}\p{N}]/u.test(normalizedToken) && !facetStopWords.has(normalizedToken);
}

function getNodeJieba():
  | {
      cut(text: string): string[];
    }
  | undefined {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
    return require('nodejieba') as { cut(text: string): string[] };
  } catch {
    return undefined;
  }
}

function tokenize(text: string, lang: string): string[] {
  const jieba = getNodeJieba();

  if (jieba !== undefined && lang.toLowerCase().startsWith('zh')) {
    return jieba.cut(text).map((token) => token.trim()).filter(Boolean);
  }

  const segmenter = new Intl.Segmenter(lang, { granularity: 'word' });
  return Array.from(segmenter.segment(text))
    .map((part) => part.segment.trim())
    .filter((part) => part.length > 1 && /[\p{L}\p{N}]/u.test(part));
}

export function normalizeMemoryContent(content: string): string {
  if (typeof content !== 'string') {
    throw new TypeError('Memory content must be a string');
  }
  return content.replace(/\s+/g, ' ').trim().toLowerCase();
}

export function normalizeMemory(memory: MemoryInput): NormalizedMemory {
  // Keep complete historical content for classification and deduplication.
  // Upload size limits belong at the batch boundary, not in shared normalization.
  const normalizedContent = normalizeMemoryContent(memory.content);

  return {
    id: memory.id,
    content: memory.content,
    normalizedContent,
    contentHash: sha256Hex(normalizedContent),
    createdAt: new Date(memory.createdAt),
    metadata: memory.metadata ?? {},
  };
}

const regexCache = new Map<string, RE2>();
function safeRegex(pattern: string): RE2 {
  const existing = regexCache.get(pattern);
  if (existing) return existing;
  // No fallback to RegExp for unsupported syntax.
  const compiled = new RE2(pattern, 'iu');
  if (regexCache.size >= 512) {
    const oldest = regexCache.entries().next().value;
    if (oldest) {
      regexCache.delete(oldest[0]);
      oldest[1].dispose();
    }
  }
  regexCache.set(pattern, compiled);
  return compiled;
}

function matchesRule(content: string, rule: TaxonomyRuleDefinition): boolean {
  switch (rule.matchType) {
    case 'keyword':
      return content.includes(rule.pattern.toLowerCase());
    case 'phrase':
      return content.includes(rule.pattern.toLowerCase());
    case 'regex':
      return safeRegex(rule.pattern).test(content);
    default:
      return false;
  }
}

export function classifyMemory(
  memory: NormalizedMemory,
  rules: TaxonomyRuleDefinition[],
  lang: string,
): AnalyzedMemory {
  const categories = deriveTaxonomyCategories(rules);
  const tokens = tokenize(memory.content, lang).map(normalizeFacetToken).filter(isMeaningfulFacetToken);
  const tagCounts = new Map<string, number>();

  for (const token of tokens) {
    tagCounts.set(token, (tagCounts.get(token) ?? 0) + 1);
  }

  const matchingRules = rules
    .filter((rule) => rule.enabled)
    .filter((rule) => matchesRule(memory.normalizedContent, rule));

  const categoryScores = new Map<AnalysisCategory, number>();

  for (const category of categories) {
    categoryScores.set(category, 0);
  }

  for (const rule of matchingRules) {
    categoryScores.set(rule.category, (categoryScores.get(rule.category) ?? 0) + rule.weight);
  }

  const sortedCategories = [...categoryScores.entries()].sort(
    (left, right) => right[1] - left[1] || compareCategoryPriority(left[0], right[0]),
  );
  const fallbackCategory = selectDefaultCategory(categories);
  const [topCategory, topScore] = sortedCategories[0] ?? [fallbackCategory, 0];
  const category = topScore > 0 ? topCategory : inferFallbackCategory(tokens, categories);
  const totalScore = sortedCategories.reduce((sum, [, score]) => sum + score, 0);
  const confidence = totalScore > 0 ? Number((topScore / totalScore).toFixed(2)) : 0.35;
  const tags = [...tagCounts.entries()]
    .sort((left, right) => right[1] - left[1])
    .slice(0, 5)
    .map(([tag]) => tag);

  return {
    ...memory,
    category,
    confidence,
    tags,
  };
}

export function analyzeBatch(input: {
  batchIndex: number;
  memories: NormalizedMemory[];
  rules: TaxonomyRuleDefinition[];
  lang: string;
}): AggregateMergeInput {
  const categories = deriveTaxonomyCategories(input.rules);
  const categoryCounts = Object.fromEntries(categories.map((category) => [category, 0])) satisfies Record<string, number>;
  const tagCounts: Record<string, number> = Object.create(null) as Record<string, number>;
  const topicCounts: Record<string, number> = Object.create(null) as Record<string, number>;
  const analyzedMemories = input.memories.map((memory) => classifyMemory(memory, input.rules, input.lang));

  for (const memory of analyzedMemories) {
    categoryCounts[memory.category] = (categoryCounts[memory.category] ?? 0) + 1;

    for (const tag of memory.tags) {
      tagCounts[tag] = (tagCounts[tag] ?? 0) + 1;
      topicCounts[tag] = (topicCounts[tag] ?? 0) + 1;
    }
  }

  const topCategories = Object.entries(categoryCounts)
    .map(([category, count]) => ({
      category,
      count,
      confidence: analyzedMemories.length === 0 ? 0 : Number((count / analyzedMemories.length).toFixed(2)),
    }))
    .sort((left, right) => right.count - left.count || compareCategoryPriority(left.category, right.category))
    .slice(0, 3);

  const topTags = Object.entries(tagCounts)
    .sort((left, right) => right[1] - left[1])
    .slice(0, 5)
    .map(([tag]) => tag);

  const summarySnapshot = topCategories
    .filter((card) => card.count > 0)
    .map((card) => `${card.category}:${card.count}`);

  const batchResult: BatchSummary = {
    batchIndex: input.batchIndex,
    status: 'SUCCEEDED',
    memoryCount: input.memories.length,
    processedMemories: input.memories.length,
    topCategories,
    topTags,
  };

  return {
    batchIndex: input.batchIndex,
    expectedTotalBatches: 0,
    processedMemories: input.memories.length,
    categoryCounts,
    tagCounts,
    topicCounts,
    summarySnapshot,
    batchResult,
  };
}

export function canonicalizeBatchPayload(memoryCount: number, memories: MemoryInput[]): string {
  const canonicalMemories = memories.map((memory) => ({
    id: memory.id,
    content: memory.content,
    createdAt: memory.createdAt,
    metadata: memory.metadata ?? {},
  }));

  return JSON.stringify({
    memoryCount,
    memories: canonicalMemories,
  });
}
