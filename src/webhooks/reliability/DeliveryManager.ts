/**
 * Delivery manager ensuring reliable event delivery with various guarantees
 */

import winston from 'winston';
import { EventEmitter } from 'events';
import { Queue, Worker, Job } from 'bullmq';
import type { JobsOptions } from 'bullmq';
import { randomUUID } from 'crypto';
import Redis from 'ioredis';
import {
  WebhookEvent,
  WebhookHandler,
  WebhookHandlerResult,
  DeliveryOptions,
  RetryPolicy,
} from '../types/WebhookTypes';

export interface DeliveryManagerConfig {
  redis: {
    host: string;
    port: number;
    password?: string;
    db?: number;
  };
  defaultDeliveryOptions: DeliveryOptions;
  queuePrefix: string;
  enableMetrics: boolean;
  cleanupInterval: number; // milliseconds
  maxJobAge: number; // milliseconds
}

export interface DeliveryMetrics {
  totalJobs: number;
  completedJobs: number;
  failedJobs: number;
  retryingJobs: number;
  deadLetterJobs: number;
  averageProcessingTime: number;
  lastProcessedAt?: Date;
}

export interface DeliveryJob {
  id: string;
  event: WebhookEvent;
  handler: WebhookHandler;
  options: DeliveryOptions;
  attempt: number;
  maxAttempts: number;
  createdAt: Date;
  scheduledAt?: Date;
  processedAt?: Date;
  completedAt?: Date;
  error?: string;
  result?: WebhookHandlerResult;
}

export class DeliveryManager extends EventEmitter {
  private config: DeliveryManagerConfig;
  private logger: winston.Logger;
  private redis!: Redis;
  private queueKeyPrefix = '';
  private mainQueue!: Queue<DeliveryJob>;
  private retryQueue!: Queue<DeliveryJob>;
  private deadLetterQueue!: Queue<DeliveryJob>;
  private mainWorker!: Worker<DeliveryJob>;
  private retryWorker!: Worker<DeliveryJob>;
  private deadLetterWorker!: Worker<DeliveryJob>;
  private metrics: DeliveryMetrics;
  private idempotencyCache: Map<string, boolean> = new Map();
  private cleanupTimer?: ReturnType<typeof setTimeout>;

  constructor(config: DeliveryManagerConfig, logger?: winston.Logger) {
    super();

    this.config = config;
    this.logger = logger || this.createDefaultLogger();
    this.metrics = this.initializeMetrics();

    this.setupRedis();
    this.setupQueues();
    this.setupCleanup();
  }

  private createDefaultLogger(): winston.Logger {
    return winston.createLogger({
      level: 'info',
      format: winston.format.combine(
        winston.format.timestamp(),
        winston.format.errors({ stack: true }),
        winston.format.json()
      ),
      defaultMeta: { service: 'delivery-manager' },
      transports: [
        new winston.transports.Console({
          format: winston.format.combine(
            winston.format.colorize(),
            winston.format.simple()
          ),
        }),
      ],
    });
  }

  private initializeMetrics(): DeliveryMetrics {
    return {
      totalJobs: 0,
      completedJobs: 0,
      failedJobs: 0,
      retryingJobs: 0,
      deadLetterJobs: 0,
      averageProcessingTime: 0,
    };
  }

  private setupRedis(): void {
    this.redis = new Redis({
      host: this.config.redis.host,
      port: this.config.redis.port,
      password: this.config.redis.password,
      db: this.config.redis.db || 0,
      maxRetriesPerRequest: 3,
      lazyConnect: true,
    });

    this.redis.on('error', error => {
      this.logger.error('Redis connection error', { error: error.message });
      this.emit('error', error);
    });

    this.redis.on('connect', () => {
      this.logger.info('Connected to Redis');
    });
  }

