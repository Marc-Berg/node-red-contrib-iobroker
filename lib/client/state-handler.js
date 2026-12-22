/*!
 * State Handler for ioBroker WebSocket Client
 * Manages state subscriptions and requests
 */

class StateHandler {
    constructor(client) {
        this.client = client;
        this.subscriptions = new Map();
        this.pendingStateRequests = new Map();
    }

    async getState(stateId) {
        if (this.pendingStateRequests.has(stateId)) {
            this.client.log.debug(`Waiting for pending getState request for ${stateId}`);
            return await this.pendingStateRequests.get(stateId).promise;
        }

        const request = {};
        request.promise = new Promise((resolve, reject) => {
            request.resolve = resolve;
            request.reject = reject;
        });
        this.pendingStateRequests.set(stateId, request);
        const finish = (error, state) => {
            if (this.pendingStateRequests.get(stateId) !== request) return;
            clearTimeout(request.timeout);
            this.pendingStateRequests.delete(stateId);
            if (error) request.reject(error instanceof Error ? error : new Error(String(error)));
            else request.resolve(state);
        };
        request.timeout = setTimeout(() => finish(new Error(`getState timeout for ${stateId}`)), 8000);
        try {
            this.client.emit('getState', stateId, finish);
        } catch (error) {
            finish(error);
        }
        return await request.promise;
    }

    async subscribe(stateIdOrPattern, callback) {
        return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                reject(new Error(`Subscribe timeout for ${stateIdOrPattern}`));
            }, 5000);

            this.client.emit('subscribe', stateIdOrPattern, (err) => {
                clearTimeout(timeout);

                if (err) {
                    reject(new Error(err));
                } else {
                    this.subscriptions.set(stateIdOrPattern, {
                        callback: callback,
                        subscribedAt: Date.now()
                    });

                    this.client.log.debug(`Successfully subscribed to ${stateIdOrPattern}`);
                    resolve();
                }
            });
        });
    }

    async unsubscribe(stateIdOrPattern) {
        // Clean local bookkeeping immediately, regardless of backend outcome
        if (this.subscriptions.has(stateIdOrPattern)) {
            this.subscriptions.delete(stateIdOrPattern);
        }

        return new Promise((resolve) => {
            try {
                const timeout = setTimeout(() => {
                    // Timeout: resolve anyway to avoid blocking shutdowns
                    this.client.log.debug(`Unsubscribe timeout locally for ${stateIdOrPattern}`);
                    resolve();
                }, 2000);

                this.client.emit('unsubscribe', stateIdOrPattern, () => {
                    clearTimeout(timeout);
                    resolve();
                });
            } catch (e) {
                // If emit fails (client destroyed), resolve
                resolve();
            }
        });
    }

    clear() {
        for (const request of this.pendingStateRequests.values()) {
            clearTimeout(request.timeout);
            request.reject(new Error('Connection closed while waiting for getState'));
        }
        this.pendingStateRequests.clear();
    }

    destroy() {
        this.destroyed = true;

        this.clear();
        this.clearAllTimers();
        this.clearAllCollections();
        this.nullifyReferences();
    }

    clearAllTimers() {
        // StateHandler doesn't have timers currently
    }

    clearAllCollections() {
        if (this.subscriptions instanceof Map) {
            this.subscriptions.clear();
        }
        if (this.pendingStateRequests instanceof Map) {
            this.pendingStateRequests.clear();
        }
    }

    nullifyReferences() {
        this.client = null;
        this.subscriptions = null;
    }
}

module.exports = StateHandler;