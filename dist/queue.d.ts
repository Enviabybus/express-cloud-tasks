import { CloudTasksConfig } from "./config";
type CloudTasksHandler = (...args: unknown[]) => unknown;
export interface CloudTasksPayload {
    handlerId: string;
    args: any[];
}
export declare class CloudTasksQueue {
    config: CloudTasksConfig;
    name: string;
    handlers: Record<string, CloudTasksHandler>;
    private static clients;
    private queueReady?;
    constructor(name: string, config: CloudTasksConfig);
    addHandler(handlerId: string, handler: CloudTasksHandler): void;
    getHandler(id: string): CloudTasksHandler;
    addTask(handlerId: string, args?: unknown[], { dispatchDeadline, // https://cloud.google.com/tasks/docs/reference/rest/v2beta3/projects.locations.queues.tasks#Task.FIELDS.dispatch_deadline
    name, // https://cloud.google.com/tasks/docs/reference/rest/v2/projects.locations.queues.tasks#Task.FIELDS.name
    scheduleTime, }?: {
        dispatchDeadline?: number;
        name?: string;
        scheduleTime?: Date;
    }): Promise<boolean>;
    private get cloudTasksClient();
    private ensureQueue;
    private syncQueue;
    private createQueue;
    private didQueueChanged;
    private updateQueue;
    private buildRateLimits;
    private buildRetryConfig;
    private buildGoogleDuration;
    private buildGoogleTimestamp;
    private parseGoogleDuration;
}
export {};
//# sourceMappingURL=queue.d.ts.map