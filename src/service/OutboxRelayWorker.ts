export interface OutboxRecord {
  id: string;
  eventType: string;
  subject: string;
  payload: Record<string, unknown>;
}

export interface OutboxStore {
  fetchUnpublished(limit: number): Promise<OutboxRecord[]>;
  markPublished(id: string): Promise<void>;
}

export interface EventBusPublisher {
  publish(event: OutboxRecord): Promise<void>;
}

/**
 * Transactional Outbox Relay Worker: drains unpublished CloudEvents from
 * `outbox_events` to Kafka/NATS and marks each row published atomically.
 */
export class OutboxRelayWorker {
  private readonly store: OutboxStore;
  private readonly publisher: EventBusPublisher;
  private readonly batchSize: number;

  constructor(store: OutboxStore, publisher: EventBusPublisher, batchSize = 50) {
    this.store = store;
    this.publisher = publisher;
    this.batchSize = Math.max(1, batchSize);
  }

  public async drainOnce(): Promise<{ published: number; failed: number }> {
    const batch = await this.store.fetchUnpublished(this.batchSize);
    let published = 0;
    let failed = 0;

    for (const item of batch) {
      try {
        await this.publisher.publish(item);
        await this.store.markPublished(item.id);
        published += 1;
      } catch {
        failed += 1;
      }
    }

    return { published, failed };
  }
}