  private setupQueues(): void {
    const connection = {
      host: this.config.redis.host,
      port: this.config.redis.port,
      password: this.config.redis.password,
      db: this.config.redis.db || 0,
    };

    // BullMQ forbids ':' in queue names, but Bull accepted ':' inside
    // queuePrefix (e.g. 'tenant:acme'). Keep the colon-free names 'main',
    // 'retry' and 'dlq', and namespace them with the configurable prefix via
    // BullMQ's Redis key prefix.
    //
    // Bull stored keys as 'bull:<queueName>:...', i.e.
    // 'bull:<queuePrefix>:main|:retry|:dlq:...'. Prefixing the BullMQ keys
    // with 'bullmq:' keeps them out of that legacy 'bull:' key space: using
    // queuePrefix alone would let a deployment with queuePrefix 'bull:tenant'
    // open the legacy queues of a deployment with queuePrefix 'tenant' on a
    // shared Redis. Keys are 'bullmq:<queuePrefix>:<name>:...'.
    const prefix = `bullmq:${this.config.queuePrefix}`;
    this.queueKeyPrefix = prefix;

    // Main processing queue
    this.mainQueue = new Queue<DeliveryJob>('main', {
      connection,
      prefix,
      defaultJobOptions: {
        removeOnComplete: 100,
        removeOnFail: 50,
        attempts: 1, // Handled by our retry mechanism
      },
    });

    // Retry queue for failed jobs
    this.retryQueue = new Queue<DeliveryJob>('retry', {
      connection,
      prefix,
      defaultJobOptions: {
        removeOnComplete: 100,
        removeOnFail: 50,
        attempts: 1,
      },
    });

    // Dead letter queue for permanently failed jobs
    this.deadLetterQueue = new Queue<DeliveryJob>('dlq', {
      connection,
      prefix,
      defaultJobOptions: {
        removeOnComplete: 1000,
        removeOnFail: false,
      },
    });

    for (const queue of [
      this.mainQueue,
      this.retryQueue,
      this.deadLetterQueue,
    ]) {
      queue.on('error', error => {
        this.logger.error('Queue error', {
          queue: queue.name,
          error: error.message,
        });
      });
    }

    this.mainWorker = new Worker<DeliveryJob>(
      this.mainQueue.name,
      async job => this.processDelivery(job.data),
      { connection, prefix }
    );
    this.retryWorker = new Worker<DeliveryJob>(
      this.retryQueue.name,
      async job => this.processRetry(job.data),
      { connection, prefix }
    );
    this.deadLetterWorker = new Worker<DeliveryJob>(
      this.deadLetterQueue.name,
      async job => this.processManualIntervention(job.data),
      { connection, prefix }
    );

    this.setupWorkerEventHandlers();
  }

  private setupWorkerEventHandlers(): void {
    for (const worker of [
      this.mainWorker,
      this.retryWorker,
      this.deadLetterWorker,
    ]) {
      worker.on('error', error => {
        this.logger.error('Worker error', {
          queue: worker.name,
          error: error.message,
        });
      });
    }

    // Main queue events
    this.mainWorker.on('completed', job => {
      if (this.config.enableMetrics) {
        this.metrics.completedJobs++;
        this.updateAverageProcessingTime(
          Date.now() - new Date(job.data.createdAt).getTime()
        );
      }

      this.logger.debug('Job completed', {
        jobId: job.id,
        eventId: job.data.event.id,
        handlerName: job.data.handler.name,
      });

      this.emit('job:completed', job.data);
    });

    this.mainWorker.on('failed', (job, error) => {
      if (!job) return;
      if (this.config.enableMetrics) {
        this.metrics.failedJobs++;
      }

      this.logger.warn('Job failed', {
        jobId: job.id,
        eventId: job.data.event.id,
        handlerName: job.data.handler.name,
        error: error.message,
        attempt: job.data.attempt,
      });

      this.emit('job:failed', job.data, error);
    });

    // Similar event handlers for retry and dead letter queues
    this.retryWorker.on('completed', job => {
      this.emit('job:retry:completed', job.data);
    });

    this.retryWorker.on('failed', (job, error) => {
      if (!job) return;
      this.emit('job:retry:failed', job.data, error);
    });

    this.deadLetterWorker.on('completed', job => {
      this.emit('job:dlq:completed', job.data);
    });
  }

