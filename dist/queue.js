"use strict";
var __awaiter = (this && this.__awaiter) || function (thisArg, _arguments, P, generator) {
    function adopt(value) { return value instanceof P ? value : new P(function (resolve) { resolve(value); }); }
    return new (P || (P = Promise))(function (resolve, reject) {
        function fulfilled(value) { try { step(generator.next(value)); } catch (e) { reject(e); } }
        function rejected(value) { try { step(generator["throw"](value)); } catch (e) { reject(e); } }
        function step(result) { result.done ? resolve(result.value) : adopt(result.value).then(fulfilled, rejected); }
        step((generator = generator.apply(thisArg, _arguments || [])).next());
    });
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.CloudTasksQueue = void 0;
/* eslint-disable no-underscore-dangle */
const tasks_1 = require("@google-cloud/tasks");
const config_1 = require("./config");
const error_1 = require("./error");
const NOT_FOUND_GRPC_CODE = 5;
const ALREADY_EXISTS_GRPC_CODE = 6;
const grpcCode = (error) => error.code;
class CloudTasksQueue {
    constructor(name, config) {
        this.handlers = {};
        (0, config_1.validateConfig)(config);
        this.config = config;
        this.name = name;
    }
    addHandler(handlerId, handler) {
        this.handlers[handlerId] = handler;
    }
    getHandler(id) {
        const handler = this.handlers[id];
        if (!handler) {
            throw new error_1.CloudTasksError(`Handler '${id}' not found`);
        }
        return handler;
    }
    addTask(handlerId, args = [], { dispatchDeadline, // https://cloud.google.com/tasks/docs/reference/rest/v2beta3/projects.locations.queues.tasks#Task.FIELDS.dispatch_deadline
    name, // https://cloud.google.com/tasks/docs/reference/rest/v2/projects.locations.queues.tasks#Task.FIELDS.name
    scheduleTime, // https://cloud.google.com/tasks/docs/reference/rest/v2beta3/projects.locations.queues.tasks#Task.FIELDS.schedule_time
     } = {}) {
        return __awaiter(this, void 0, void 0, function* () {
            const { handlerPath, project, serviceAccount, serviceUrl } = this.config;
            const payload = { handlerId, args };
            const oidcToken = serviceAccount
                ? {
                    oidcToken: {
                        serviceAccountEmail: `${serviceAccount}@${project}.iam.gserviceaccount.com`,
                    },
                }
                : {};
            const createTask = (queuePath) => __awaiter(this, void 0, void 0, function* () {
                yield this.cloudTasksClient.createTask({
                    parent: queuePath,
                    task: Object.assign(Object.assign(Object.assign(Object.assign({}, (name ? { name: `${queuePath}/tasks/${name}` } : {})), { httpRequest: Object.assign({ httpMethod: "POST", url: new URL(handlerPath, serviceUrl).href, headers: {
                                "Content-Type": "application/octet-stream",
                            }, body: Buffer.from(JSON.stringify(payload)).toString("base64") }, oidcToken) }), (dispatchDeadline
                        ? { dispatchDeadline: this.buildGoogleDuration(dispatchDeadline) }
                        : {})), (scheduleTime
                        ? { scheduleTime: this.buildGoogleTimestamp(scheduleTime) }
                        : {})),
                });
            });
            try {
                try {
                    yield createTask(yield this.ensureQueue());
                }
                catch (error) {
                    if (grpcCode(error) !== NOT_FOUND_GRPC_CODE) {
                        throw error;
                    }
                    this.queueReady = undefined;
                    yield createTask(yield this.ensureQueue());
                }
            }
            catch (error) {
                if (name && grpcCode(error) === ALREADY_EXISTS_GRPC_CODE) {
                    return false;
                }
                throw error;
            }
            return true;
        });
    }
    get cloudTasksClient() {
        const { project } = this.config;
        const cachedClient = CloudTasksQueue.clients.get(project);
        if (cachedClient) {
            return cachedClient;
        }
        const client = new tasks_1.CloudTasksClient({ projectId: project });
        CloudTasksQueue.clients.set(project, client);
        return client;
    }
    ensureQueue() {
        if (!this.queueReady) {
            this.queueReady = this.syncQueue().catch((error) => {
                this.queueReady = undefined;
                throw error;
            });
        }
        return this.queueReady;
    }
    syncQueue() {
        return __awaiter(this, void 0, void 0, function* () {
            const { project, location } = this.config;
            const queuePath = this.cloudTasksClient.queuePath(project, location, this.name);
            try {
                const [queue] = yield this.cloudTasksClient.getQueue({ name: queuePath });
                yield this.updateQueue(queue);
            }
            catch (error) {
                if (grpcCode(error) !== NOT_FOUND_GRPC_CODE) {
                    throw error;
                }
                yield this.createQueue(queuePath);
            }
            return queuePath;
        });
    }
    createQueue(queuePath) {
        return __awaiter(this, void 0, void 0, function* () {
            const { project, location } = this.config;
            const locationPath = this.cloudTasksClient.locationPath(project, location);
            try {
                yield this.cloudTasksClient.createQueue({
                    parent: locationPath,
                    queue: {
                        name: queuePath,
                        rateLimits: this.buildRateLimits(),
                        retryConfig: this.buildRetryConfig(),
                    },
                });
                console.log(`[express-cloud-tasks] Created queue: ${queuePath}`);
            }
            catch (error) {
                // Outro pod/processo criou a mesma fila ao mesmo tempo: só confere a config
                if (grpcCode(error) !== ALREADY_EXISTS_GRPC_CODE) {
                    throw error;
                }
                const [queue] = yield this.cloudTasksClient.getQueue({ name: queuePath });
                yield this.updateQueue(queue);
            }
        });
    }
    didQueueChanged(queue) {
        var _a, _b, _c, _d, _e, _f, _g;
        const { rateLimits, retryConfig } = this.config;
        if (rateLimits) {
            const { maxConcurrentDispatches, maxDispatchesPerSecond } = rateLimits;
            if (maxConcurrentDispatches &&
                maxConcurrentDispatches !== ((_a = queue.rateLimits) === null || _a === void 0 ? void 0 : _a.maxConcurrentDispatches)) {
                return true;
            }
            if (maxDispatchesPerSecond &&
                maxDispatchesPerSecond !== ((_b = queue.rateLimits) === null || _b === void 0 ? void 0 : _b.maxDispatchesPerSecond)) {
                return true;
            }
        }
        if (retryConfig) {
            const { maxAttempts, maxBackoff, maxDoublings, maxRetryDuration, minBackoff, } = retryConfig;
            if (maxAttempts && maxAttempts !== ((_c = queue.retryConfig) === null || _c === void 0 ? void 0 : _c.maxAttempts)) {
                return true;
            }
            if (maxDoublings && maxDoublings !== ((_d = queue.retryConfig) === null || _d === void 0 ? void 0 : _d.maxDoublings)) {
                return true;
            }
            if (maxRetryDuration &&
                maxRetryDuration !==
                    this.parseGoogleDuration((_e = queue.retryConfig) === null || _e === void 0 ? void 0 : _e.maxRetryDuration)) {
                return true;
            }
            if (minBackoff &&
                minBackoff !== this.parseGoogleDuration((_f = queue.retryConfig) === null || _f === void 0 ? void 0 : _f.minBackoff)) {
                return true;
            }
            if (maxBackoff &&
                maxBackoff !== this.parseGoogleDuration((_g = queue.retryConfig) === null || _g === void 0 ? void 0 : _g.maxBackoff)) {
                return true;
            }
        }
        return false;
    }
    updateQueue(queue) {
        return __awaiter(this, void 0, void 0, function* () {
            if (!this.didQueueChanged(queue)) {
                return;
            }
            yield this.cloudTasksClient.updateQueue({
                queue: Object.assign(Object.assign({}, queue), { rateLimits: Object.assign(Object.assign({}, queue.rateLimits), this.buildRateLimits()), retryConfig: Object.assign(Object.assign({}, queue.retryConfig), this.buildRetryConfig()) }),
            });
            console.log(`[express-cloud-tasks] Updated queue: ${queue.name}`);
        });
    }
    buildRateLimits() {
        const { maxConcurrentDispatches, maxDispatchesPerSecond } = this.config.rateLimits || {};
        return Object.assign(Object.assign({}, (maxConcurrentDispatches ? { maxConcurrentDispatches } : {})), (maxDispatchesPerSecond ? { maxDispatchesPerSecond } : {}));
    }
    buildRetryConfig() {
        const { maxAttempts, maxBackoff, maxDoublings, maxRetryDuration, minBackoff, } = this.config.retryConfig || {};
        return Object.assign(Object.assign(Object.assign(Object.assign(Object.assign({}, (maxAttempts ? { maxAttempts } : {})), (maxDoublings ? { maxDoublings } : {})), (maxRetryDuration
            ? { maxRetryDuration: this.buildGoogleDuration(maxRetryDuration) }
            : {})), (minBackoff
            ? { minBackoff: this.buildGoogleDuration(minBackoff) }
            : {})), (maxBackoff
            ? { maxBackoff: this.buildGoogleDuration(maxBackoff) }
            : {}));
    }
    buildGoogleDuration(milliseconds) {
        return {
            seconds: Math.floor(milliseconds / 1000),
            nanos: (milliseconds % 1000) * 1000 * 1000,
        };
    }
    buildGoogleTimestamp(date) {
        return { seconds: date.getTime() / 1000 };
    }
    parseGoogleDuration(duration) {
        if (!duration) {
            return undefined;
        }
        return (Number(duration.seconds || 0) * 1000 + (duration.nanos || 0) / 1000 / 1000);
    }
}
exports.CloudTasksQueue = CloudTasksQueue;
CloudTasksQueue.clients = new Map();
//# sourceMappingURL=queue.js.map