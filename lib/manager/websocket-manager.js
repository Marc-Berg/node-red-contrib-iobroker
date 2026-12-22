/*!
 * WebSocket Manager for ioBroker Node-RED Integration
 * Orchestrates connection, operation, recovery and node management
 */

const { ConnectionManager } = require('./connection-manager');
const OperationManager = require('./operation-manager');
const RecoveryManager = require('./recovery-manager');
const NodeRegistry = require('./node-registry');
const { Logger } = require('../utils/logger');

class WebSocketManager {
    constructor() {
        this.connectionManager = new ConnectionManager();
        this.operationManager = new OperationManager(this.connectionManager);
        this.recoveryManager = new RecoveryManager(this.connectionManager);
        this.nodeRegistry = new NodeRegistry(this);

        this.coordinationState = new Map();
        this.lastSuccessfulConnection = new Map();
        this._resubscribingServers = new Set();
        this._pendingResubscriptions = new Map();

        this.setupManagerInteractions();

        // Note: We do NOT register for global process events (uncaughtException, unhandledRejection)
        // because this would interfere with other Node-RED modules and plugins.
        // Instead, errors should be handled locally within our own promise chains.

        this.log = new Logger('WebSocketManager');
    }

    isRecoveryInProgress(serverId) {
        const state = this.coordinationState.get(serverId);
        return state && state.recoveryInProgress;
    }

    setRecoveryInProgress(serverId, inProgress) {
        if (!this.coordinationState.has(serverId)) {
            this.coordinationState.set(serverId, {});
        }
        const state = this.coordinationState.get(serverId);
        state.recoveryInProgress = inProgress;

        if (inProgress) {
            state.recoveryStartTime = Date.now();
        } else {
            state.recoveryStartTime = null;
            if (this.connectionManager.isConnectionReady(serverId)) {
                this.lastSuccessfulConnection.set(serverId, Date.now());
            } else {
                this.lastSuccessfulConnection.delete(serverId);
            }
        }
    }

    wasRecentlySuccessful(serverId, withinMs = 30000) {
        const lastSuccess = this.lastSuccessfulConnection.get(serverId);
        if (!lastSuccess) return false;
        return (Date.now() - lastSuccess) < withinMs;
    }

    setupManagerInteractions() {
        // Give ConnectionManager reference to RecoveryManager for direct error delegation
        this.connectionManager.recoveryManager = this.recoveryManager;
        
        this.connectionManager.clearRecoveryCallbacksForServer = (serverId) => {
            this.nodeRegistry.clearRecoveryCallbacks(serverId);
        };

        this.connectionManager.cancelRecoveryForServer = (serverId) => {
            this.recoveryManager.cancelRetry(serverId);
            this.setRecoveryInProgress(serverId, false);
        };

        this.connectionManager.clearOperationQueueForServer = (serverId, error) => {
            this.operationManager.clearOperationQueue(serverId, error);
        };

        this.connectionManager.onClientReady = (serverId, client) => {
            this.handleClientReady(serverId, client);
        };

        this.connectionManager.onStateChange = (serverId, id, state) => {
            this.nodeRegistry.handleStateChange(serverId, id, state);
        };

        this.connectionManager.onObjectChange = (serverId, id, objectData, operation) => {
            this.nodeRegistry.handleObjectChange(serverId, id, objectData, operation);
        };

        this.connectionManager.onError = (serverId, error) => {
            if (!this.isRecoveryInProgress(serverId)) {
                this.setRecoveryInProgress(serverId, true);
                this.recoveryManager.handleConnectionError(serverId, error);
            } else {
                this.log.debug(`Recovery already in progress for ${serverId}, ignoring duplicate error`);
            }
        };

        this.connectionManager.onDisconnect = (serverId, error) => {
            if (!this.isRecoveryInProgress(serverId)) {
                this.setRecoveryInProgress(serverId, true);
                this.recoveryManager.handleConnectionError(serverId, error);
            } else {
                this.log.debug(`Recovery already in progress for ${serverId}, ignoring duplicate disconnect`);
            }
        };

        this.connectionManager.statusChangeCallback = (serverId, nodeStatus) => {
            this.nodeRegistry.updateNodeStatus(serverId, nodeStatus);

            if (nodeStatus === 'ready') {
                this.log.debug(`Processing queued operations for ${serverId} due to ready status`);
                this.operationManager.processQueuedOperations(serverId);
                this.setRecoveryInProgress(serverId, false);
            }

            if (nodeStatus === 'failed_permanently') {
                this.log.debug(`Clearing operation queue for ${serverId} due to permanent failure`);
                this.operationManager.clearOperationQueue(serverId, new Error('Authentication failed permanently'));
                this.setRecoveryInProgress(serverId, false);
            }
        };

        this.recoveryManager.onConnectionReady = (serverId, client) => {
            this.log.debug(`Recovery manager notified connection ready for ${serverId}`);
            this.operationManager.processQueuedOperations(serverId);
            this.setRecoveryInProgress(serverId, false);
        };

        this.recoveryManager.onRecoveryCallback = (serverId) => {
            this.log.debug(`Recovery manager executing callbacks for ${serverId}`);
            this.nodeRegistry.executeRecoveryCallbacks(serverId);
        };

        this.operationManager.onTriggerReconnection = (serverId) => {
            if (!this.isRecoveryInProgress(serverId)) {
                this.log.debug(`Operation manager requesting immediate retry for ${serverId}`);
                this.setRecoveryInProgress(serverId, true);
                this.recoveryManager.scheduleImmediateRetry(serverId);
            } else {
                this.log.debug(`Recovery already in progress for ${serverId}, operation manager request ignored`);
            }
        };
    }