  private setupCleanup(): void {
    this.cleanupTimer = setInterval(() => {
      this.cleanup().catch(error => {
        this.logger.error('Cleanup error', { error: error.message });
      });
    }, this.config.cleanupInterval);
  }

  // Public delivery methods
  public async deliver(
    event: WebhookEvent,
    handler: WebhookHandler,
    options?: Partial<DeliveryOptions>
  ): Promise<string> {
    const deliveryOptions = {
      ...this.config.defaultDeliveryOptions,
      ...options,
    };

    // Create delivery job
    const job: DeliveryJob = {
      id: this.generateJobId(),
      event,
      handler,
      options: deliveryOptions,
      attempt: 1,
      maxAttempts: deliveryOptions.retryPolicy.maxAttempts,
      createdAt: new Date(),
    };

    // Check for exactly-once delivery
    if (deliveryOptions.mode === 'exactly_once') {
      const idempotencyKey = this.generateIdempotencyKey(event, handler);
      if (this.idempotencyCache.has(idempotencyKey)) {
        this.logger.debug('Duplicate delivery prevented', {
          eventId: event.id,
          handlerName: handler.name,
          idempotencyKey,
        });
        return job.id;
      }
      this.idempotencyCache.set(idempotencyKey, true);
    }

    // Add to queue
    await this.addWithBullPriority(
      this.mainQueue,
      'deliver',
      job,
      handler.priority,
      {
        delay: 0,
      }
    );

    if (this.config.enableMetrics) {
      this.metrics.totalJobs++;
    }

    this.logger.info('Delivery job queued', {
      jobId: job.id,
      eventId: event.id,
      handlerName: handler.name,
      deliveryMode: deliveryOptions.mode,
    });

    return job.id;
  }

  private async processDelivery(
    job: DeliveryJob
  ): Promise<WebhookHandlerResult> {
    const startTime = Date.now();
    job.processedAt = new Date();

    try {
      this.logger.debug('Processing delivery', {
        jobId: job.id,
        eventId: job.event.id,
        handlerName: job.handler.name,
        attempt: job.attempt,
      });

      // Execute handler with timeout
      const result = await this.executeWithTimeout(
        job.handler.handle(job.event),
        job.options.timeout || 30000
      );

      job.result = result;
      job.completedAt = new Date();

      if (result.success) {
        this.logger.debug('Delivery successful', {
          jobId: job.id,
          eventId: job.event.id,
          processingTime: Date.now() - startTime,
        });

        // Update metrics
        if (this.config.enableMetrics) {
          this.metrics.lastProcessedAt = new Date();
        }

        return result;
      } else {
        // Handler returned failure - decide on retry
        throw new Error(
          result.errors?.[0]?.message || 'Handler returned failure'
        );
      }
    } catch (error) {
      job.error = error instanceof Error ? error.message : String(error);

      this.logger.warn('Delivery failed', {
        jobId: job.id,
        eventId: job.event.id,
        error: job.error,
        attempt: job.attempt,
        processingTime: Date.now() - startTime,
      });

      // Handle retry logic
      await this.handleDeliveryFailure(job, error as Error);

      throw error;
    }
  }

  private async handleDeliveryFailure(
    job: DeliveryJob,
    error: Error
  ): Promise<void> {
    // Check if we should retry
    if (
      job.attempt < job.maxAttempts &&
      this.shouldRetry(error, job.options.retryPolicy)
    ) {
      await this.scheduleRetry(job, error);
    } else {
      // Send to dead letter queue
      await this.sendToDeadLetterQueue(job, error);
    }
  }

