import type { TaxonomyRuleDefinition } from '@mem9/contracts';

import {
  analyzeBatch,
  canonicalizeBatchPayload,
  classifyMemory,
  isMeaningfulFacetToken,
  normalizeMemory,
} from './analysis-pipeline';
import { sha256Hex } from './hash';

const rules: TaxonomyRuleDefinition[] = [
  {
    id: 'tr_1',
    version: 'v1',
    category: 'identity',
    label: 'Profession',
    lang: 'zh-CN',
    matchType: 'keyword',
    pattern: 'engineer',
    weight: 5,
    enabled: true,
  },
  {
    id: 'tr_2',
    version: 'v1',
    category: 'emotion',
    label: 'Happiness',
    lang: 'zh-CN',
    matchType: 'keyword',
    pattern: '开心',
    weight: 4,
    enabled: true,
  },
];

const v3Rules: TaxonomyRuleDefinition[] = [
  {
    id: 'v3_policy_1',
    version: 'v3',
    category: 'policy',
    label: 'Policy',
    lang: 'en-US',
    matchType: 'phrase',
    pattern: 'if no changes',
    weight: 7,
    enabled: true,
  },
  {
    id: 'v3_project_1',
    version: 'v3',
    category: 'project',
    label: 'Project',
    lang: 'en-US',
    matchType: 'keyword',
    pattern: 'openclaw',
    weight: 5,
    enabled: true,
  },
  {
    id: 'v3_debugging_1',
    version: 'v3',
    category: 'debugging',
    label: 'Debugging',
    lang: 'en-US',
    matchType: 'keyword',
    pattern: 'debug',
    weight: 5,
    enabled: true,
  },
  {
    id: 'v3_system_config_1',
    version: 'v3',
    category: 'system_config',
    label: 'System config',
    lang: 'en-US',
    matchType: 'keyword',
    pattern: 'config',
    weight: 5,
    enabled: true,
  },
  {
    id: 'v3_status_metric_1',
    version: 'v3',
    category: 'status_metric',
    label: 'Status',
    lang: 'en-US',
    matchType: 'keyword',
    pattern: 'result',
    weight: 5,
    enabled: true,
  },
];

describe('analysis pipeline', () => {
  it('classifies memories by taxonomy rules', () => {
    const memory = normalizeMemory({
      id: 'm1',
      content: 'I am an engineer building agents',
      createdAt: '2026-03-01T00:00:00.000Z',
      metadata: {},
    });

    const analyzed = classifyMemory(memory, rules, 'en-US');

    expect(analyzed.category).toBe('identity');
    expect(analyzed.tags).toContain('engineer');
  });

  it('builds aggregate counts for a batch', () => {
    const result = analyzeBatch({
      batchIndex: 1,
      lang: 'zh-CN',
      rules,
      memories: [
        normalizeMemory({
          id: 'm1',
          content: '今天很开心',
          createdAt: '2026-03-01T00:00:00.000Z',
          metadata: {},
        }),
      ],
    });

    expect(result.categoryCounts.emotion).toBe(1);
    expect(result.batchResult.topCategories[0]?.category).toBe('emotion');
  });

  it('uses v3 category priority when multiple rule groups match', () => {
    const memory = normalizeMemory({
      id: 'm3',
      content: 'OpenClaw config update: if no changes, exit',
      createdAt: '2026-03-01T00:00:00.000Z',
      metadata: {},
    });

    const analyzed = classifyMemory(memory, v3Rules, 'en-US');

    expect(analyzed.category).toBe('policy');
  });

  it('initializes aggregate counts from dynamic v3 categories', () => {
    const result = analyzeBatch({
      batchIndex: 1,
      lang: 'en-US',
      rules: v3Rules,
      memories: [
        normalizeMemory({
          id: 'm4',
          content: 'OpenClaw result: no changes',
          createdAt: '2026-03-01T00:00:00.000Z',
          metadata: {},
        }),
      ],
    });

    expect(Object.keys(result.categoryCounts)).toEqual(
      expect.arrayContaining(['policy', 'project', 'debugging', 'system_config', 'status_metric']),
    );
    expect(result.categoryCounts.status_metric).toBe(1);
    expect(result.batchResult.topCategories[0]?.category).toBe('status_metric');
  });

  it('creates deterministic batch hashes', () => {
    const payload = canonicalizeBatchPayload(1, [
      {
        id: 'm1',
        content: 'abc',
        createdAt: '2026-03-01T00:00:00.000Z',
        metadata: {},
      },
    ]);

    expect(sha256Hex(payload)).toBe(sha256Hex(payload));
  });

  it('filters high-frequency English stopwords from facet tags', () => {
    const memory = normalizeMemory({
      id: 'm2',
      content: 'It is for your my his agent memory roadmap',
      createdAt: '2026-03-01T00:00:00.000Z',
      metadata: {},
    });

    const analyzed = classifyMemory(memory, rules, 'en-US');

    expect(analyzed.tags).toEqual(expect.arrayContaining(['agent', 'memory', 'roadmap']));
    expect(analyzed.tags).not.toEqual(expect.arrayContaining(['it', 'is', 'for', 'your', 'my', 'his']));
  });

  it('retains meaningful tokens after stricter facet filtering', () => {
    expect(isMeaningfulFacetToken('agent')).toBe(true);
    expect(isMeaningfulFacetToken('search')).toBe(true);
    expect(isMeaningfulFacetToken(' is ')).toBe(false);
    expect(isMeaningfulFacetToken('Your')).toBe(false);
  });

  it('keeps mixed Chinese and English facet filtering stable', () => {
    const filteredTokens = [' 我的 ', 'AI', 'agent', '记忆', '系统', '稳定', 'Your']
      .filter(isMeaningfulFacetToken)
      .map((token) => token.trim().toLowerCase());

    expect(filteredTokens).toEqual(['ai', 'agent', '记忆', '系统', '稳定']);
  });
});

