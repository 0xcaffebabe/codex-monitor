import { readFileSync, statSync } from 'node:fs';
import { z } from 'zod';
import type { Tokens } from './usage-parser.js';

const rate = z.number().finite().min(0);
const rates = z.object({
  input: rate,
  cachedInput: rate,
  cacheWrite: rate.default(0),
  output: rate,
});
const schema = z.object({
  currency: z.literal('USD'),
  note: z.string().optional(),
  models: z.record(
    z.string(),
    rates.extend({
      cacheWriteAsInput: z.boolean().optional(),
      longContext: rates.extend({ aboveInputTokens: z.number().int().positive() }).optional(),
    }),
  ),
  aliases: z.record(z.string(), z.string()).default({}),
});
export class PricingCatalog {
  private catalog?: z.infer<typeof schema>;
  private version = '';
  warning = '';
  constructor(public file: string) {}
  get revision() {
    return `${this.version}:${this.warning}`;
  }
  reload() {
    try {
      const stat = statSync(this.file),
        version = `${stat.mtimeMs}:${stat.size}`;
      if (version === this.version) return;
      const next = schema.parse(JSON.parse(readFileSync(this.file, 'utf8')));
      this.catalog = next;
      this.version = version;
      this.warning = '';
    } catch {
      this.warning = this.catalog
        ? '价格配置无效，暂时沿用上次有效价格。'
        : '价格配置不可用，成本暂无法计算。';
    }
  }
  cost(model: string, usage: Tokens, isPerRequest = true): number | null {
    const models = this.catalog?.models,
      aliases = this.catalog?.aliases;
    if (!models) return null;
    const normalized = model
      .trim()
      .replace(/^(?:openai|azure)\//, '')
      .replace(/-(?:minimal|low|medium|high|xhigh|max|ultra)$/, '');
    const alias =
      aliases &&
      (Object.hasOwn(aliases, model)
        ? aliases[model]
        : Object.hasOwn(aliases, normalized)
          ? aliases[normalized]
          : undefined);
    const key = alias ?? (Object.hasOwn(models, model) ? model : normalized);
    const base = Object.hasOwn(models, key) ? models[key] : undefined;
    if (!base) return null;
    const long = base.longContext;
    const useLong = long && usage.input > long.aboveInputTokens;
    if (useLong && !isPerRequest) return null;
    const prices = useLong ? long : base;
    const writeRate = base.cacheWriteAsInput ? prices.input : prices.cacheWrite;
    return (
      ((usage.input - usage.cached - usage.cacheWrite) * prices.input +
        usage.cached * prices.cachedInput +
        usage.cacheWrite * writeRate +
        usage.output * prices.output) /
      1000000
    );
  }
}
