/*!
 * Operation Manager for ioBroker Node-RED Integration
 * Clean and simple with getObjectView optimization
 */

const { CONNECTION_STATES } = require('./connection-manager');
const { Logger } = require('../utils/logger');
const { ManagerHelpers } = require('../utils/manager-helpers');
const { PatternMatcher } = require('../utils/pattern-matcher');

class OperationManager {
    constructor(connectionManager) {
        this.connectionManager = connectionManager;
        this.operationQueues = new Map();
        this.queueProcessors = new Map();

        this.onTriggerReconnection = null;
        this.log = new Logger('OperationManager');

        this.queueProcessor = ManagerHelpers.createQueueProcessor(
            this.operationQueues,
            this.queueProcessors,
            this.log
        );

        this.timeoutHandler = ManagerHelpers.createTimeoutHandler(10000);
    }

    isImportantOperation(operationName) {
        const importantOperations = [
            'setState',
            'getState',
            'subscribe',
            'subscribeObjects',
            'subscribeToLogs',
            'sendTo',
            'getHistory'
        ];

        const operationBase = operationName.split('(')[0];
        return importantOperations.includes(operationBase);
    }

    async executeOperation(serverId, operation, operationName = 'operation') {
        if (this.destroyed || this.connectionManager.destroyed) {
            throw new Error(`Cannot execute ${operationName} for ${serverId}: manager destroyed`);
        }

        const isReady = this.connectionManager.isConnectionReady(serverId);
        const isUnsubscribeOp = /unsubscribe/i.test(operationName);

        // Best-effort fast path: don't queue or reconnect for unsubscribe-like operations
        // If the connection isn't ready, just return without error to avoid close timeouts
        if (!isReady && isUnsubscribeOp) {
            const state = this.connectionManager.getConnectionState(serverId);
            this.log.debug(`Skipping ${operationName} for ${serverId} - connection not ready (state: ${state})`);
            return;
        }

        if (isReady) {
            try {
                if (this.isImportantOperation(operationName)) {
                    this.log.info(`Executing ${operationName} for ${serverId}`);
                } else {
                    this.log.debug(`Executing ${operationName} for ${serverId}`);
                }

                const result = await operation();

                this.log.debug(`${operationName} completed for ${serverId}`);
                return result;
            } catch (error) {
                if ((operationName.includes('unsubscribe') || operationName.includes('Unsubscribe')) && 
                    error.message && error.message.includes('timeout') &&
                    (this.destroyed || this.connectionManager.destroyed)) {
                    this.log.debug(`${operationName} timeout during shutdown for ${serverId}, ignoring.`);
                    return;
                }
                
                this.log.error(`${operationName} failed for ${serverId}: ${error.message}`);
                throw error;
            }
        }

    const state = this.connectionManager.getConnectionState(serverId);

    if (state === CONNECTION_STATES.CONNECTING) {
            this.log.debug(`Queueing ${operationName} for ${serverId} - connection in progress`);
            return await this.queueProcessor.enqueue(serverId, operation, operationName);
        }

    if (state === CONNECTION_STATES.RETRY_SCHEDULED || state === CONNECTION_STATES.NETWORK_ERROR) {
            this.log.debug(`Queueing ${operationName} for ${serverId} - connection retry in progress`);
            return await this.queueProcessor.enqueue(serverId, operation, operationName, 15000);
        }

    if (state === CONNECTION_STATES.IDLE) {
            const storedConfig = this.connectionManager.getStoredConfig(serverId);
            if (storedConfig) {
                this.log.debug(`Triggering automatic reconnection for ${serverId} due to ${operationName}`);
                this.triggerReconnection(serverId);
                this.log.debug(`Queueing ${operationName} for ${serverId} - triggering reconnection`);
                return await this.queueProcessor.enqueue(serverId, operation, operationName, 15000);
            } else {
                this.log.debug(`No stored config for ${serverId} - cannot auto-reconnect`);
                throw new Error(`No ready connection for ${serverId} and no stored config for auto-reconnect`);
            }
        }

        throw new Error(`No ready connection for ${serverId} (state: ${state})`);
    }