    async handleClientReady(serverId, client) {
        const nodeCount = this.nodeRegistry.getRemainingNodesForServer(serverId);
        this.log.info(`Client ready for ${serverId} - processing ${nodeCount} nodes`);
        this.log.debug(`Force-syncing node statuses for ${serverId}`);
        this.nodeRegistry.syncAllNodeStatuses(serverId);
        this.log.debug(`Executing recovery callbacks for ${serverId}`);
        this.nodeRegistry.executeRecoveryCallbacks(serverId);

        if (this._resubscribingServers.has(serverId)) {
            this._pendingResubscriptions.set(serverId, client);
            this.recoveryManager.handleConnectionSuccess(serverId, client);
            return;
        }

        this._resubscribingServers.add(serverId);

        setTimeout(async () => {
            try {
                const currentState = this.connectionManager.getConnectionState(serverId);
                if (currentState !== 'connected' || this.connectionManager.connections?.get(serverId) !== client) {
                    this.log.warn(`Skipping resubscription for ${serverId} - state changed to ${currentState}`);
                    return;
                }

                this.log.info(`Starting resubscription process for ${serverId}`);

                // Clear per-server active/consolidated state so we rebuild subscriptions cleanly
                this.nodeRegistry.resetServerSubscriptions(serverId);

                await this.nodeRegistry.resubscribeStates(serverId, client);

                await new Promise(resolve => setTimeout(resolve, 100));
                if (this.connectionManager?.connections?.get(serverId) !== client || !client.isClientReady()) return;
                await this.nodeRegistry.resubscribeObjects(serverId, client);

                await new Promise(resolve => setTimeout(resolve, 100));
                if (this.connectionManager?.connections?.get(serverId) !== client || !client.isClientReady()) return;
                await this.nodeRegistry.resubscribeLogs(serverId, client);

                this.log.debug(`Final status sync for ${serverId} after resubscription`);
                this.nodeRegistry.syncAllNodeStatuses(serverId);

                if (client && client.sessionID) {
                    client.lastResubscriptionSessionID = client.sessionID;
                }

                this.log.info(`Resubscription process completed for ${serverId}`);
                this.setRecoveryInProgress(serverId, false);

            } catch (error) {
                this.log.error(`Resubscription error for ${serverId}: ${error.message}`);
            } finally {
                this._resubscribingServers.delete(serverId);
                const pending = this._pendingResubscriptions.get(serverId);
                this._pendingResubscriptions.delete(serverId);
                if (pending && pending !== client && this.connectionManager?.connections?.get(serverId) === pending && pending.isClientReady()) {
                    this.handleClientReady(serverId, pending);
                }
            }
        }, 50);

        this.recoveryManager.handleConnectionSuccess(serverId, client);
    }

