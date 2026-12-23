/**
 * Delivery manager ensuring reliable event delivery with various guarantees
 */

import winston from 'winston';
import { EventEmitter } from 'events';
import { Queue, Worker } from 'bullmq';
import type { JobsOptions } from 'bullmq';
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
    let idempotencyKey: string | undefined;
    if (deliveryOptions.mode === 'exactly_once') {
      idempotencyKey = this.generateIdempotencyKey(event, handler);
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
    let inserted: boolean;
    try {
      inserted = await this.addWithBullPriority(
        this.mainQueue,
        'deliver',
        job,
        handler.priority,
        {
          delay: 0,
        },
        idempotencyKey
      );
    } catch (error) {
      // The enqueue outcome may be unknown (for example the insertion ran but
      // its reply was lost), so drop only the in-memory reservation and let a
      // later retry consult the Redis exactly-once record, which is written in
      // the same atomic script as the insertion.
      if (idempotencyKey !== undefined) {
        this.idempotencyCache.delete(idempotencyKey);
      }
      throw error;
    }

    if (!inserted) {
      // Redis already holds this exactly-once pair (for example after the
      // in-memory cache was cleared or the process restarted).
      this.logger.debug('Duplicate delivery prevented', {
        eventId: event.id,
        handlerName: handler.name,
        idempotencyKey,
      });
      return job.id;
    }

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
  /**
   * Lifetime of an exactly-once record. Long enough to cover the job's own
   * lifetime and later redeliveries of the same event, and never shorter
   * than a day, so records neither grow without bound nor block a pair
   * forever.
   */
  private exactlyOnceTtlMs(): number {
    const day = 24 * 60 * 60 * 1000;
    const maxJobAge = Number(this.config.maxJobAge);
    return Math.max(
      day,
      Number.isFinite(maxJobAge) ? maxJobAge : 0,
      Number.isFinite(maxJobAge) ? maxJobAge * 7 : 0
    );
  }

  private exactlyOnceKey(
    queue: Queue<DeliveryJob>,
    idempotencyKey: string
  ): string {
    return (
      this.queueKeyPrefix + ':' + queue.name + ':exactly-once:' + idempotencyKey
    );
  }

  private async addWithBullPriority(
    queue: Queue<DeliveryJob>,
    name: string,
    job: DeliveryJob,
    priority: number | undefined,
    opts: JobsOptions = {},
    idempotencyKey?: string
  ): Promise<boolean> {
    const value = priority || 0;
    if (value === 0 && idempotencyKey === undefined) {
      await queue.add(name, job, {
        ...opts,
        priority: DeliveryManager.LOWEST_PRIORITY,
      });
      return true;
    }

    // Explicit priorities (including fractional ones and values above
    // BullMQ's limit) are inserted by one Redis script, so the job is stored
    // with its final rank and placement in a single atomic step: there is no
    // staging delay, promotion handoff or producer lock.
    const delay = typeof opts.delay === 'number' ? opts.delay : 0;
    const defaults = (queue.opts.defaultJobOptions ?? {}) as JobsOptions;
    const optsTemplate = JSON.stringify({
      priority: 0,
      removeOnFail: defaults.removeOnFail,
      removeOnComplete: defaults.removeOnComplete,
      delay,
      attempts: defaults.attempts ?? 0,
    });
    const base = this.queueKeyPrefix + ':' + queue.name + ':';
    // Exactly-once deliveries go through the script for default priorities
    // too, so the duplicate check and the insertion are one atomic step on
    // every path that uses the pair identity.
    const exactlyOnce =
      idempotencyKey === undefined
        ? undefined
        : this.exactlyOnceKey(queue, idempotencyKey);
    const result = (await this.redis.eval(
      DeliveryManager.ADD_PRIORITIZED_LUA,
      10,
      base + 'marker',
      base + 'meta',
      base + 'id',
      base + 'prioritized',
      base + 'delayed',
      // The priority index is deliberately not declared in KEYS: Redis checks
      // declared script keys up front, so declaring it would reject the whole
      // insertion when the index is read-only. The script derives it from the
      // key base and tolerates index failures with pcall.
      base + 'marker',
      base + 'wait',
      base + 'events',
      base + 'pc',
      exactlyOnce ?? base + 'marker',
      base,
      name,
      JSON.stringify(job),
      Date.now(),
      delay,
      value,
      optsTemplate,
      exactlyOnce === undefined ? 0 : 1,
      value === 0 ? 1 : 0,
      exactlyOnce === undefined ? 0 : this.exactlyOnceTtlMs()
    )) as [string, number] | string;
    // The script returns {jobId, inserted}; inserted is 0 when an
    // exactly-once pair was already recorded and nothing new was queued.
    return Array.isArray(result) ? Number(result[1]) !== 0 : true;
  }

  /**
   * Atomically enqueue an explicitly prioritized job with Bull ordering.
   *
   * The queue's priority index (<base>bull-priority-index) holds pending job ids scored by
   * their original priority. Stale entries are dropped, the distinct pending
   * priorities are ranked densely into 1..2097150, and groups ranked after a
   * newly inserted priority are shifted up by one (only those groups are
   * rewritten). The new job is then stored exactly as BullMQ's add scripts
   * store it, placed in 'prioritized' or 'delayed' with its final rank.
   *
   * ARGV: [1] key base, [2] name, [3] JSON data, [4] timestamp, [5] delay,
   *       [6] original priority, [7] opts JSON template with "priority":0,
   *       [8] 1 for an exactly-once delivery, [9] 1 for a default-priority
   *       (Bull priority 0) job, [10] exactly-once record TTL in ms.
   *
   * Returns {jobId, inserted}: inserted is 0 when the exactly-once pair was
   * already recorded and no job was queued.
   *
   * Exactly-once deliveries record the pair in KEYS[10] together with the
   * insertion. The record is 'pending:<jobId>' before the job hash is
   * written, and 'placed:<jobId>' once the job is stored and, for explicit
   * priorities, indexed, before it is made runnable. A later insertion for
   * the same pair returns the recorded job when it was placed (even if it has
   * since completed and been removed) or is runnable, and otherwise finishes
   * placing the recorded job instead of inserting a second one, ranking it
   * again against the priorities pending at that time. Both records expire
   * after the TTL in ARGV[10]. An attempt
   * that fails before the job is stored leaves no record, or a pending record
   * without a job, so a later retry still inserts it.
   *
   * Index writes for explicitly prioritized jobs use pcall. If the index
   * cannot be written (for example write permission denied on the index
   * key), the job is still stored and queued with BullMQ's lowest explicit
   * rank instead of failing, so a retry or dead-letter successor of an
   * accepted delivery is never lost because of its index.
   */
  private static readonly ADD_PRIORITIZED_LUA = [
    'local base = ARGV[1]',
    'local name = ARGV[2]',
    'local data = ARGV[3]',
    'local timestamp = tonumber(ARGV[4])',
    'local delay = tonumber(ARGV[5])',
    'local p = tonumber(ARGV[6])',
    'local optsTemplate = ARGV[7]',
    'local indexKey = base .. "bull-priority-index"',
    'local prioritizedKey = KEYS[4]',
    'local delayedKey = KEYS[5]',
    'local pcKey = KEYS[9]',
    'local markerKey = KEYS[1]',
    'local eventsKey = KEYS[8]',
    'local eoKey = KEYS[10]',
    'local eo = ARGV[8] == "1"',
    'local eoTtl = tonumber(ARGV[10])',
    'local isDefault = ARGV[9] == "1"',
    'local lowestRank = 2097151',
    'local maxRank = 2097150',
    'local rcall = redis.call',
    'local jobId',
    'local resume = false',
    'local rank',
    'if eo then',
    "  local rec = rcall('GET', eoKey)",
    '  if rec then',
    "    local sep = string.find(rec, ':', 1, true)",
    '    local state = string.sub(rec, 1, sep - 1)',
    '    local prevId = string.sub(rec, sep + 1)',
    '    local prevKey = base .. prevId',
    "    if rcall('EXISTS', prevKey) == 1 then",
    "      if rcall('ZSCORE', prioritizedKey, prevId) or rcall('ZSCORE', delayedKey, prevId) or rcall('ZSCORE', base .. 'completed', prevId) or rcall('ZSCORE', base .. 'failed', prevId) or rcall('LPOS', base .. 'active', prevId) or rcall('LPOS', KEYS[7], prevId) or rcall('LPOS', base .. 'paused', prevId) then",
    '        return { prevId, 0 }',
    '      end',
    '      jobId = prevId',
    '      resume = true',
    // Rank and index the resumed job by the priority stored with it, not by
    // the priority of this call, which may come from a changed handler.
    "  local storedData = rcall('HGET', prevKey, 'data')",
    '  if storedData then',
    '    local ok, decoded = pcall(cjson.decode, storedData)',
    "    if ok and type(decoded) == 'table' and type(decoded.handler) == 'table' then",
    '      p = tonumber(decoded.handler.priority) or 0',
    '      isDefault = p == 0',
    '    end',
    '  end',
    "    elseif state == 'placed' then",
    '      return { prevId, 0 }',
    '    end',
    '  end',
    'end',
    'local indexOk = true',
    'if not isDefault then',
    "local ids = redis.pcall('ZRANGE', indexKey, 0, -1)",
    "if type(ids) == 'table' and ids.err then indexOk = false ids = {} end",
    'for _, id in ipairs(ids) do',
    "  if not rcall('ZSCORE', prioritizedKey, id) and not rcall('ZSCORE', delayedKey, id) then",
    "    local removed = redis.pcall('ZREM', indexKey, id)",
    "    if type(removed) == 'table' and removed.err then indexOk = false end",
    '  end',
    'end',
    "local entries = redis.pcall('ZRANGE', indexKey, 0, -1, 'WITHSCORES')",
    "if type(entries) == 'table' and entries.err then indexOk = false entries = {} end",
    'local rep = {}',
    'local distinct = {}',
    'for i = 1, #entries, 2 do',
    '  local pr = tonumber(entries[i + 1])',
    '  if rep[pr] == nil then',
    '    rep[pr] = entries[i]',
    '    table.insert(distinct, pr)',
    '  end',
    'end',
    'table.sort(distinct)',
    'local currentRank = {}',
    'for i, pr in ipairs(distinct) do',
    '  local id = rep[pr]',
    "  currentRank[pr] = tonumber(rcall('HGET', base .. id, 'priority')) or 1",
    // Without a writable index, ranks cannot be kept consistent with it, so
    // new explicit jobs use the lowest explicit rank.
    '  if not indexOk then currentRank[pr] = math.min(i, maxRank) end',
    'end',
    'local function setRank(id, newRank)',
    "  rcall('HSET', base .. id, 'priority', newRank)",
    "  local score = rcall('ZSCORE', prioritizedKey, id)",
    '  if score then',
    '    local counter = tonumber(score) % 0x100000000',
    "    rcall('ZADD', prioritizedKey, newRank * 0x100000000 + counter, id)",
    '  end',
    'end',
    'local function groupMembers(pr)',
    "  return rcall('ZRANGEBYSCORE', indexKey, pr, pr)",
    'end',
    // Ranks only grow when groups are shifted up, and pruning finished groups
    // does not lower surviving ranks. Compact back to dense ranks 1..n (same
    // order) when the top rank leaves too little room, so ranks cannot drift
    // into the ceiling while few distinct priorities are pending.
    'if #distinct > 0 and currentRank[distinct[#distinct]] > maxRank / 2 then',
    '  for i, pr in ipairs(distinct) do',
    '    local denseRank = math.min(i, maxRank)',
    '    if currentRank[pr] ~= denseRank then',
    '      for _, id in ipairs(groupMembers(pr)) do setRank(id, denseRank) end',
    '      currentRank[pr] = denseRank',
    '    end',
    '  end',
    'end',
    'local exists = false',
    'local less = 0',
    'for _, pr in ipairs(distinct) do',
    '  if pr == p then exists = true end',
    '  if pr < p then less = less + 1 end',
    'end',
    'if exists then',
    '  for _, pr in ipairs(distinct) do if pr == p then rank = currentRank[pr] end end',
    'else',
    '  if less == 0 then',
    '    rank = 1',
    '  else',
    '    rank = currentRank[distinct[less]] + 1',
    '  end',
    '  if rank > maxRank then rank = maxRank end',
    '  local top = nil',
    '  if #distinct > 0 then top = currentRank[distinct[#distinct]] end',
    '  if top == nil or top < maxRank then',
    '    for i = #distinct, less + 1, -1 do',
    '      local pr = distinct[i]',
    '      local newRank = math.min(currentRank[pr] + 1, maxRank)',
    '      for _, id in ipairs(groupMembers(pr)) do setRank(id, newRank) end',
    '    end',
    '  else',
    '    if less > 0 then rank = currentRank[distinct[less]] else rank = 1 end',
    '  end',
    'end',
    'end',
    'if isDefault then rank = lowestRank end',
    'if not indexOk and not isDefault then rank = maxRank end',
    'if rank < 1 then rank = 1 end',
    'if not resume then',
    "  jobId = rcall('INCR', KEYS[3]) .. ''",
    '  if eo then',
    "    local reserved = redis.pcall('SET', eoKey, 'pending:' .. jobId, 'PX', eoTtl)",
    // Without the record a later retry could not detect this insertion, so
    // fail before the job is stored and let the caller retry.
    "    if type(reserved) == 'table' and reserved.err then return reserved end",
    '  end',
    'end',
    'local jobKey = base .. jobId',
    // Record the index entry before the job is stored or made runnable, so a
    // failure on the index key (for example write permission) cannot leave a
    // queued job without an index entry. An entry whose job was never placed
    // is dropped by the stale cleanup of the next insertion.
    'if not isDefault then',
    "  local indexed = redis.pcall('ZADD', indexKey, p, jobId)",
    "  if type(indexed) == 'table' and indexed.err then",
    '    indexOk = false',
    '    if not resume then rank = maxRank end',
    '  end',
    'end',
    'if not resume then',
    'local opts = string.gsub(optsTemplate, \'"priority":0\', \'"priority":\' .. rank, 1)',
    "rcall('HMSET', jobKey, 'name', name, 'data', data, 'opts', opts, 'timestamp', timestamp, 'delay', delay, 'priority', rank)",
    'end',
    'if resume then',
    // Store the rank computed against the priorities pending now.
    "  rcall('HSET', jobKey, 'priority', rank)",
    "  local storedOpts = rcall('HGET', jobKey, 'opts')",
    '  if storedOpts then',
    '    storedOpts = string.gsub(storedOpts, \'"priority":%d+\', \'"priority":\' .. rank, 1)',
    "    rcall('HSET', jobKey, 'opts', storedOpts)",
    '  end',
    'end',
    "if eo then rcall('SET', eoKey, 'placed:' .. jobId, 'PX', eoTtl) end",
    "local maxEvents = rcall('HGET', KEYS[2], 'opts.maxLenEvents')",
    "if not maxEvents then maxEvents = 10000 rcall('HSET', KEYS[2], 'opts.maxLenEvents', maxEvents) end",
    "rcall('XADD', eventsKey, '*', 'event', 'added', 'jobId', jobId, 'name', name)",
    "local paused = rcall('HGET', KEYS[2], 'paused')",
    'if delay > 0 then',
    '  local delayedTimestamp = timestamp + delay',
    '  local minScore = delayedTimestamp * 0x1000',
    '  local maxScore = (delayedTimestamp + 1) * 0x1000 - 1',
    '  local score = minScore',
    "  local result = rcall('ZREVRANGEBYSCORE', delayedKey, maxScore, minScore, 'WITHSCORES', 'LIMIT', 0, 1)",
    '  if #result > 0 then',
    '    local currentMax = tonumber(result[2])',
    '    if currentMax >= maxScore then score = maxScore else score = currentMax + 1 end',
    '  end',
    "  rcall('ZADD', delayedKey, score, jobId)",
    "  rcall('XADD', eventsKey, 'MAXLEN', '~', maxEvents, '*', 'event', 'delayed', 'jobId', jobId, 'delay', delayedTimestamp)",
    "  local nxt = rcall('ZRANGE', delayedKey, 0, 0, 'WITHSCORES')",
    "  if #nxt > 0 then rcall('ZADD', markerKey, tonumber(nxt[2]) / 0x1000, '1') end",
    'else',
    "  local counter = rcall('INCR', pcKey)",
    "  rcall('ZADD', prioritizedKey, rank * 0x100000000 + counter % 0x100000000, jobId)",
    "  if not paused then rcall('ZADD', markerKey, 0, '0') end",
    "  rcall('XADD', eventsKey, 'MAXLEN', '~', maxEvents, '*', 'event', 'waiting', 'jobId', jobId)",
    'end',
    'return { jobId, 1 }',
  ].join('\n');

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