  private shouldRetry(error: Error, retryPolicy: RetryPolicy): boolean {
    // Check if error is retryable
    if (retryPolicy.retryableErrors && retryPolicy.retryableErrors.length > 0) {
      return retryPolicy.retryableErrors.some(pattern =>
        error.message.includes(pattern)
      );
    }

    // Default: retry all errors except specific non-retryable ones
    const nonRetryablePatterns = [
      'Invalid signature',
      'Authentication failed',
      'Forbidden',
      'Not found',
      'Bad request',
    ];

    return !nonRetryablePatterns.some(pattern =>
      error.message.toLowerCase().includes(pattern.toLowerCase())
    );
  }

  private async scheduleRetry(job: DeliveryJob, error: Error): Promise<void> {
    const retryPolicy = job.options.retryPolicy;
    const delay = this.calculateRetryDelay(job.attempt, retryPolicy);

    job.attempt++;
    job.scheduledAt = new Date(Date.now() + delay);
    job.error = error.message;

    await this.addWithBullPriority(
      this.retryQueue,
      'retry',
      job,
      job.handler.priority,
      { delay }
    );

    if (this.config.enableMetrics) {
      this.metrics.retryingJobs++;
    }

    this.logger.info('Retry scheduled', {
      jobId: job.id,
      eventId: job.event.id,
      attempt: job.attempt,
      maxAttempts: job.maxAttempts,
      delay,
    });
  }

  /**
   * Bull treated priority 0 (the default when handler.priority is unset) as
   * unprioritized and ran every explicitly prioritized job before it, with
   * lower numbers first. BullMQ does the opposite for priority 0: those jobs
   * go to 'wait', which workers drain before the 'prioritized' set. Enqueue
   * default-priority jobs with BullMQ's lowest priority instead, so explicit
   * priorities still run first and equal priorities stay FIFO (BullMQ orders
   * equal priorities by insertion).
   *
   * Bull also ordered fractional priorities and priorities above BullMQ's
   * limit (PRIORITY_LIMIT = 2^21 - 1), both of which BullMQ rejects. Explicit
   * priorities are therefore not passed through: each queue keeps a Bull-style
   * priority index (a sorted set of job id -> original priority, scored like
   * Bull's, so fractional and large values order exactly as in Bull), and the
   * pending jobs are re-ranked into BullMQ priorities 1..2097150 by original
   * priority, keeping insertion order within equal priorities. Ranks are
   * dense, so they only run out if more than 2097150 distinct explicit
   * priorities are pending in one queue at once; then the lowest-priority
   * overflow ranks are merged into 2097150. Default-priority jobs always use
   * 2097151 and stay last.
   */
  private static readonly LOWEST_PRIORITY = 2097151;
  // Temporary delay for explicitly prioritized jobs while they are ranked.
  private static readonly PRIORITY_HOLD_MS = 24 * 60 * 60 * 1000;

  private priorityIndexKey(queue: Queue<DeliveryJob>): string {
    return this.queueKeyPrefix + ':' + queue.name + ':bull-priority-index';
  }

  private async addWithBullPriority(
    queue: Queue<DeliveryJob>,
    name: string,
    job: DeliveryJob,
    priority: number | undefined,
    opts: JobsOptions = {}
  ): Promise<void> {
    const value = priority || 0;
    if (value === 0) {
      await queue.add(name, job, {
        ...opts,
        priority: DeliveryManager.LOWEST_PRIORITY,
      });
      return;
    }

    // Hold the new job in 'delayed' until it has its final rank, so a worker
    // cannot pick it up while it still carries the placeholder priority.
    const callerDelay = typeof opts.delay === 'number' ? opts.delay : 0;
    const lockToken = await this.acquirePriorityLock(queue);
    let added: Job<DeliveryJob> | undefined;
    try {
      added = await queue.add(name, job, {
        ...opts,
        delay: callerDelay > 0 ? callerDelay : DeliveryManager.PRIORITY_HOLD_MS,
        priority: 1,
      });
      await this.redis.zadd(
        this.priorityIndexKey(queue),
        value,
        String(added.id)
      );
      await this.rerankPendingJobs(queue);
      if (callerDelay <= 0) {
        await added.promote();
      }
    } catch (error) {
      if (added && callerDelay <= 0) {
        // Do not strand the job in the holding delay.
        await added.promote().catch(() => undefined);
      }
      throw error;
    } finally {
      await this.releasePriorityLock(queue, lockToken);
    }
  }