describe('taxonomy ReDoS protection', () => {
  it('releases evicted native regex objects when rule sets change repeatedly', () => {
    const memory = normalizeMemory({
      id: 'cache-churn',
      content: 'cache_1',
      metadata: {},
      createdAt: '2026-01-01T00:00:00Z',
    });

    for (let index = 0; index < 20000; index += 1) {
      classifyMemory(memory, [{
        ...rules[0]!,
        matchType: 'regex',
        pattern: `cache_${index % 513}$`,
      }], 'en-US');
    }
    expect(classifyMemory(memory, [{ ...rules[0]!, matchType: 'regex', pattern: 'cache_1$' }], 'en-US').confidence).toBe(1);
  }, 15000);

  it.each(['constructor', '__proto__'])('counts prototype-like facet %s as numeric data', (tag) => {
    const result = analyzeBatch({
      batchIndex: 1,
      lang: 'en-US',
      rules,
      memories: [1, 2].map((id) => normalizeMemory({
        id: String(id), content: tag, metadata: {}, createdAt: '2026-01-01T00:00:00Z',
      })),
    });
    for (const counts of [result.tagCounts, result.topicCounts]) {
      expect(Object.hasOwn(counts, tag)).toBe(true);
      expect(counts[tag]).toBe(2);
      const serializedCounts = JSON.parse(JSON.stringify(counts)) as Record<string, number>;
      expect(serializedCounts[tag]).toBe(2);
      expect(Object.values(counts).every(Number.isFinite)).toBe(true);
    }
    expect(result.batchResult.topTags).toContain(tag);
  });

  it('preserves long content and includes its tail in deduplication and classification', () => {
    const prefix = 'Historical context '.repeat(1000);
    const memory = normalizeMemory({
      id: 'large',
      content: `${prefix}\nEngineer`,
      metadata: {},
      createdAt: '2026-01-01T00:00:00Z',
    });
    const otherMemory = normalizeMemory({
      ...memory,
      content: `${prefix}\nDesigner`,
      createdAt: memory.createdAt.toISOString(),
    });

    expect(memory.content).toBe(`${prefix}\nEngineer`);
    expect(memory.normalizedContent).toBe(`${prefix.toLowerCase()}engineer`);
    expect(memory.contentHash).toBe(sha256Hex(memory.normalizedContent));
    expect(memory.contentHash).not.toBe(otherMemory.contentHash);
    expect(classifyMemory(memory, [{
      ...rules[0]!,
      matchType: 'regex',
      pattern: 'engineer$',
    }], 'en-US').confidence).toBe(1);
  });
  it('handles nested-quantifier and repeated-prefix non-matches without backtracking', () => {
    const start = Date.now();
    for (const [pattern, content] of [['(a+)+$', `${'a'.repeat(22000)}!`], ['比较.*方案', '比较'.repeat(11000)]]) {
      const memory = normalizeMemory({ id: 'adversarial', content: content!, metadata: {}, createdAt: '2026-01-01T00:00:00Z' });
      expect(() => classifyMemory(memory, [{ ...rules[0]!, matchType: 'regex', pattern: pattern! }], 'zh-CN')).not.toThrow();
    }
    expect(Date.now() - start).toBeLessThan(2000);
  });
});