    getServerId(config) {
        return this.connectionManager.getServerId(config);
    }

    getConnectionState(serverId) {
        return this.connectionManager.getConnectionState(serverId);
    }

    async getConnection(serverId, config) {
        return await this.connectionManager.getConnection(serverId, config);
    }

    async subscribe(nodeId, serverId, stateIdOrPattern, callback, config, isRecovery = false) {
        return await this.nodeRegistry.subscribe(nodeId, serverId, stateIdOrPattern, callback, config, isRecovery, this);
    }

    async subscribeMultiple(nodeId, serverId, stateIds, callback, config, isRecovery = false) {
        return await this.nodeRegistry.subscribeMultiple(nodeId, serverId, stateIds, callback, config, isRecovery, this);
    }

    async subscribeObjects(nodeId, serverId, objectIdOrPattern, callback, config, isRecovery = false) {
        return await this.nodeRegistry.subscribeObjects(nodeId, serverId, objectIdOrPattern, callback, config, isRecovery, this);
    }

    async registerForEvents(nodeId, serverId, callback, config, isRecovery = false) {
        return await this.nodeRegistry.registerForEvents(nodeId, serverId, callback, config, isRecovery, this);
    }

    async unsubscribe(nodeId, serverId, stateIdOrPattern) {
        return await this.nodeRegistry.unsubscribe(nodeId, serverId, stateIdOrPattern, this);
    }

    async unsubscribeMultiple(nodeId, serverId, stateIds) {
        return await this.nodeRegistry.unsubscribeMultiple(nodeId, serverId, stateIds, this);
    }

    async unsubscribeObjects(nodeId, serverId, objectIdOrPattern) {
        return await this.nodeRegistry.unsubscribeObjects(nodeId, serverId, objectIdOrPattern, this);
    }

    handleNodeUnregistered(serverId) {
        if (!serverId) {
            return;
        }

        const remainingNodes = this.recoveryManager.decrementNodeCount(serverId);
        if (remainingNodes === 0) {
            this.log.info(`No more nodes for ${serverId}, closing connection`);

            this.coordinationState.delete(serverId);
            this.lastSuccessfulConnection.delete(serverId);
            this.connectionManager.closeConnection(serverId);
        }
    }

    unregisterFromEvents(nodeId) {
        this.nodeRegistry.unregisterFromEvents(nodeId);
    }

    async forceServerSwitch(oldServerId, newServerId, newConfig) {
        this.log.info(`Force server switch requested: ${oldServerId} -> ${newServerId}`);

        this.coordinationState.delete(oldServerId);
        this.lastSuccessfulConnection.delete(oldServerId);

        return await this.connectionManager.forceServerSwitch(oldServerId, newServerId, newConfig);
    }

    async getState(serverId, stateId) {
        return await this.operationManager.getState(serverId, stateId);
    }

    async setState(serverId, stateId, value, ack = true, customTimestamp = null) {
        return await this.operationManager.setState(serverId, stateId, value, ack, customTimestamp);
    }

    async getStates(serverId, stateIds = null) {
        return await this.operationManager.getStates(serverId, stateIds);
    }

    async getObject(serverId, objectId) {
        return await this.operationManager.getObject(serverId, objectId);
    }

    async getObjects(serverId, pattern = '*', objectType = null) {
        return await this.operationManager.getObjects(serverId, pattern, objectType);
    }

    async setObject(serverId, objectId, objectDef) {
        return await this.operationManager.setObject(serverId, objectId, objectDef);
    }

    async delObject(serverId, objectId, maintenance = false) {
        return await this.operationManager.delObject(serverId, objectId, maintenance);
    }

    async delObjects(serverId, objectIdOrPattern, maintenance = false) {
        return await this.operationManager.delObjects(serverId, objectIdOrPattern, maintenance);
    }

    async getObjectView(serverId, designId, searchId, params = {}) {
        return await this.operationManager.getObjectView(serverId, designId, searchId, params);
    }

    async getHistory(serverId, historyAdapter, stateId, options) {
        return await this.operationManager.getHistory(serverId, historyAdapter, stateId, options);
    }

    async sendToAdapter(serverId, adapter, command, message, timeout = 10000) {
        return await this.operationManager.sendToAdapter(serverId, adapter, command, message, timeout);
    }