  /**
   * Re-rank the pending (waiting, prioritized or delayed) jobs of a queue by
   * their original Bull priority. Must be called while holding the queue's
   * priority lock.
   */
  private async rerankPendingJobs(queue: Queue<DeliveryJob>): Promise<void> {
    const indexKey = this.priorityIndexKey(queue);
    const pending = await queue.getJobs(['waiting', 'prioritized', 'delayed']);
    const pendingIds = new Set(pending.map(j => String(j.id)));

    // Drop index entries whose jobs are no longer pending (processed or
    // removed).
    const indexed = await this.redis.zrange(indexKey, 0, -1);
    const stale = indexed.filter(id => !pendingIds.has(id));
    if (stale.length > 0) {
      await this.redis.zrem(indexKey, ...stale);
    }

    // Jobs in Bull order: original priority ascending, ties by insertion
    // (BullMQ job ids increase with insertion).
    const scored = await this.redis.zrange(indexKey, 0, -1, 'WITHSCORES');
    const explicit: { id: string; priority: number }[] = [];
    for (let i = 0; i < scored.length; i += 2) {
      explicit.push({ id: scored[i], priority: Number(scored[i + 1]) });
    }
    explicit.sort(
      (a, b) =>
        a.priority - b.priority ||
        Number(a.id) - Number(b.id) ||
        a.id.localeCompare(b.id)
    );

    const base = this.queueKeyPrefix + ':' + queue.name + ':';
    const args: (string | number)[] = [base];
    explicit.forEach((entry, index) => {
      args.push(entry.id, index + 1);
    });
    // Apply all ranks atomically. Jobs in the prioritized set keep their
    // priority counter, which preserves insertion order for equal ranks;
    // delayed jobs pick up the stored priority when they are promoted.
    await this.redis.eval(
      DeliveryManager.APPLY_RANKS_LUA,
      1,
      base + 'prioritized',
      ...args
    );
  }

  private static readonly APPLY_RANKS_LUA = [
    'local base = ARGV[1]',
    'local maxRank = 2097150',
    'for i = 2, #ARGV, 2 do',
    '  local id = ARGV[i]',
    '  local rank = math.min(tonumber(ARGV[i + 1]), maxRank)',
    '  local jobKey = base .. id',
    "  if redis.call('EXISTS', jobKey) == 1 then",
    "    redis.call('HSET', jobKey, 'priority', rank)",
    "    local score = redis.call('ZSCORE', KEYS[1], id)",
    '    if score then',
    '      local counter = tonumber(score) % 0x100000000',
    "      redis.call('ZADD', KEYS[1], rank * 0x100000000 + counter, id)",
    '    end',
    '  end',
    'end',
    'return 1',
  ].join('\n');

  private priorityLockKey(queue: Queue<DeliveryJob>): string {
    return this.queueKeyPrefix + ':' + queue.name + ':bull-priority-lock';
  }