    processQueuedOperations(serverId) {
        this.queueProcessor.processQueue(serverId);
    }

    clearOperationQueue(serverId, error) {
        this.queueProcessor.clearQueue(serverId, error);
    }

    triggerReconnection(serverId) {
        if (this.onTriggerReconnection) {
            this.onTriggerReconnection(serverId);
        }
    }

    createWriteOutcomeError(operationName, message, verification) {
        const error = new Error(message);
        error.code = verification === false
            ? 'WRITE_OUTCOME_NOT_APPLIED'
            : 'WRITE_OUTCOME_UNKNOWN';
        error.operationName = operationName;
        error.verification = verification;
        return error;
    }

    async verifyState(serverId, stateId, expectedValue, attempts = 3, delayMs = 250) {
        let observed = false;
        for (let attempt = 0; attempt < attempts; attempt++) {
            if (attempt > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
            try {
                const state = await this.getState(serverId, stateId);
                if (state && state.val === expectedValue) return true;
                observed = true;
            } catch (error) {
                this.log.debug(`State verification attempt ${attempt + 1} failed for ${stateId}: ${error.message}`);
            }
        }
        return observed ? false : null;
    }

    async verifyObject(serverId, objectId, expectedObject, absent = false) {
        try {
            const object = await this.getObject(serverId, objectId);
            if (absent) return object == null;
            if (!object || !expectedObject) return false;
            return Object.keys(expectedObject).every(key =>
                JSON.stringify(object[key]) === JSON.stringify(expectedObject[key]));
        } catch (error) {
            this.log.debug(`Object verification failed for ${objectId}: ${error.message}`);
            return null;
        }
    }

    async getState(serverId, stateId) {
        return await this.executeOperation(serverId, async () => {
            const client = this.connectionManager.connections.get(serverId);
            if (!client || !client.isClientReady()) {
                throw new Error(`No ready connection for ${serverId}`);
            }
            return await client.getState(stateId);
        }, `getState(${stateId})`);
    }

    async setState(serverId, stateId, value, ack = true, customTimestamp = null) {
        return await this.executeOperation(serverId, async () => {
            const client = this.connectionManager.connections.get(serverId);
            if (!client || !client.isClientReady()) {
                throw new Error(`No ready connection for ${serverId}`);
            }

            return new Promise((resolve, reject) => {
                let settled = false;
                const timeout = setTimeout(async () => {
                    if (settled) return;
                    const verified = await this.verifyState(serverId, stateId, value);
                    settled = true;
                    if (verified === true) {
                        resolve({ stateId, value, outcome: 'confirmed' });
                    } else {
                        reject(this.createWriteOutcomeError(
                            `setState(${stateId})`,
                            'Set state timeout; write outcome could not be confirmed',
                            verified
                        ));
                    }
                }, 8000);
                const timestamp = customTimestamp || Date.now();
                const state = { val: value, ack, from: 'system.adapter.node-red', ts: timestamp };

                client.emit('setState', stateId, state, (err) => {
                    clearTimeout(timeout);
                    if (settled) return;
                    settled = true;
                    if (err) {
                        reject(new Error(err));
                    } else {
                        resolve();
                    }
                });
            });
        }, `setState(${stateId})`);
    }

    async getStates(serverId, stateIds = null) {
        return await this.executeOperation(serverId, async () => {
            const client = this.connectionManager.connections.get(serverId);
            if (!client || !client.isClientReady()) {
                throw new Error(`No ready connection for ${serverId}`);
            }
            
            if (stateIds && Array.isArray(stateIds)) {
                // Bulk mode: get specific states
                const results = {};
                await Promise.all(stateIds.map(async (stateId) => {
                    try {
                        results[stateId] = await client.getState(stateId);
                    } catch (error) {
                        this.log.warn(`Failed to get state ${stateId}: ${error.message}`);
                        results[stateId] = null;
                    }
                }));
                return results;
            } else {
                // Legacy mode: get all states
                return this.timeoutHandler.withTimeout(
                    new Promise((resolve, reject) => {
                        client.emit('getStates', '*', (err, states) => {
                            if (err) {
                                reject(new Error(err));
                            } else {
                                resolve(states);
                            }
                        });
                    }),
                    15000,
                    'Get states timeout'
                );
            }
        }, stateIds ? `getStates([${stateIds.length} states])` : 'getStates');
    }

    async getObject(serverId, objectId) {
        return await this.executeOperation(serverId, async () => {
            const client = this.connectionManager.connections.get(serverId);
            if (!client || !client.isClientReady()) {
                throw new Error(`No ready connection for ${serverId}`);
            }

            return this.timeoutHandler.withTimeout(
                new Promise((resolve, reject) => {
                    client.emit('getObject', objectId, (err, obj) => {
                        if (err) {
                            reject(new Error(err));
                        } else {
                            resolve(obj);
                        }
                    });
                }),
                10000,
                'Get object timeout'
            );
        }, `getObject(${objectId})`);
    }

    async getObjects(serverId, pattern = '*', objectType = null) {
        return await this.executeOperation(serverId, async () => {
            const client = this.connectionManager.connections.get(serverId);
            if (!client || !client.isClientReady()) {
                throw new Error(`No ready connection for ${serverId}`);
            }

            this.log.debug(`getObjects called with pattern: ${pattern}, objectType: ${objectType}`);

            return this.timeoutHandler.withTimeout(
                new Promise((resolve, reject) => {
                    if (pattern && pattern.includes('*')) {
                        if (objectType) {
                            const viewParams = {};
                            if (pattern !== '*' && !pattern.includes('*')) {
                                viewParams.key = pattern;
                            }

                            client.emit('getObjectView', 'system', objectType, viewParams, (err, result) => {
                                if (err) {
                                    reject(new Error(err));
                                } else {
                                    const objects = this.processObjectViewResult(result, pattern, objectType);
                                    this.log.debug(`getObjectView: Found ${objects.length} objects for pattern: ${pattern}, type: ${objectType}`);
                                    resolve(objects);
                                }
                            });
                        } else {
                            const allTypes = ['state', 'channel', 'device', 'folder', 'adapter', 'instance', 'host', 'group', 'user', 'config', 'enum'];
                            const viewParams = {};

                            const promises = allTypes.map(type =>
                                new Promise((resolveType) => {
                                    client.emit('getObjectView', 'system', type, viewParams, (err, result) => {
                                        if (err) {
                                            this.log.debug(`getObjectView for ${type} failed: ${err}`);
                                            resolveType([]);
                                        } else {
                                            const objects = this.processObjectViewResult(result, pattern, type);
                                            this.log.debug(`getObjectView(${type}): ${objects.length} objects`);
                                            resolveType(objects);
                                        }
                                    });
                                })
                            );

                            Promise.all(promises).then(results => {
                                const allObjects = [];
                                for (const typeResults of results) {
                                    allObjects.push(...typeResults);
                                }
                                allObjects.sort((a, b) => (a._id || '').localeCompare(b._id || ''));
                                this.log.debug(`All types via getObjectView: ${allObjects.length} objects`);
                                resolve(allObjects);
                            }).catch(err => {
                                reject(new Error(`getObjectView for all types failed: ${err.message}`));
                            });
                        }
                    } else {
                        client.emit('getObject', pattern, (err, obj) => {
                            if (err) {
                                reject(new Error(err));
                            } else {
                                let result = obj ? [obj] : [];

                                if (objectType && obj && obj.type !== objectType) {
                                    result = [];
                                    this.log.debug(`Single object ${pattern} filtered out: found type '${obj.type}', wanted '${objectType}'`);
                                } else if (obj) {
                                    this.log.debug(`Single object ${pattern} matches: type '${obj.type}'`);
                                }

                                resolve(result);
                            }
                        });
                    }
                }),
                25000,
                'Get objects timeout'
            );
        }, `getObjects(${pattern}${objectType ? `, type: ${objectType}` : ''})`);
    }

    processObjectViewResult(result, pattern, objectType) {
        const objects = [];

        if (result && result.rows) {
            for (const row of result.rows) {
                if (row.value && row.value.type === objectType) {
                    const objectData = {
                        _id: row.id,
                        ...row.value
                    };

                    if (PatternMatcher.matches(row.id, pattern)) {
                        objects.push(objectData);
                    }
                }
            }
        }

        objects.sort((a, b) => (a._id || '').localeCompare(b._id || ''));
        return objects;
    }

    async getObjectView(serverId, designId, searchId, params = {}) {
        return await this.executeOperation(serverId, async () => {
            const client = this.connectionManager.connections.get(serverId);
            if (!client || !client.isClientReady()) {
                throw new Error(`No ready connection for ${serverId}`);
            }

            return this.timeoutHandler.withTimeout(
                new Promise((resolve, reject) => {
                    client.emit('getObjectView', designId, searchId, params, (err, result) => {
                        if (err) {
                            reject(new Error(err));
                        } else {
                            resolve(result);
                        }
                    });
                }),
                15000,
                'getObjectView timeout'
            );
        }, `getObjectView(${designId}, ${searchId})`);
    }

    filterObjectsByPattern(allObjects, pattern, objectType = null) {
        if (pattern === '*') {
            return this.filterObjectsByType(allObjects, objectType);
        }

        const filtered = {};
        if (allObjects && typeof allObjects === 'object') {
            for (const [objectId, objectData] of Object.entries(allObjects)) {
                if (objectData && PatternMatcher.matches(objectId, pattern)) {
                    filtered[objectId] = objectData;
                }
            }
        }

        if (objectType) {
            this.log.debug(`Pattern filtering matched ${Object.keys(filtered).length} objects for pattern '${pattern}'`);
        }

        return this.filterObjectsByType(filtered, objectType);
    }

    filterObjectsByType(allObjects, objectType = null) {
        const objects = [];
        if (allObjects && typeof allObjects === 'object') {
            let totalObjects = 0;
            let typeFiltered = 0;

            for (const [objectId, objectData] of Object.entries(allObjects)) {
                if (objectData) {
                    totalObjects++;
                    if (!objectType || objectData.type === objectType) {
                        objects.push({
                            _id: objectId,
                            ...objectData
                        });
                    } else {
                        typeFiltered++;
                    }
                }
            }

            if (objectType) {
                this.log.debug(`Type filtering: ${totalObjects} total objects, ${typeFiltered} filtered by type '${objectType}', ${objects.length} final results`);
            }
        }

        objects.sort((a, b) => (a._id || '').localeCompare(b._id || ''));
        return objects;
    }

    async setObject(serverId, objectId, objectDef) {
        return await this.executeOperation(serverId, async () => {
            const client = this.connectionManager.connections.get(serverId);
            if (!client || !client.isClientReady()) {
                throw new Error(`No ready connection for ${serverId}`);
            }

            return new Promise((resolve, reject) => {
                let settled = false;
                const timeout = setTimeout(async () => {
                    if (settled) return;
                    const verified = await this.verifyObject(serverId, objectId, objectDef);
                    settled = true;
                    if (verified === true) {
                        resolve({ objectId, outcome: 'confirmed' });
                    } else {
                        reject(this.createWriteOutcomeError(
                            `setObject(${objectId})`,
                            'Set object timeout; write outcome could not be confirmed',
                            verified
                        ));
                    }
                }, 10000);
                client.emit('setObject', objectId, objectDef, (err) => {
                    clearTimeout(timeout);
                    if (settled) return;
                    settled = true;
                    if (err) reject(new Error(err));
                    else resolve();
                });
            });
        }, `setObject(${objectId})`);
    }

    async delObject(serverId, objectId, maintenance = false) {
        return await this.executeOperation(serverId, async () => {
            const client = this.connectionManager.connections.get(serverId);
            if (!client || !client.isClientReady()) {
                throw new Error(`No ready connection for ${serverId}`);
            }

            const options = maintenance ? { maintenance: true } : {};

            return new Promise((resolve, reject) => {
                let settled = false;
                const timeout = setTimeout(async () => {
                    if (settled) return;
                    const verified = await this.verifyObject(serverId, objectId, null, true);
                    settled = true;
                    if (verified === true) {
                        resolve({ objectId, outcome: 'confirmed' });
                    } else {
                        reject(this.createWriteOutcomeError(
                            `delObject(${objectId})`,
                            'Delete object timeout; delete outcome could not be confirmed',
                            verified
                        ));
                    }
                }, 10000);
                client.emit('delObject', objectId, options, (err) => {
                    clearTimeout(timeout);
                    if (settled) return;
                    settled = true;
                    if (err) reject(new Error(err));
                    else resolve();
                });
            });
        }, `delObject(${objectId})`);
    }

    async delObjects(serverId, objectIdOrPattern, maintenance = false) {
        return await this.executeOperation(serverId, async () => {
            const client = this.connectionManager.connections.get(serverId);
            if (!client || !client.isClientReady()) {
                throw new Error(`No ready connection for ${serverId}`);
            }

            const options = {
                recursive: true,
                ...(maintenance ? { maintenance: true } : {})
            };

            return this.timeoutHandler.withTimeout(
                new Promise((resolve, reject) => {
                    client.emit('delObjects', objectIdOrPattern, options, (err) => {
                        if (err) {
                            reject(new Error(err));
                        } else {
                            resolve();
                        }
                    });
                }),
                15000,
                'Delete objects timeout; delete outcome is unknown'
            );
        }, `delObjects(${objectIdOrPattern})`);
    }

    async getHistory(serverId, historyAdapter, stateId, options) {
        return await this.executeOperation(serverId, async () => {
            const client = this.connectionManager.connections.get(serverId);
            if (!client || !client.isClientReady()) {
                throw new Error(`No ready connection for ${serverId}`);
            }

            return this.timeoutHandler.withTimeout(
                new Promise((resolve, reject) => {
                    client.emit('sendTo', historyAdapter, 'getHistory', {
                        id: stateId,
                        options: options
                    }, (result) => {
                        if (result && result.error) {
                            reject(new Error(`History query failed: ${result.error}`));
                        } else if (result && result.result) {
                            resolve(result.result);
                        } else {
                            resolve(result || []);
                        }
                    });
                }),
                30000,
                'History query timeout'
            );
        }, `getHistory(${stateId})`);
    }

    async subscribe(serverId, stateIdOrPattern, callback) {
        return await this.executeOperation(serverId, async () => {
            const client = this.connectionManager.connections.get(serverId);
            if (!client || !client.isClientReady()) {
                throw new Error(`No ready connection for ${serverId}`);
            }

            return this.timeoutHandler.withTimeout(
                new Promise((resolve, reject) => {
                    client.emit('subscribe', stateIdOrPattern, (err) => {
                        if (err) {
                            reject(new Error(err));
                        } else {
                            resolve();
                        }
                    });
                }),
                5000,
                `Subscribe timeout for ${stateIdOrPattern}`
            );
        }, `subscribe(${stateIdOrPattern})`);
    }

    async unsubscribe(serverId, stateIdOrPattern) {
        return await this.executeOperation(serverId, async () => {
            const client = this.connectionManager.connections.get(serverId);
            if (!client || !client.isClientReady() || client.destroyed || !client.connected || !client.socket) {
                this.log.debug(`Skipping unsubscribe for ${serverId} - client not available or destroyed`);
                return;
            }

            return this.timeoutHandler.withTimeout(
                new Promise((resolve) => {
                    try {
                        client.emit('unsubscribe', stateIdOrPattern, () => {
                            resolve();
                        });
                    } catch (error) {
                        this.log.debug(`Unsubscribe emit failed for ${serverId}: ${error.message}`);
                        resolve();
                    }
                }),
                2000,
                `Unsubscribe timeout for ${stateIdOrPattern}`
            );
        }, `unsubscribe(${stateIdOrPattern})`);
    }

    async subscribeObjects(serverId, objectIdOrPattern, callback) {
        return await this.executeOperation(serverId, async () => {
            const client = this.connectionManager.connections.get(serverId);
            if (!client || !client.isClientReady()) {
                throw new Error(`No ready connection for ${serverId}`);
            }

            return this.timeoutHandler.withTimeout(
                new Promise((resolve, reject) => {
                    client.emit('subscribeObjects', objectIdOrPattern, (err) => {
                        if (err) {
                            reject(new Error(err));
                        } else {
                            resolve();
                        }
                    });
                }),
                5000,
                `Object subscribe timeout for ${objectIdOrPattern}`
            );
        }, `subscribeObjects(${objectIdOrPattern})`);
    }

    async unsubscribeObjects(serverId, objectIdOrPattern) {
        return await this.executeOperation(serverId, async () => {
            const client = this.connectionManager.connections.get(serverId);
            if (!client || !client.isClientReady() || client.destroyed || !client.connected || !client.socket) {
                this.log.debug(`Skipping object unsubscribe for ${serverId} - client not available or destroyed`);
                return;
            }

            return this.timeoutHandler.withTimeout(
                new Promise((resolve, reject) => {
                    client.emit('unsubscribeObjects', objectIdOrPattern, err => {
                        if (err) reject(new Error(err));
                        else resolve();
                    });
                }),
                2000,
                `Unsubscribe objects timeout for ${objectIdOrPattern}`
            );
        }, `unsubscribeObjects(${objectIdOrPattern})`);
    }

    async subscribeToLogs(serverId, logLevel = 'info', callback) {
        return await this.executeOperation(serverId, async () => {
            const client = this.connectionManager.connections.get(serverId);
            if (!client || !client.isClientReady()) {
                throw new Error(`No ready connection for ${serverId}`);
            }

            return this.timeoutHandler.withTimeout(
                new Promise((resolve, reject) => {
                    client.emit('requireLog', true, (err) => {
                        if (err) {
                            reject(new Error(err));
                        } else {
                            if (!client.handlers['log'] || client.handlers['log'].length === 0) {
                                client.on('log', callback);
                            }
                            resolve();
                        }
                    });
                }),
                5000,
                `Log subscribe timeout for level ${logLevel}`
            );
        }, `subscribeToLogs(${logLevel})`);
    }

    async unsubscribeFromLogs(serverId) {
        return await this.executeOperation(serverId, async () => {
            const client = this.connectionManager.connections.get(serverId);
            if (!client || !client.isClientReady() || client.destroyed || !client.connected || !client.socket) {
                this.log.debug(`Skipping log unsubscribe for ${serverId} - client not available or destroyed`);
                return;
            }

            return this.timeoutHandler.withTimeout(
                new Promise((resolve, reject) => {
                    client.emit('requireLog', false, err => {
                        if (err) {
                            reject(new Error(err));
                        } else {
                            if (client.handlers && client.handlers['log']) {
                                client.handlers['log'] = [];
                            }
                            resolve();
                        }
                    });
                }),
                3000,
                'Unsubscribe from logs timeout'
            );
        }, `unsubscribeFromLogs`);
    }

    getQueueStatus(serverId) {
        return this.queueProcessor.getQueueStatus(serverId);
    }

    async sendToAdapter(serverId, adapter, command, message, timeout = 10000) {
        return await this.executeOperation(serverId, async () => {
            const client = this.connectionManager.connections.get(serverId);
            if (!client || !client.isClientReady()) {
                throw new Error(`No ready connection for ${serverId}`);
            }

            return new Promise((resolve, reject) => {
                if (timeout === null) {
                    try {
                        if (command && command.trim()) {
                            client.emit('sendTo', adapter, command, message);
                            this.log.debug(`Fire-and-forget sendTo: ${adapter}.${command}`);
                        } else {
                            client.emit('sendTo', adapter, message);
                            this.log.debug(`Fire-and-forget sendTo: ${adapter} (no command)`);
                        }
                        resolve(null);
                    } catch (error) {
                        reject(error);
                    }
                } else {
                    const timeoutHandle = setTimeout(() => {
                        reject(new Error(`SendTo timeout after ${timeout}ms; command outcome is unknown`));
                    }, timeout);

                    const callback = (result) => {
                        clearTimeout(timeoutHandle);
                        this.log.debug(`SendTo response received from ${adapter}`);
                        resolve(result);
                    };

                    try {
                        if (command && command.trim()) {
                            client.emit('sendTo', adapter, command, message, callback);
                            this.log.debug(`SendTo with response: ${adapter}.${command} - waiting for response`);
                        } else {
                            client.emit('sendTo', adapter, message, callback);
                            this.log.debug(`SendTo with response: ${adapter} (no command) - waiting for response`);
                        }
                    } catch (error) {
                        clearTimeout(timeoutHandle);
                        reject(error);
                    }
                }
            });
        }, `sendTo(${adapter}${command ? `, ${command}` : ''})`);
    }

    async sendToHost(serverId, host, command, message, timeout = 10000) {
        return await this.executeOperation(serverId, async () => {
            const client = this.connectionManager.connections.get(serverId);
            if (!client || !client.isClientReady()) {
                throw new Error(`No ready connection for ${serverId}`);
            }

            return new Promise((resolve, reject) => {
                if (timeout === null) {
                    try {
                        client.emit('sendToHost', host, command, message);
                        this.log.debug(`Fire-and-forget sendToHost: ${host}.${command}`);
                        resolve(null);
                    } catch (error) {
                        reject(error);
                    }
                } else {
                    const timeoutHandle = setTimeout(() => {
                        reject(new Error(`sendToHost timeout after ${timeout}ms; command outcome is unknown`));
                    }, timeout);

                    const callback = (result) => {
                        clearTimeout(timeoutHandle);
                        this.log.debug(`sendToHost response received from ${host}`);
                        resolve(result);
                    };

                    try {
                        client.emit('sendToHost', host, command, message, callback);
                        this.log.debug(`sendToHost with response: ${host}.${command} - waiting for response`);
                    } catch (error) {
                        clearTimeout(timeoutHandle);
                        reject(error);
                    }
                }
            });
        }, `sendToHost(${host}${command ? `, ${command}` : ''})`);
    }

    cleanupServer(serverId) {
        this.queueProcessor.clearQueue(serverId, new Error('Server cleanup'));
        this.queueProcessors.delete(serverId);
    }

    cleanup() {
        this.destroyed = true;

        const cleanupHandler = ManagerHelpers.createCleanupHandler('OperationManager', [
            {
                name: 'Operation queues',
                cleanup: () => {
                    for (const [serverId] of this.operationQueues) {
                        this.queueProcessor.clearQueue(serverId, new Error('Manager cleanup'));
                    }
                    this.operationQueues.clear();
                }
            },
            {
                name: 'Queue processors',
                cleanup: () => {
                    this.queueProcessors.clear();
                }
            }
        ]);

        cleanupHandler();
    }

    destroy() {
        this.log.debug(`Destroying OperationManager`);
        this.cleanup();
        this.log.debug(`OperationManager destroyed completely`);
    }

    clearAllTimers() {
        for (const [serverId, queue] of this.operationQueues) {
            if (Array.isArray(queue)) {
                queue.forEach(queueItem => {
                    if (queueItem && queueItem.timeoutId) {
                        clearTimeout(queueItem.timeoutId);
                    }
                });
            }
        }
    }

    removeAllEventListeners() {
        this.onTriggerReconnection = null;
    }

    clearAllCollections() {
        for (const [serverId] of this.operationQueues) {
            this.clearOperationQueue(serverId, new Error('Manager cleanup'));
        }

        if (this.operationQueues instanceof Map) {
            this.operationQueues.clear();
        }
        if (this.queueProcessors instanceof Map) {
            this.queueProcessors.clear();
        }
    }

    nullifyReferences() {
        this.connectionManager = null;
        this.operationQueues = null;
        this.queueProcessors = null;
        this.onTriggerReconnection = null;
        this.queueProcessor = null;
        this.operationExecutor = null;
        this.timeoutHandler = null;
    }
}

module.exports = OperationManager;