    async sendToHost(serverId, host, command, message, timeout = 10000) {
        return await this.operationManager.sendToHost(serverId, host, command, message, timeout);
    }

    async subscribeToLiveLogs(nodeId, serverId, callback, config, logLevel = 'info', isRecovery = false) {
        return await this.nodeRegistry.subscribeToLogs(nodeId, serverId, callback, config, logLevel, isRecovery, this);
    }

    async unsubscribeFromLiveLogs(nodeId, serverId) {
        return await this.nodeRegistry.unsubscribeFromLogs(nodeId, serverId, this);
    }

    getLogSubscriptionStats(serverId) {
        const client = this.connectionManager.connections.get(serverId);
        if (client && client.handlers && client.handlers['log']) {
            return {
                subscriptions: client.handlers['log'].length,
                serverId: serverId
            };
        }
        return {
            subscriptions: 0,
            serverId: serverId
        };
    }

    getConnectionStatus(serverId) {
        const connectionStatus = this.connectionManager.getConnectionStatus(serverId);
        const queueStatus = this.operationManager.getQueueStatus(serverId);
        const recoveryStatus = this.recoveryManager.getRecoveryStatus(serverId);
        const coordinationStatus = this.coordinationState.get(serverId) || {};
        const lastSuccess = this.lastSuccessfulConnection.get(serverId);

        return {
            ...connectionStatus,
            queuedOperations: queueStatus.queuedOperations,
            operations: queueStatus.operations,
            recovery: {
                ...recoveryStatus,
                coordinationInProgress: coordinationStatus.recoveryInProgress || false,
                recoveryStartTime: coordinationStatus.recoveryStartTime,
                lastSuccessfulConnection: lastSuccess,
                timeSinceLastSuccess: lastSuccess ? Date.now() - lastSuccess : null
            }
        };
    }

    async cleanup() {
        this.log.info('WebSocket Manager cleanup started');

        this.coordinationState.clear();
        this.lastSuccessfulConnection.clear();
        this._pendingResubscriptions.clear();

        this.log.debug('Cleaning up node registry...');
        this.nodeRegistry.cleanup();

        this.log.debug('Cleaning up recovery manager...');
        this.recoveryManager.cleanup();

        this.log.debug('Cleaning up operation manager...');
        this.operationManager.cleanup();

        this.log.debug('Cleaning up connection manager...');
        await this.connectionManager.cleanup();

        this.log.info('WebSocket Manager cleanup completed');
    }

    async destroy() {
        this.log.debug(`Destroying WebSocket Manager`);

        this.destroyed = true;

        await this.cleanup();
        this.removeAllEventListeners();
        this.clearAllCollections();
        this.nullifyReferences();

        this.log.debug(`WebSocket Manager destroyed completely`);
    }

    removeAllEventListeners() {
        if (!this.signalHandlers) {
            return;
        }

        const { sigterm, sigint } = this.signalHandlers;

        if (sigterm) {
            process.off ? process.off('SIGTERM', sigterm) : process.removeListener('SIGTERM', sigterm);
        }

        if (sigint) {
            process.off ? process.off('SIGINT', sigint) : process.removeListener('SIGINT', sigint);
        }
    }

    clearAllCollections() {
        if (this.coordinationState instanceof Map) {
            this.coordinationState.clear();
        }
        if (this.lastSuccessfulConnection instanceof Map) {
            this.lastSuccessfulConnection.clear();
        }
    }

    nullifyReferences() {
        this.connectionManager = null;
        this.operationManager = null;
        this.recoveryManager = null;
        this.nodeRegistry = null;
        this.coordinationState = null;
        this.lastSuccessfulConnection = null;
    }
}

const manager = new WebSocketManager();

const handleSigterm = () => {
    manager.log.info('SIGTERM received, starting graceful shutdown');
    manager.cleanup();
};

const handleSigint = () => {
    manager.log.info('SIGINT received, starting graceful shutdown');
    manager.cleanup();
};

manager.signalHandlers = { sigterm: handleSigterm, sigint: handleSigint };

process.on('SIGTERM', handleSigterm);
process.on('SIGINT', handleSigint);

module.exports = manager;