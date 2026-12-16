import { cleanAbandonedJobs, markJobOwner } from './temporary';
import type { WorkHistoryService } from '../work-history/work-history-service';
import { collectAgentEvidence } from './agent-evidence';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { configuration, configurationPath, settingText } from '@runweave/config-node';
import type { AnalysisClaim, AnalysisReceipt, AnalysisResult, AnalysisStatus } from '@runweave/shared/screen-recording';
import { readConfigurationPath } from '@runweave/shared/configuration';
import { AnalysisCollector } from './collector';
import { ScreenRecordingFailure } from '../screen-recording/client';
import { AnalysisProvider } from './provider';
import { AnalysisResultCache } from './result-cache';
import { representativeFrames, idleObservation } from './batching';
import { logger } from '../logging';

export function dailyAnalysisCutoff(now: number): number {
  const local = new Date(now + 8*3600000);
  const slot = Date.UTC(local.getUTCFullYear(),local.getUTCMonth(),local.getUTCDate() - Number(local.getUTCHours() < 1)) - 8*3600000;
  return slot - 1;
}

export class ScreenRecordingAnalysisRuntime {
  private readonly workerID = randomUUID();
  private readonly collector = new AnalysisCollector();
  private timer?: ReturnType<typeof setTimeout>;
  private active?: Promise<void>;
  private controller?: AbortController;
  private completedWindow?: { deviceID: string; throughMs: number };
  private unregisterConfiguration?: () => void;
  private closed = false;
  private tickStage = 'cleanup';
  private lastStatusFailureCode?: string;
  private statusBackoffMs = 60_000;
  constructor(private readonly history: WorkHistoryService) {}
  start(): void {
    if (process.platform !== 'darwin') return;
    this.unregisterConfiguration = configuration().register('screenRecording.analysis', snapshot => {
      this.completedWindow = undefined;
      this.lastStatusFailureCode = undefined;
      this.statusBackoffMs = 60_000;
      if (readConfigurationPath(snapshot.value, 'screenRecording.analysis.enabled') !== true) this.controller?.abort();
    });
    this.schedule(0);
  }
  private schedule(delay: number): void {
    if (this.closed) return;
    this.timer = setTimeout(() => {
      let nextDelay = 60_000;
      this.active = this.tick().catch(error => {
        const code = error instanceof Error && /^[A-Z_]{1,80}$/.test(error.message) ? error.message : 'ANALYSIS_UNAVAILABLE';
        if (this.tickStage === 'analysis_status') {
          if (code === 'NOT_RUNNING') {
            nextDelay = this.statusBackoffMs;
            this.statusBackoffMs = Math.min(this.statusBackoffMs * 2, 10 * 60_000);
            if (this.lastStatusFailureCode === code) return;
            this.lastStatusFailureCode = code;
            logger.debug('screen-analysis.tick.not-running', { code, stage: this.tickStage, nextDelayMs: nextDelay });
            return;
          }
          if (this.lastStatusFailureCode === code) return;
          this.lastStatusFailureCode = code;
        } else {
          this.lastStatusFailureCode = undefined;
        }
        logger.warn('screen-analysis.tick.failed', { code,stage: this.tickStage });
      }).finally(() => { this.active = undefined; this.schedule(nextDelay); });
    },delay); this.timer.unref();
  }
  private async readStatus(signal?: AbortSignal): Promise<AnalysisStatus> {
    this.tickStage = 'analysis_status';
    try {
      return await this.collector.request<AnalysisStatus>('analysisStatus', {}, signal);
    } catch (error) {
      // Only replay the read, never the claim or other writes in this tick.
      if (!(error instanceof ScreenRecordingFailure) || error.code !== 'TIMEOUT' || !error.retryable ||
          this.closed || signal?.aborted || settingText('screenRecording.analysis.enabled') !== 'true') throw error;
      return this.collector.request<AnalysisStatus>('analysisStatus', {}, signal);
    }
  }
  private async tick(): Promise<void> {
    this.tickStage = 'cleanup';
    await cleanAbandonedJobs(configurationPath("storage.screenAnalysisDirectory","screen-analysis"));
    this.tickStage = 'configuration';
    if (settingText('screenRecording.analysis.enabled') !== 'true' || this.closed) return;
    const deviceID = settingText('screenRecording.analysis.deviceID')?.trim();
    const effectiveFrom = Date.parse(settingText('screenRecording.analysis.effectiveFrom') ?? '');
    const model = settingText('screenRecording.analysis.model')?.trim();
    const effort = settingText('screenRecording.analysis.effort')?.trim();
    if (!deviceID || !Number.isFinite(effectiveFrom) || effectiveFrom > Date.now() || !model || !effort || !['low','medium','high','xhigh','max','ultra'].includes(effort)) return;
    // The latest 01:00 Asia/Shanghai slot processes only its preceding days.
    // The owner persists completion, so restarting cannot start another round.
    const throughMs = dailyAnalysisCutoff(Date.now());
    if (effectiveFrom > throughMs) return;
    // After the collector confirms completion, wait for the next window
    // without making the same status request on every maintenance tick.
    if (this.completedWindow?.deviceID === deviceID && this.completedWindow.throughMs === throughMs) return;
    const status = await this.readStatus();
    if (this.closed || settingText('screenRecording.analysis.enabled') !== 'true') return;
    if (status.deviceID !== deviceID) throw new Error('DEVICE_MISMATCH');
    if (status.dailyScheduleVersion !== 1) throw new Error('UPDATE_REQUIRED');
    this.lastStatusFailureCode = undefined;
    this.statusBackoffMs = 60_000;
    if ((status.lastDailyRunThroughMs ?? 0) >= throughMs) {
      this.completedWindow = { deviceID, throughMs };
      return;
    }
    const provider = new AnalysisProvider({ binary: settingText('agents.codex.binary')?.trim() || 'codex',model,effort });
    const started = Date.now();
    this.controller = new AbortController();
    const signal = this.controller.signal;
    try {
      this.tickStage = 'agent_evidence';
      await collectAgentEvidence(this.history,this.collector,deviceID,effectiveFrom,signal).catch(() => { logger.warn("screen-analysis.agent-source.unavailable",{}); });
      for (let count = 0; count < 4 && Date.now()-started < 600000 && !signal.aborted; count++) {
        this.tickStage = 'claim';
        const claim = await this.collector.request<AnalysisClaim | null>('claimAnalysis',{ workerID: this.workerID,expectedDeviceID: deviceID,effectiveFrom,throughMs },signal);
        if (!claim) {
          const current = await this.readStatus(signal);
          if (current.windowThroughMs === throughMs && current.windowDrained) {
            this.tickStage = 'complete_day';
            await this.collector.request('completeAnalysisDay',{ expectedDeviceID: deviceID,throughMs },signal);
            this.completedWindow = { deviceID, throughMs };
            logger.info('screen-analysis.daily.completed',{ throughMs });
          }
          break;
        }
        this.tickStage = 'execute';
        await this.execute(claim,provider,signal);
      }
    } finally { this.controller = undefined; }
  }
  private async execute(claim: AnalysisClaim, provider: AnalysisProvider, parent: AbortSignal): Promise<void> {
    const identity = { batchID: claim.manifest.batchID,workerID: this.workerID,generation: claim.generation };
    const controller = new AbortController(); const abort = () => controller.abort(); parent.addEventListener('abort',abort,{ once: true });
    if (parent.aborted) abort();
    const signal = controller.signal;
    let renewing = false;
    const renew = setInterval(() => {
      if (renewing || signal.aborted) return; renewing = true;
      void this.collector.request('renewAnalysis',identity,signal).catch(abort).finally(() => { renewing = false; });
    },30000);
    const expiry = Math.min(...claim.manifest.captures.map(frame => frame.availableUntilMs));
    const expiryTimer = setTimeout(abort,Math.max(0,Math.min(120000,expiry-Date.now())));
    let directory: string | undefined;
    const started = Date.now(); let imageBytes = 0; let frameCount = 0; let resultReused = false;
    try {
      const idle = idleObservation(claim.manifest);
      const skipModel = idle !== undefined;
      let result: AnalysisResult;
      if (skipModel) result = { cards: [],observation: idle };
      else {
        const root = configurationPath('storage.screenAnalysisDirectory','screen-analysis');
        await mkdir(root,{ recursive: true,mode: 0o700 });
        directory = await mkdtemp(path.join(root,`job-${this.workerID}-`));
        await markJobOwner(directory,process.pid);
        const cache = await AnalysisResultCache.prepare(root,provider.config,claim.manifest);
        const cached = await cache?.read();
        if (cached) { result = cached; resultReused = true; }
        else {
          const images: string[] = [];
          for (const frame of representativeFrames(claim.manifest)) {
            if (signal.aborted || frame.availableUntilMs <= Date.now()) throw new Error('SOURCE_EXPIRED');
            const bytes = await this.collector.image(claim,frame.id,signal); imageBytes += bytes.length;
            if (imageBytes > 128*1024*1024) throw new Error("IMAGE_BUDGET");
            const file = path.join(directory,`${images.length}.jpg`); await writeFile(file,bytes,{ mode: 0o600 }); images.push(file);
          }
          frameCount = images.length;
          result = await provider.run(claim.manifest,images,directory,signal);
          await cache?.write(result);
        }
      }
      if (signal.aborted) throw new Error('CANCELLED');
      const operationID = `${identity.batchID}:${identity.generation}`;
      const input = { ...identity,operationID,inputHash: claim.manifest.inputHash,result };
      try { await this.collector.request<AnalysisReceipt>('commitAnalysis',input,signal); }
      catch (error) {
        // Resolve an unknown commit outcome with the same operation identity.
        const receipt = await this.collector.request<AnalysisReceipt | null>('analysisReceipt',{ operationID },signal);
        if (!receipt) throw error;
      }
      logger.info('screen-analysis.batch.completed',{ frames: frameCount,imageBytes,textBytes: Buffer.byteLength(JSON.stringify(claim.manifest)),modelCalls: skipModel || resultReused ? 0 : 1,resultReused,usage: skipModel || resultReused ? null : provider.usage ?? null,elapsedMs: Date.now()-started,attempt: claim.attempt });
    } catch (error) {
      const code = error instanceof Error && /^[A-Z_]{1,80}$/.test(error.message) ? error.message : 'ANALYSIS_FAILED';
      await this.collector.request('failAnalysis',{ ...identity,code }).catch(() => {});
      logger.warn('screen-analysis.batch.failed',{ batchID: claim.manifest.batchID, code, attempt: claim.attempt });
    } finally {
      clearInterval(renew); clearTimeout(expiryTimer); parent.removeEventListener('abort',abort);
      // Provider.run resolves/rejects only after its child has exited.
      if (directory) await rm(directory,{ recursive: true,force: true });
    }
  }
  async dispose(): Promise<void> {
    this.closed = true; clearTimeout(this.timer); this.controller?.abort();
    await this.active; this.collector.dispose(); this.unregisterConfiguration?.();
  }
}