  private async acquirePriorityLock(
    queue: Queue<DeliveryJob>
  ): Promise<string> {
    const token = randomUUID();
    const key = this.priorityLockKey(queue);
    for (;;) {
      const ok = await this.redis.set(key, token, 'PX', 30000, 'NX');
      if (ok === 'OK') {
        return token;
      }
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  }

  private async releasePriorityLock(
    queue: Queue<DeliveryJob>,
    token: string
  ): Promise<void> {
    await this.redis.eval(
      "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0",
      1,
      this.priorityLockKey(queue),
      token
    );
  }

  private calculateRetryDelay(
    attempt: number,
    retryPolicy: RetryPolicy
  ): number {
    let delay =
      retryPolicy.initialDelayMs *
      Math.pow(retryPolicy.backoffMultiplier, attempt - 1);

    // Apply max delay limit
    delay = Math.min(delay, retryPolicy.maxDelayMs);

    // Add jitter if configured
    if (retryPolicy.jitterMs) {
      delay += Math.random() * retryPolicy.jitterMs;
    }

    return Math.floor(delay);
  }

  private async processRetry(job: DeliveryJob): Promise<WebhookHandlerResult> {
    this.logger.debug('Processing retry', {
      jobId: job.id,
      eventId: job.event.id,
      attempt: job.attempt,
    });

    // Move back to main queue for processing
    return this.processDelivery(job);
  }

  private async sendToDeadLetterQueue(
    job: DeliveryJob,
    error: Error
  ): Promise<void> {
    job.error = error.message;
    job.completedAt = new Date();

    await this.addWithBullPriority(
      this.deadLetterQueue,
      'manual',
      job,
      job.handler.priority
    );

    if (this.config.enableMetrics) {
      this.metrics.deadLetterJobs++;
    }

    this.logger.error('Job sent to dead letter queue', {
      jobId: job.id,
      eventId: job.event.id,
      handlerName: job.handler.name,
      finalError: error.message,
      totalAttempts: job.attempt,
    });

    this.emit('job:dead_letter', job);
  }

  private async processManualIntervention(job: DeliveryJob): Promise<void> {
    // This is typically used for manual reprocessing
    // For now, just log the job details
    this.logger.info('Manual intervention required', {
      jobId: job.id,
      eventId: job.event.id,
      handlerName: job.handler.name,
      error: job.error,
    });
  }

  private async executeWithTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number
  ): Promise<T> {
    return Promise.race([
      promise,
      new Promise<T>((_, reject) =>
        setTimeout(
          () => reject(new Error('Handler execution timeout')),
          timeoutMs
        )
      ),
    ]);
  }

