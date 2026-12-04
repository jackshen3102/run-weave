import type { DailyAiAnalysisSnapshot } from "@runweave/shared/daily-overview";

// Scheduled run summaries are historical evidence. Project them for this
// dashboard without modifying the scheduler's original record.
export class DailyReportingScope {
  private readonly aliases: RegExp[];

  constructor(aliases: string[]) {
    this.aliases = aliases.map(name => name.trim()).filter(Boolean).map(name => {
      const literal = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const start = /^[a-z0-9]/i.test(name) ? "(?<![a-z0-9])" : "";
      const end = /[a-z0-9]$/i.test(name) ? "(?![a-z0-9])" : "";
      return new RegExp(start + literal + end, "iu");
    });
  }

  mentionsRetiredSource(text: string): boolean {
    return this.aliases.some(alias => alias.test(text));
  }

  summary(text: string | null): string | null {
    if (!text || !this.mentionsRetiredSource(text)) return text;
    const retained = text.split(/(?<=[。！？\n])/u)
      .filter(sentence => !this.mentionsRetiredSource(sentence))
      .join("").trim();
    return retained || null;
  }

  snapshot(value: DailyAiAnalysisSnapshot): DailyAiAnalysisSnapshot {
    if (!this.aliases.length) return value;
    const anomalies = value.anomalies.filter(item =>
      ![item.id, item.title, item.summary, item.baselineEvidence].some(text => this.mentionsRetiredSource(text)),
    );
    if (anomalies.length === value.anomalies.length && !this.mentionsRetiredSource(value.headline ?? "")) return value;
    return {
      ...value, anomalies,
      verdict: anomalies.length ? "anomalies_detected" : "healthy",
      headline: anomalies.map(item => item.title).join("；") || "当前监测范围内未发现 AI 数据异常。",
    };
  }
}
