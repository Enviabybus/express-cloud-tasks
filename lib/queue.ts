/* eslint-disable no-underscore-dangle */
import { CloudTasksClient, v2 } from "@google-cloud/tasks";
import { google } from "@google-cloud/tasks/build/protos/protos";

import { CloudTasksConfig, validateConfig } from "./config";
import { CloudTasksError } from "./error";

const NOT_FOUND_GRPC_CODE = 5;
const ALREADY_EXISTS_GRPC_CODE = 6;

type CloudTasksHandler = (...args: unknown[]) => unknown;

export interface CloudTasksPayload {
  handlerId: string;
  args: any[];
}

const grpcCode = (error: unknown): number | undefined =>
  (error as { code?: number }).code;

export class CloudTasksQueue {
  config: CloudTasksConfig;
  name: string;
  handlers: Record<string, CloudTasksHandler> = {};

  private static clients = new Map<string, v2.CloudTasksClient>();

  private queueReady?: Promise<string>;

  constructor(name: string, config: CloudTasksConfig) {
    validateConfig(config);
    this.config = config;
    this.name = name;
  }

  addHandler(handlerId: string, handler: CloudTasksHandler): void {
    this.handlers[handlerId] = handler;
  }

  getHandler(id: string): CloudTasksHandler {
    const handler = this.handlers[id];

    if (!handler) {
      throw new CloudTasksError(`Handler '${id}' not found`);
    }

    return handler;
  }

  async addTask(
    handlerId: string,
    args: unknown[] = [],
    {
      dispatchDeadline, // https://cloud.google.com/tasks/docs/reference/rest/v2beta3/projects.locations.queues.tasks#Task.FIELDS.dispatch_deadline
      name, // https://cloud.google.com/tasks/docs/reference/rest/v2/projects.locations.queues.tasks#Task.FIELDS.name
      scheduleTime, // https://cloud.google.com/tasks/docs/reference/rest/v2beta3/projects.locations.queues.tasks#Task.FIELDS.schedule_time
    }: {
      dispatchDeadline?: number; // milliseconds
      name?: string; // task id. Tasks with the same name are deduplicated by Cloud Tasks
      scheduleTime?: Date;
    } = {}
  ): Promise<boolean> {
    const { handlerPath, project, serviceAccount, serviceUrl } = this.config;
    const payload: CloudTasksPayload = { handlerId, args };
    const oidcToken = serviceAccount
      ? {
          oidcToken: {
            serviceAccountEmail: `${serviceAccount}@${project}.iam.gserviceaccount.com`,
          },
        }
      : {};

    const createTask = async (queuePath: string): Promise<void> => {
      await this.cloudTasksClient.createTask({
        parent: queuePath,
        task: {
          // https://cloud.google.com/tasks/docs/reference/rest/v2beta3/projects.locations.queues.tasks#Task
          ...(name ? { name: `${queuePath}/tasks/${name}` } : {}),
          httpRequest: {
            httpMethod: "POST",
            url: new URL(handlerPath, serviceUrl).href,
            headers: {
              "Content-Type": "application/octet-stream",
            },
            body: Buffer.from(JSON.stringify(payload)).toString("base64"),
            ...oidcToken,
          },
          ...(dispatchDeadline
            ? { dispatchDeadline: this.buildGoogleDuration(dispatchDeadline) }
            : {}),
          ...(scheduleTime
            ? { scheduleTime: this.buildGoogleTimestamp(scheduleTime) }
            : {}),
        },
      });
    };

    try {
      try {
        await createTask(await this.ensureQueue());
      } catch (error) {
        if (grpcCode(error) !== NOT_FOUND_GRPC_CODE) {
          throw error;
        }

        this.queueReady = undefined;
        await createTask(await this.ensureQueue());
      }
    } catch (error) {
      if (name && grpcCode(error) === ALREADY_EXISTS_GRPC_CODE) {
        return false;
      }
      throw error;
    }

    return true;
  }

  private get cloudTasksClient(): v2.CloudTasksClient {
    const { project } = this.config;
    const cachedClient = CloudTasksQueue.clients.get(project);
    if (cachedClient) {
      return cachedClient;
    }

    const client = new CloudTasksClient({ projectId: project });
    CloudTasksQueue.clients.set(project, client);
    return client;
  }

  private ensureQueue(): Promise<string> {
    if (!this.queueReady) {
      this.queueReady = this.syncQueue().catch((error) => {
        this.queueReady = undefined;
        throw error;
      });
    }

    return this.queueReady;
  }

  private async syncQueue(): Promise<string> {
    const { project, location } = this.config;
    const queuePath = this.cloudTasksClient.queuePath(
      project,
      location,
      this.name
    );

    try {
      const [queue] = await this.cloudTasksClient.getQueue({ name: queuePath });
      await this.updateQueue(queue);
    } catch (error) {
      if (grpcCode(error) !== NOT_FOUND_GRPC_CODE) {
        throw error;
      }

      await this.createQueue(queuePath);
    }

    return queuePath;
  }