  private generateJobId(): string {
    return `job_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  }

  private generateIdempotencyKey(
    event: WebhookEvent,
    handler: WebhookHandler
  ): string {
    return `${event.id}:${handler.id}:${event.timestamp.getTime()}`;
  }

  private updateAverageProcessingTime(processingTime: number): void {
    const totalTime =
      this.metrics.averageProcessingTime * (this.metrics.completedJobs - 1) +
      processingTime;
    this.metrics.averageProcessingTime = totalTime / this.metrics.completedJobs;
  }

  // Cleanup methods
  private async cleanup(): Promise<void> {
    const cutoffTime = Date.now() - this.config.maxJobAge;

    try {
      // Clean up old completed jobs
      await this.mainQueue.clean(cutoffTime, 0, 'completed');
      await this.retryQueue.clean(cutoffTime, 0, 'completed');

      // Clean up old failed jobs (keep them longer)
      await this.mainQueue.clean(cutoffTime * 2, 0, 'failed');
      await this.retryQueue.clean(cutoffTime * 2, 0, 'failed');

      // Clean up idempotency cache (simple implementation)
      if (this.idempotencyCache.size > 10000) {
        this.idempotencyCache.clear();
      }

      this.logger.debug('Cleanup completed', {
        cutoffTime: new Date(cutoffTime),
        cacheSize: this.idempotencyCache.size,
      });
    } catch (error) {
      this.logger.error('Cleanup failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // Public management methods
  public async getJobStatus(jobId: string): Promise<DeliveryJob | null> {
    // Try to find job in any queue
    const mainJob = await this.mainQueue.getJob(jobId);
    if (mainJob) {
      return mainJob.data;
    }

    const retryJob = await this.retryQueue.getJob(jobId);
    if (retryJob) {
      return retryJob.data;
    }

    const dlqJob = await this.deadLetterQueue.getJob(jobId);
    if (dlqJob) {
      return dlqJob.data;
    }

    return null;
  }

  public async cancelJob(jobId: string): Promise<boolean> {
    try {
      // Try to cancel in all queues
      let cancelled = false;

      const mainJob = await this.mainQueue.getJob(jobId);
      if (mainJob) {
        await mainJob.remove();
        cancelled = true;
      }

      const retryJob = await this.retryQueue.getJob(jobId);
      if (retryJob) {
        await retryJob.remove();
        cancelled = true;
      }

      return cancelled;
    } catch (error) {
      this.logger.error('Error cancelling job', {
        jobId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  public async retryDeadLetterJob(jobId: string): Promise<boolean> {
    try {
      const dlqJob = await this.deadLetterQueue.getJob(jobId);
      if (!dlqJob) {
        return false;
      }

      const job = dlqJob.data;
      job.attempt = 1; // Reset attempt count
      job.error = undefined;

      // Bull enqueued this without a priority (Bull priority 0); keep that
      // default, mapped to BullMQ's ordering.
      await this.addWithBullPriority(this.mainQueue, 'deliver', job, 0);
      await dlqJob.remove();

      this.logger.info('Dead letter job requeued', { jobId });
      return true;
    } catch (error) {
      this.logger.error('Error retrying dead letter job', {
        jobId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  public getMetrics(): DeliveryMetrics {
    return { ...this.metrics };
  }

  public async getQueueStats(): Promise<{
    main: {
      waiting: number;
      active: number;
      completed: number;
      failed: number;
    };
    retry: {
      waiting: number;
      active: number;
      completed: number;
      failed: number;
    };
    dlq: { waiting: number; active: number; completed: number; failed: number };
  }> {
    // BullMQ keeps jobs enqueued with a nonzero priority in a separate
    // 'prioritized' state, whereas Bull counted them as waiting. Include both
    // so the waiting counts still cover every runnable job.
    const [mainStats, retryStats, dlqStats] = await Promise.all([
      this.mainQueue.getJobCounts('waiting', 'prioritized'),
      this.retryQueue.getJobCounts('waiting', 'prioritized'),
      this.deadLetterQueue.getJobCounts('waiting', 'prioritized'),
    ]);

    return {
      main: {
        waiting: (mainStats.waiting ?? 0) + (mainStats.prioritized ?? 0),
        active: await this.mainQueue.getActive().then(jobs => jobs.length),
        completed: await this.mainQueue
          .getCompleted()
          .then(jobs => jobs.length),
        failed: await this.mainQueue.getFailed().then(jobs => jobs.length),
      },
      retry: {
        waiting: (retryStats.waiting ?? 0) + (retryStats.prioritized ?? 0),
        active: await this.retryQueue.getActive().then(jobs => jobs.length),
        completed: await this.retryQueue
          .getCompleted()
          .then(jobs => jobs.length),
        failed: await this.retryQueue.getFailed().then(jobs => jobs.length),
      },
      dlq: {
        waiting: (dlqStats.waiting ?? 0) + (dlqStats.prioritized ?? 0),
        active: await this.deadLetterQueue
          .getActive()
          .then(jobs => jobs.length),
        completed: await this.deadLetterQueue
          .getCompleted()
          .then(jobs => jobs.length),
        failed: await this.deadLetterQueue
          .getFailed()
          .then(jobs => jobs.length),
      },
    };
  }

  // Shutdown methods
  public async shutdown(): Promise<void> {
    this.logger.info('Shutting down delivery manager');

    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
    }

    // Let in-flight handlers finish enqueueing retries before closing queues.
    await Promise.all([
      this.mainWorker.close(),
      this.retryWorker.close(),
      this.deadLetterWorker.close(),
    ]);

    await Promise.all([
      this.mainQueue.close(),
      this.retryQueue.close(),
      this.deadLetterQueue.close(),
    ]);

    await this.redis.quit();

    this.logger.info('Delivery manager shutdown complete');
  }
}
