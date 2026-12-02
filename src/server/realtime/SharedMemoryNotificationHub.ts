// SPDX-License-Identifier: Apache-2.0

import type { PoolClient } from 'pg';
import type { PostgresPool } from '../../storage/postgres/pool.js';
import { logger } from '../../utils/logger.js';

export interface SharedMemoryChangeNotice {
  teamId: string;
  projectId: string;
  cursor: string;
}

/**
 * One LISTEN connection per HTTP server instance, multiplexed to all SSE
 * subscribers. Notifications are wake-ups only; clients must pull the durable
 * /v1/changes feed from their last applied cursor after every wake-up.
 */
export class SharedMemoryNotificationHub {
  private listener: PoolClient | null = null;
  private connecting: Promise<void> | null = null;
  private readonly subscribers = new Set<(notice: SharedMemoryChangeNotice) => void>();
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryDelayMs = 1_000;
  private closed = false;

  constructor(private readonly pool: PostgresPool) {}

  async subscribe(callback: (notice: SharedMemoryChangeNotice) => void): Promise<() => void> {
    if (this.closed) throw new Error('Shared memory notification hub is closed');
    this.subscribers.add(callback);
    await this.ensureListening();
    let subscribed = true;
    return () => {
      if (!subscribed) return;
      subscribed = false;
      this.subscribers.delete(callback);
      if (this.subscribers.size === 0) this.stopListening();
    };
  }

  close(): void {
    this.closed = true;
    this.subscribers.clear();
    this.stopListening();
  }

  private async ensureListening(): Promise<void> {
    if (this.closed || this.listener || this.subscribers.size === 0) return;
    if (this.connecting) {
      await this.connecting;
      return;
    }
    this.connecting = this.connectListener().finally(() => {
      this.connecting = null;
    });
    await this.connecting;
  }

  private async connectListener(): Promise<void> {
    let client: PoolClient | null = null;
    let released = false;
    const release = (destroy = false) => {
      if (!client || released) return;
      released = true;
      client.release(destroy);
    };
    try {
      client = await this.pool.connect();
      this.listener = client;
      client.on('notification', (message) => {
        if (message.channel !== 'shared_memory_changes' || !message.payload) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(message.payload);
        } catch {
          logger.warn('HTTP', 'discarding malformed shared-memory notification payload');
          return;
        }
        if (!parsed || typeof parsed !== 'object') return;
        const value = parsed as Record<string, unknown>;
        if (typeof value.teamId !== 'string' || typeof value.projectId !== 'string'
          || (typeof value.cursor !== 'string' && typeof value.cursor !== 'number')) return;
        const notice: SharedMemoryChangeNotice = {
          teamId: value.teamId,
          projectId: value.projectId,
          cursor: String(value.cursor),
        };
        for (const subscriber of this.subscribers) {
          try {
            subscriber(notice);
          } catch (error) {
            logger.warn('HTTP', 'shared-memory notification subscriber failed', {},
              error instanceof Error ? error : new Error(String(error)));
          }
        }
      });
      client.on('error', (error: Error) => this.dropListener(client!, error, release));
      client.on('end', () => this.dropListener(client!, new Error('Postgres LISTEN connection ended'), release));
      await client.query('LISTEN shared_memory_changes');
      this.retryDelayMs = 1_000;
      if (this.closed || this.subscribers.size === 0) this.stopListening();
    } catch (error) {
      if (client && this.listener === client) this.listener = null;
      release(true);
      const err = error instanceof Error ? error : new Error(String(error));
      logger.warn('HTTP', 'could not start shared-memory Postgres listener', {}, err);
      this.scheduleReconnect();
    }
  }

  private dropListener(client: PoolClient, error: Error, release: (destroy?: boolean) => void): void {
    if (this.listener !== client) return;
    this.listener = null;
    release(true);
    logger.warn('HTTP', 'shared-memory Postgres listener disconnected', {}, error);
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.closed || this.subscribers.size === 0 || this.retryTimer) return;
    const wait = this.retryDelayMs;
    this.retryDelayMs = Math.min(this.retryDelayMs * 2, 30_000);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.ensureListening();
    }, wait);
    this.retryTimer.unref?.();
  }

  private stopListening(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const client = this.listener;
    this.listener = null;
    if (client) client.release();
  }
}