  private async createQueue(queuePath: string): Promise<void> {
    const { project, location } = this.config;
    const locationPath = this.cloudTasksClient.locationPath(project, location);

    try {
      await this.cloudTasksClient.createQueue({
        parent: locationPath,
        queue: {
          name: queuePath,
          rateLimits: this.buildRateLimits(),
          retryConfig: this.buildRetryConfig(),
        },
      });
      console.log(`[express-cloud-tasks] Created queue: ${queuePath}`);
    } catch (error) {
      // Outro pod/processo criou a mesma fila ao mesmo tempo: só confere a config
      if (grpcCode(error) !== ALREADY_EXISTS_GRPC_CODE) {
        throw error;
      }

      const [queue] = await this.cloudTasksClient.getQueue({ name: queuePath });
      await this.updateQueue(queue);
    }
  }

  private didQueueChanged(queue: google.cloud.tasks.v2.IQueue): boolean {
    const { rateLimits, retryConfig } = this.config;

    if (rateLimits) {
      const { maxConcurrentDispatches, maxDispatchesPerSecond } = rateLimits;
      if (
        maxConcurrentDispatches &&
        maxConcurrentDispatches !== queue.rateLimits?.maxConcurrentDispatches
      ) {
        return true;
      }
      if (
        maxDispatchesPerSecond &&
        maxDispatchesPerSecond !== queue.rateLimits?.maxDispatchesPerSecond
      ) {
        return true;
      }
    }

    if (retryConfig) {
      const {
        maxAttempts,
        maxBackoff,
        maxDoublings,
        maxRetryDuration,
        minBackoff,
      } = retryConfig;
      if (maxAttempts && maxAttempts !== queue.retryConfig?.maxAttempts) {
        return true;
      }
      if (maxDoublings && maxDoublings !== queue.retryConfig?.maxDoublings) {
        return true;
      }
      if (
        maxRetryDuration &&
        maxRetryDuration !==
          this.parseGoogleDuration(queue.retryConfig?.maxRetryDuration)
      ) {
        return true;
      }
      if (
        minBackoff &&
        minBackoff !== this.parseGoogleDuration(queue.retryConfig?.minBackoff)
      ) {
        return true;
      }
      if (
        maxBackoff &&
        maxBackoff !== this.parseGoogleDuration(queue.retryConfig?.maxBackoff)
      ) {
        return true;
      }
    }

    return false;
  }

  private async updateQueue(
    queue: google.cloud.tasks.v2.IQueue
  ): Promise<void> {
    if (!this.didQueueChanged(queue)) {
      return;
    }

    await this.cloudTasksClient.updateQueue({
      queue: {
        ...queue,
        rateLimits: { ...queue.rateLimits, ...this.buildRateLimits() },
        retryConfig: { ...queue.retryConfig, ...this.buildRetryConfig() },
      },
    });

    console.log(`[express-cloud-tasks] Updated queue: ${queue.name}`);
  }

  private buildRateLimits(): google.cloud.tasks.v2.IRateLimits {
    const { maxConcurrentDispatches, maxDispatchesPerSecond } =
      this.config.rateLimits || {};

    return {
      ...(maxConcurrentDispatches ? { maxConcurrentDispatches } : {}),
      ...(maxDispatchesPerSecond ? { maxDispatchesPerSecond } : {}),
    };
  }

  private buildRetryConfig(): google.cloud.tasks.v2.IRetryConfig {
    const {
      maxAttempts,
      maxBackoff,
      maxDoublings,
      maxRetryDuration,
      minBackoff,
    } = this.config.retryConfig || {};

    return {
      ...(maxAttempts ? { maxAttempts } : {}),
      ...(maxDoublings ? { maxDoublings } : {}),
      ...(maxRetryDuration
        ? { maxRetryDuration: this.buildGoogleDuration(maxRetryDuration) }
        : {}),
      ...(minBackoff
        ? { minBackoff: this.buildGoogleDuration(minBackoff) }
        : {}),
      ...(maxBackoff
        ? { maxBackoff: this.buildGoogleDuration(maxBackoff) }
        : {}),
    };
  }

  private buildGoogleDuration(milliseconds: number): google.protobuf.IDuration {
    return {
      seconds: Math.floor(milliseconds / 1000),
      nanos: (milliseconds % 1000) * 1000 * 1000,
    };
  }

  private buildGoogleTimestamp(date: Date): google.protobuf.ITimestamp {
    return { seconds: date.getTime() / 1000 };
  }

  private parseGoogleDuration(
    duration?: google.protobuf.IDuration | null
  ): number | undefined {
    if (!duration) {
      return undefined;
    }

    return (
      Number(duration.seconds || 0) * 1000 + (duration.nanos || 0) / 1000 / 1000
    );
  }
}
