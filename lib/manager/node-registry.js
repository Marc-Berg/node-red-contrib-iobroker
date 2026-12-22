/*!
 * Node Registry for WebSocket Manager
 * Delayed subscription with intelligent pattern consolidation
 */

const { ErrorClassifier } = require('../utils/error-classifier');
const { Logger } = require('../utils/logger');
const { PatternMatcher } = require('../utils/pattern-matcher');

class NodeRegistry {
    constructor(manager) {
        this.manager = manager;
        this.subscriptions = new Map();
        this.objectSubscriptions = new Map();
        this.callbacks = new Map();
        this.objectCallbacks = new Map();
        this.eventNodes = new Map();
        this.nodeRegistrations = new Map();
        this.recoveryCallbacks = new Map();
        this.pendingInitialValues = new Map();
        this.multipleStateSubscriptions = new Map();
        this.sharedSubscriptionTasks = new Map();
        this.activeSharedSubscriptions = new Map();
        this.sharedRetryTimers = new Map();
    // Track actually active WS subscriptions to avoid duplicate subscribe emits
    this.activeWsSubscriptions = new Map(); // serverId -> Set(pattern)
        
        // Delayed subscription system
        this.subscriptionQueue = new Map(); // serverId -> Array of subscription requests
        this.consolidationTimers = new Map(); // serverId -> timeout handle
        this.processingSubscriptions = new Set();
        this.CONSOLIDATION_DELAY = 100; // ms - wait for more subscriptions
        
        // Pattern consolidation tracking
        this.consolidatedPatterns = new Map(); // serverId -> Set of actually subscribed patterns
        this.patternMapping = new Map(); // serverId -> Map(requestedPattern -> actualSubscribedPattern)
        
        this.log = new Logger('NodeRegistry');
    }

    // Reset per-server subscription tracking so a fresh connection rebuilds WS subscriptions
    resetServerSubscriptions(serverId) {
        this.activeWsSubscriptions.set(serverId, new Set());
        this.consolidatedPatterns.delete(serverId);
        this.patternMapping.delete(serverId);
        this.log.debug(`Reset subscription tracking for ${serverId} (active, consolidated, mapping cleared)`);
    }

    // Ensure a Set exists for tracking active WebSocket subscriptions per server
    getActiveSet(serverId) {
        if (!this.activeWsSubscriptions.has(serverId)) {
            this.activeWsSubscriptions.set(serverId, new Set());
        }
        return this.activeWsSubscriptions.get(serverId);
    }

    // Check if a pattern is covered by any existing pattern
    isPatternCovered(newPattern, existingPatterns) {
        for (const existingPattern of existingPatterns) {
            if (this.patternCovers(existingPattern, newPattern)) {
                this.log.debug(`Pattern ${newPattern} is covered by existing pattern ${existingPattern}`);
                return { covered: true, coveringPattern: existingPattern };
            }
        }
        return { covered: false };
    }

    // Check if pattern A covers pattern B
    patternCovers(patternA, patternB) {
        // Exact match
        if (patternA === patternB) {
            return true;
        }

        // If patternA doesn't contain wildcards, it can't cover anything else
        if (!patternA.includes('*')) {
            return false;
        }

        // If patternB doesn't contain wildcards, check if it matches patternA
        if (!patternB.includes('*')) {
            return PatternMatcher.matches(patternB, patternA);
        }

        return false;
    }

    // Consolidate patterns to minimize WebSocket subscriptions
    consolidatePatterns(serverId, newPatterns) {
        if (!this.consolidatedPatterns.has(serverId)) {
            this.consolidatedPatterns.set(serverId, new Set());
            this.patternMapping.set(serverId, new Map());
        }

        const consolidatedPatterns = this.consolidatedPatterns.get(serverId);
        const patternMapping = this.patternMapping.get(serverId);
        
        const patternsToSubscribe = new Set(consolidatedPatterns);
        const newMappings = new Map();

        this.log.info(`Consolidating ${newPatterns.length} patterns for ${serverId}`);
        this.log.debug(`New patterns: ${newPatterns.join(', ')}`);
        this.log.debug(`Existing consolidated patterns: ${Array.from(consolidatedPatterns).join(', ')}`);

        for (const newPattern of newPatterns) {
            // Check if this pattern is covered by existing patterns
            const coverageCheck = this.isPatternCovered(newPattern, patternsToSubscribe);
            
            if (coverageCheck.covered) {
                // Pattern is covered, map it to the covering pattern
                newMappings.set(newPattern, coverageCheck.coveringPattern);
                this.log.info(`Pattern ${newPattern} covered by ${coverageCheck.coveringPattern}, no WebSocket subscription needed`);
            } else {
                // Pattern needs its own subscription
                patternsToSubscribe.add(newPattern);
                newMappings.set(newPattern, newPattern);
                
                // Check if this new pattern makes any existing patterns redundant
                const redundantPatterns = [];
                for (const existingPattern of patternsToSubscribe) {
                    if (existingPattern !== newPattern && this.patternCovers(newPattern, existingPattern)) {
                        redundantPatterns.push(existingPattern);
                    }
                }
                
                // Remove redundant patterns and update mappings
                for (const redundantPattern of redundantPatterns) {
                    patternsToSubscribe.delete(redundantPattern);
                    
                    // Update all mappings that pointed to the redundant pattern
                    for (const [mappedPattern, targetPattern] of newMappings) {
                        if (targetPattern === redundantPattern) {
                            newMappings.set(mappedPattern, newPattern);
                        }
                    }
                    for (const [mappedPattern, targetPattern] of patternMapping) {
                        if (targetPattern === redundantPattern) {
                            patternMapping.set(mappedPattern, newPattern);
                        }
                    }
                    
                    this.log.info(`Pattern ${newPattern} makes ${redundantPattern} redundant`);
                }
                
                this.log.info(`Pattern ${newPattern} needs WebSocket subscription`);
            }
        }

        // Update mappings
        for (const [pattern, target] of newMappings) {
            patternMapping.set(pattern, target);
        }

        // Update consolidated patterns
        this.consolidatedPatterns.set(serverId, patternsToSubscribe);

        const result = {
            patternsToSubscribe: Array.from(patternsToSubscribe),
            patternMapping: new Map(patternMapping)
        };

        this.log.info(`Pattern consolidation result for ${serverId}:`);
        this.log.info(`- Patterns to subscribe: ${result.patternsToSubscribe.join(', ')}`);
        this.log.debug(`- Pattern mappings: ${Array.from(result.patternMapping.entries()).map(([k,v]) => `${k}->${v}`).join(', ')}`);

        return result;
    }

    // Queue a subscription request for delayed processing
    queueSubscription(serverId, request) {
        if (!this.subscriptionQueue.has(serverId)) {
            this.subscriptionQueue.set(serverId, []);
        }
        this.subscriptionQueue.get(serverId).push(request);
        
        this.log.debug(`Queued subscription for ${serverId}: ${request.pattern} (${request.type})`);
    }

    // Schedule or reschedule consolidation for a server
    scheduleConsolidation(serverId, manager, delay = this.CONSOLIDATION_DELAY) {
        if (this.closed) return;
        // Clear existing timer
        if (this.consolidationTimers.has(serverId)) {
            clearTimeout(this.consolidationTimers.get(serverId));
        }

        // Schedule new consolidation
        const timer = setTimeout(() => {
            if (this.consolidationTimers.get(serverId) === timer) {
                this.consolidationTimers.delete(serverId);
            }
            this.executeConsolidatedSubscription(serverId, manager)
                .catch(error => {
                    this.log.error(`Consolidated subscription failed for ${serverId}: ${error.message}`);
                });
        }, delay);
        
        this.consolidationTimers.set(serverId, timer);
        this.log.debug(`Scheduled consolidation for ${serverId} in ${this.CONSOLIDATION_DELAY}ms`);
    }

    // Execute consolidated subscription after delay
    async executeConsolidatedSubscription(serverId, manager) {
        const pending = this.subscriptionQueue.get(serverId);
        if (!pending || pending.length === 0 || this.processingSubscriptions.has(serverId)) {
            this.log.debug(`No queued subscriptions for ${serverId}`);
            return;
        }
        this.consolidationTimers.delete(serverId);
        this.processingSubscriptions.add(serverId);
        const queue = pending.splice(0);

        this.log.info(`Executing consolidated subscription for ${serverId} with ${queue.length} queued requests`);

        try {
            // Extract all patterns from queue
            const allPatterns = queue.map(req => req.pattern);
            
            // Consolidate patterns
            const consolidationResult = this.consolidatePatterns(serverId, allPatterns);
            
            // Subscribe to consolidated patterns only, skipping ones already active
            const active = this.getActiveSet(serverId);
            const desired = new Set(consolidationResult.patternsToSubscribe);

            // Ensure subscriptions for desired consolidated patterns
            for (const pattern of consolidationResult.patternsToSubscribe) {
                try {
                    if (active.has(pattern)) {
                        this.log.debug(`Consolidated pattern already active, skipping subscribe: ${pattern}`);
                        continue;
                    }
                    await manager.operationManager.subscribe(serverId, pattern,
                        (id, state) => this.handleStateChange(serverId, id, state));
                    active.add(pattern);
                    this.log.debug(`Successfully subscribed to consolidated pattern: ${pattern}`);
                } catch (error) {
                    this.log.error(`Failed to subscribe to pattern ${pattern}: ${error.message}`);
                }
            }

            // Keep existing subscriptions until their replacements are active.
            if (Array.from(desired).every(pattern => active.has(pattern))) {
                for (const pattern of Array.from(active)) {
                    if (!desired.has(pattern)) {
                        try {
                            await manager.operationManager.unsubscribe(serverId, pattern);
                            active.delete(pattern);
                        } catch (error) {
                            this.log.error(`Failed to unsubscribe obsolete pattern ${pattern}: ${error.message}`);
                        }
                    }
                }
            }

            // Process all queued nodes
            this.processQueuedNodes(serverId, queue, consolidationResult);

            for (const request of queue) {
                const target = consolidationResult.patternMapping.get(request.pattern);
                if (!active.has(target) && this.callbacks.get(request.nodeId) === request.callback) {
                    this.queueSubscription(serverId, request);
                } else if (!this.hasStateRequest(serverId, request.pattern)) {
                    await this.releaseStatePatterns(serverId, [request.pattern], manager);
                }
            }
            
        } catch (error) {
            this.log.error(`Consolidated subscription execution failed for ${serverId}: ${error.message}`);
            
            // On error, try individual subscriptions as fallback
            for (const request of queue) {
                if (this.callbacks.get(request.nodeId) === request.callback) {
                    this.queueSubscription(serverId, request);
                    if (request.callback.updateStatus) request.callback.updateStatus('retrying');
                }
            }
        } finally {
            this.processingSubscriptions.delete(serverId);
            this.reconcileStateMappings(serverId);
            const remaining = this.subscriptionQueue.get(serverId);
            if (remaining && remaining.length && !this.consolidationTimers.has(serverId)) {
                this.scheduleConsolidation(serverId, manager, 1000);
            } else if (remaining && !remaining.length) {
                this.subscriptionQueue.delete(serverId);
            }
        }
    }

    // Process all queued nodes after successful consolidation
    processQueuedNodes(serverId, queue, consolidationResult) {
        const processedNodes = new Set();
        for (const request of queue) {
            try {
                if (this.callbacks.get(request.nodeId) !== request.callback || processedNodes.has(request.nodeId)) continue;
                const active = this.getActiveSet(serverId);
                const info = this.multipleStateSubscriptions.get(request.nodeId);
                const patterns = info ? info.originalStates : [request.pattern];
                const ready = patterns.every(pattern => active.has(consolidationResult.patternMapping.get(pattern)));
                if (!ready) {
                    if (request.callback.updateStatus) request.callback.updateStatus('retrying');
                    continue;
                }
                // Register node and callback
                this.registerNode(request.nodeId, serverId, request.type);
                this.callbacks.set(request.nodeId, request.callback);

                // Add to appropriate subscription tracking
                if (request.type === 'single') {
                    if (!this.subscriptions.has(request.pattern)) {
                        this.subscriptions.set(request.pattern, new Set());
                    }
                    this.subscriptions.get(request.pattern).add(request.nodeId);
                } else if (request.type === 'multiple') {
                    // Group by node for multiple states
                    let multipleInfo = this.multipleStateSubscriptions.get(request.nodeId);
                    if (!multipleInfo) {
                        multipleInfo = {
                            subscribedStates: new Set(),
                            originalStates: [],
                            serverId: serverId
                        };
                        this.multipleStateSubscriptions.set(request.nodeId, multipleInfo);
                    }
                    for (const pattern of multipleInfo.originalStates) {
                        multipleInfo.subscribedStates.add(pattern);
                    }
                }
                processedNodes.add(request.nodeId);

                // Update node status and call callbacks
                if (request.callback.updateStatus) {
                    request.callback.updateStatus('ready');
                }
                if (request.callback.onSubscribed) {
                    request.callback.onSubscribed();
                }

                this.log.debug(`Processed queued node ${request.nodeId} for pattern ${request.pattern}`);

            } catch (error) {
                this.log.error(`Failed to process queued node ${request.nodeId}: ${error.message}`);
            }
        }
    }

    // Fallback to individual subscriptions if consolidation fails
    async fallbackToIndividualSubscriptions(serverId, queue, manager) {
        this.log.warn(`Falling back to individual subscriptions for ${serverId}`);
        
        for (const request of queue) {
            try {
                await manager.operationManager.subscribe(serverId, request.pattern, 
                    (id, state) => this.handleStateChange(serverId, id, state));
                
                // Process node normally
                this.registerNode(request.nodeId, serverId, request.type);
                this.callbacks.set(request.nodeId, request.callback);
                
                if (request.callback.updateStatus) {
                    request.callback.updateStatus('ready');
                }
                if (request.callback.onSubscribed) {
                    request.callback.onSubscribed();
                }
                
            } catch (error) {
                this.log.error(`Fallback subscription failed for ${request.nodeId}: ${error.message}`);
            }
        }
    }

    async subscribeMultiple(nodeId, serverId, stateIds, callback, config, isRecovery = false, manager) {
        this.registerNode(nodeId, serverId, 'subscribeMultiple');
        this.callbacks.set(nodeId, callback);
        this.multipleStateSubscriptions.set(nodeId, {
            subscribedStates: new Set(stateIds),
            originalStates: [...stateIds],
            serverId
        });
        try {
            const client = await manager.getConnection(serverId, config);
            if (this.callbacks.get(nodeId) !== callback) return [];
            
            const connectionStatus = manager.connectionManager.getConnectionStatus(serverId);
            const isClientReady = client && client.isClientReady && client.isClientReady();

            this.log.debug(`Node ${nodeId} multiple subscription - Connection ready: ${connectionStatus.ready}, Client ready: ${isClientReady}`);

            if (connectionStatus.ready && isClientReady) {
                // Queue each state for consolidation instead of immediate subscription
                stateIds.forEach(stateId => {
                    this.queueSubscription(serverId, {
                        nodeId: nodeId,
                        pattern: stateId,
                        callback: callback,
                        type: 'multiple'
                    });
                });

                // Schedule consolidation
                this.scheduleConsolidation(serverId, manager);

                this.log.info(`Node ${nodeId} queued for multiple state subscription to ${serverId} (${stateIds.length} states - will be consolidated)`);

                // Load initial values if needed
                if (callback.wantsInitialValue && stateIds.length > 0) {
                    this.loadInitialValuesParallel(nodeId, serverId, stateIds, callback, client);
                }
            } else {
                // Connection not ready - register for later processing
                if (callback.updateStatus) {
                    callback.updateStatus('connecting');
                    this.log.debug(`Node ${nodeId} set to connecting status - will get ready update later`);
                }

                if (callback.wantsInitialValue) {
                    this.registerPendingInitialValues(serverId, nodeId, stateIds);
                }
            }

            return stateIds; // Return all as "successful"

        } catch (error) {
            if (this.callbacks.get(nodeId) !== callback) throw error;
            const connectionState = manager.connectionManager.getConnectionState(serverId);
            const isAuthError = error.message.includes('Authentication failed') || error.message.includes('not possible in state: auth_failed') || ErrorClassifier.isCertificateError(error.message);
            const isNetworkError = connectionState === 'network_error' || connectionState === 'retry_scheduled';
            
            // Only log subscribe errors if not caused by known connection issues
            if (!isAuthError && !isNetworkError) {
                this.log.error(`Multiple subscribe failed for node ${nodeId}: ${error.message}`);
            } else {
                this.log.debug(`Multiple subscribe skipped for node ${nodeId} (connection state: ${connectionState})`);
            }

            if (callback.updateStatus) {
                if (isAuthError || connectionState === 'auth_failed') {
                    callback.updateStatus('failed_permanently');
                } else if (error.message.includes('not possible in state')) {
                    callback.updateStatus('retrying');
                } else {
                    callback.updateStatus('retrying');
                }
            }

            if (callback.wantsInitialValue) {
                this.registerPendingInitialValues(serverId, nodeId, stateIds);
            }
            throw error;
        }
    }

    async subscribe(nodeId, serverId, stateIdOrPattern, callback, config, isRecovery = false, manager) {
        this.registerNode(nodeId, serverId, 'subscribe');
        this.callbacks.set(nodeId, callback);
        if (!this.subscriptions.has(stateIdOrPattern)) {
            this.subscriptions.set(stateIdOrPattern, new Set());
        }
        this.subscriptions.get(stateIdOrPattern).add(nodeId);
        try {
            const client = await manager.getConnection(serverId, config);
            if (this.callbacks.get(nodeId) !== callback) return;
            
            const connectionStatus = manager.connectionManager.getConnectionStatus(serverId);
            const isClientReady = client && client.isClientReady && client.isClientReady();

            this.log.debug(`Node ${nodeId} registration - Connection ready: ${connectionStatus.ready}, Client ready: ${isClientReady}`);

            if (connectionStatus.ready && isClientReady) {
                // Queue for consolidation instead of immediate subscription
                this.queueSubscription(serverId, {
                    nodeId: nodeId,
                    pattern: stateIdOrPattern,
                    callback: callback,
                    type: 'single'
                });

                // Schedule consolidation
                this.scheduleConsolidation(serverId, manager);

                this.log.info(`Node ${nodeId} queued for subscription to ${serverId} (pattern: ${stateIdOrPattern})`);

                // Load initial value if needed
                if (callback.wantsInitialValue && !stateIdOrPattern.includes('*')) {
                    await this.requestInitialValue(nodeId, serverId, stateIdOrPattern, callback, client);
                }
            } else {
                // Connection not ready - register normally for later processing
                if (callback.updateStatus) {
                    callback.updateStatus('connecting');
                    this.log.debug(`Node ${nodeId} set to connecting status - will get ready update later`);
                }

                if (callback.wantsInitialValue && !stateIdOrPattern.includes('*')) {
                    this.registerPendingInitialValue(serverId, nodeId, stateIdOrPattern);
                }
            }

        } catch (error) {
            if (this.callbacks.get(nodeId) !== callback) throw error;
            const connectionState = manager.connectionManager.getConnectionState(serverId);
            const isAuthError = error.message.includes('Authentication failed') || error.message.includes('not possible in state: auth_failed') || ErrorClassifier.isCertificateError(error.message);
            const isNetworkError = connectionState === 'network_error' || connectionState === 'retry_scheduled';
            
            // Only log subscribe errors if not caused by known connection issues
            if (!isAuthError && !isNetworkError) {
                this.log.error(`Subscribe failed for node ${nodeId}: ${error.message}`);
            } else {
                this.log.debug(`Subscribe skipped for node ${nodeId} (connection state: ${connectionState})`);
            }

            if (callback.updateStatus) {
                if (isAuthError || connectionState === 'auth_failed') {
                    callback.updateStatus('failed_permanently');
                } else if (error.message.includes('not possible in state')) {
                    callback.updateStatus('retrying');
                } else {
                    callback.updateStatus('retrying');
                }
            }

            if (callback.wantsInitialValue && !stateIdOrPattern.includes('*')) {
                this.registerPendingInitialValue(serverId, nodeId, stateIdOrPattern);
            }
            throw error;
        }
    }

    async loadInitialValuesParallel(nodeId, serverId, stateIds, callback, client) {
        try {
            this.log.debug(`Loading initial values in parallel for ${stateIds.length} states`);

            const batchSize = 15;
            const batches = [];
            
            for (let i = 0; i < stateIds.length; i += batchSize) {
                batches.push(stateIds.slice(i, i + batchSize));
            }

            for (const batch of batches) {
                const batchPromises = batch.map(stateId => 
                    this.fetchInitialValueWithTimeout(nodeId, stateId, callback, client)
                );

                await Promise.allSettled(batchPromises);

                if (batch !== batches[batches.length - 1]) {
                    await new Promise(resolve => setTimeout(resolve, 25));
                }
            }

            this.log.debug(`Initial values loading completed for node ${nodeId}`);

        } catch (error) {
            this.log.error(`Parallel initial value loading failed for node ${nodeId}: ${error.message}`);
        }
    }

    async fetchInitialValueWithTimeout(nodeId, stateId, callback, client) {
        let timeoutId;
        try {
            const timeoutPromise = new Promise((_, reject) => {
                timeoutId = setTimeout(() => reject(new Error('Initial value timeout')), 2000);
            });

            const getStatePromise = client.getState(stateId);
            
            const state = await Promise.race([getStatePromise, timeoutPromise]);
            
            if (state && state.val !== undefined) {
                this.log.debug(`Initial value received for node ${nodeId}: ${stateId} = ${state.val}`);

                if (callback.onInitialValue) {
                    callback.onInitialValue(stateId, state);
                } else {
                    callback(stateId, state);
                }
            } else {
                this.log.debug(`No initial value available for node ${nodeId} state ${stateId}`);
            }
        } catch (error) {
            this.log.debug(`Initial value request failed for node ${nodeId} state ${stateId}: ${error.message}`);
        } finally {
            if (timeoutId) {
                clearTimeout(timeoutId);
            }
        }
    }

    async resubscribeStates(serverId, client) {
        while (this.processingSubscriptions.has(serverId)) {
            await new Promise(resolve => setTimeout(resolve, 25));
            if (this.manager.connectionManager?.connections?.get(serverId) !== client) return;
        }
        if (this.closed || this.manager.connectionManager?.connections?.get(serverId) !== client) return;
        this.processingSubscriptions.add(serverId);
        try {
            await this.performStateResubscription(serverId, client);
        } finally {
            this.processingSubscriptions.delete(serverId);
            this.reconcileStateMappings(serverId);
            const remaining = this.subscriptionQueue.get(serverId);
            if (remaining && remaining.length && !this.consolidationTimers.has(serverId)) {
                this.scheduleConsolidation(serverId, this.manager);
            }
        }
    }

    async performStateResubscription(serverId, client) {
        // Collect all patterns that need to be subscribed
        const allPatterns = new Set();
        const nodeCallbacks = new Map();

        // Collect single patterns
        this.subscriptions.forEach((nodeIds, pattern) => {
            nodeIds.forEach(nodeId => {
                const registration = this.nodeRegistrations.get(nodeId);
                if (registration && registration.serverId === serverId) {
                    allPatterns.add(pattern);

                    const callback = this.callbacks.get(nodeId);
                    if (callback) {
                        if (!nodeCallbacks.has(pattern)) {
                            nodeCallbacks.set(pattern, new Set());
                        }
                        nodeCallbacks.get(pattern).add({
                            nodeId: nodeId,
                            callback: callback
                        });
                    }
                }
            });
        });

        // Collect multiple state patterns
        this.multipleStateSubscriptions.forEach((stateInfo, nodeId) => {
            const registration = this.nodeRegistrations.get(nodeId);
            if (registration && registration.serverId === serverId) {
                stateInfo.originalStates.forEach(stateId => {
                    allPatterns.add(stateId);
                    
                    const callback = this.callbacks.get(nodeId);
                    if (callback) {
                        if (!nodeCallbacks.has(stateId)) {
                            nodeCallbacks.set(stateId, new Set());
                        }
                        nodeCallbacks.get(stateId).add({
                            nodeId: nodeId,
                            callback: callback
                        });
                    }
                });
            }
        });

        if (allPatterns.size > 0) {
            // Consolidate ALL patterns (single + multiple) together
            const consolidationResult = this.consolidatePatterns(serverId, Array.from(allPatterns));
            
            this.log.info(`Resubscribing with ${consolidationResult.patternsToSubscribe.length} consolidated patterns (from ${allPatterns.size} requested patterns) for ${serverId}`);

            // Subscribe only to consolidated patterns
            const subscribePromises = consolidationResult.patternsToSubscribe.map(pattern => 
                this.resubscribePatternWithRetry(pattern, serverId, nodeCallbacks)
            );

            await Promise.allSettled(subscribePromises);

            // Update multiple state subscriptions with actual subscribed patterns
            this.multipleStateSubscriptions.forEach((stateInfo, nodeId) => {
                const registration = this.nodeRegistrations.get(nodeId);
                if (registration && registration.serverId === serverId) {
                    const actuallySubscribed = new Set();
                    stateInfo.originalStates.forEach(stateId => {
                        const mapping = consolidationResult.patternMapping.get(stateId);
                        if (mapping && this.getActiveSet(serverId).has(mapping)) {
                            actuallySubscribed.add(stateId);
                        }
                    });
                    stateInfo.subscribedStates = actuallySubscribed;
                    
                    this.log.debug(`Updated multiple state node ${nodeId}: ${actuallySubscribed.size}/${stateInfo.originalStates.length} states covered by consolidated patterns`);
                }
            });
            const notified = new Set();
            nodeCallbacks.forEach((infos, pattern) => {
                infos.forEach(({ nodeId, callback }) => {
                    if (this.callbacks.get(nodeId) !== callback) return;
                    const info = this.multipleStateSubscriptions.get(nodeId);
                    const patterns = info ? info.originalStates : [pattern];
                    const ready = patterns.every(requested =>
                        this.getActiveSet(serverId).has(consolidationResult.patternMapping.get(requested)));
                    if (ready) {
                        if (!notified.has(nodeId)) {
                            if (callback.updateStatus) callback.updateStatus('ready');
                            if (callback.onSubscribed) callback.onSubscribed();
                            notified.add(nodeId);
                        }
                    } else {
                        if (callback.updateStatus) callback.updateStatus('retrying');
                        this.queueSubscription(serverId, { nodeId, pattern, callback, type: info ? 'multiple' : 'single' });
                    }
                });
            });
            for (const pattern of allPatterns) {
                if (!this.hasStateRequest(serverId, pattern)) {
                    await this.releaseStatePatterns(serverId, [
                        pattern, consolidationResult.patternMapping.get(pattern)
                    ].filter(Boolean), this.manager);
                }
            }
            if (this.subscriptionQueue.has(serverId)) this.scheduleConsolidation(serverId, this.manager, 1000);
        }

        await this.processPendingInitialValues(serverId, client);
    }

    async resubscribePatternWithRetry(pattern, serverId, nodeCallbacks) {
        try {
            // Avoid duplicate resubscribe if already active
            const active = this.getActiveSet(serverId);
            if (!active.has(pattern)) {
                await this.manager.operationManager.subscribe(serverId, pattern, (id, state) => this.handleStateChange(serverId, id, state));
                // After successful resubscribe, mark as active
                active.add(pattern);
            } else {
                this.log.debug(`Resubscribe skipped, pattern already active: ${pattern}`);
            }

            this.log.debug(`Resubscribed to consolidated pattern: ${pattern}`);
        } catch (error) {
            this.log.error(`Resubscribe failed for consolidated pattern ${pattern}: ${error.message}`);
        }
    }

    registerRecoveryCallback(serverId, callback) {
        if (!this.recoveryCallbacks.has(serverId)) {
            this.recoveryCallbacks.set(serverId, new Set());
        }
        this.recoveryCallbacks.get(serverId).add(callback);
        this.log.debug(`Registered recovery callback for ${serverId} (total: ${this.recoveryCallbacks.get(serverId).size})`);
    }

    removeRecoveryCallback(serverId, callback) {
        const callbacks = this.recoveryCallbacks.get(serverId);
        if (callbacks) {
            callbacks.delete(callback);
            if (callbacks.size === 0) {
                this.recoveryCallbacks.delete(serverId);
            }
        }
    }

    hasRecoveryCallbacks(serverId) {
        return this.recoveryCallbacks.has(serverId) && this.recoveryCallbacks.get(serverId).size > 0;
    }

    executeRecoveryCallbacks(serverId) {
        const callbacks = this.recoveryCallbacks.get(serverId);
        if (callbacks && callbacks.size > 0) {
            this.log.info(`Executing ${callbacks.size} recovery callbacks for ${serverId}`);

            const callbacksToExecute = Array.from(callbacks);
            callbacks.clear();
            this.recoveryCallbacks.delete(serverId);

            callbacksToExecute.forEach(callback => {
                try {
                    callback();
                } catch (error) {
                    this.log.error(`Recovery callback error for ${serverId}: ${error.message}`);
                }
            });
        }
    }

    clearRecoveryCallbacks(serverId) {
        const callbacks = this.recoveryCallbacks.get(serverId);
        if (callbacks) {
            this.log.debug(`Clearing ${callbacks.size} recovery callbacks for ${serverId}`);
            callbacks.clear();
            this.recoveryCallbacks.delete(serverId);
        }
    }

    registerNode(nodeId, serverId, type) {
        const existingRegistration = this.nodeRegistrations.get(nodeId);

        this.nodeRegistrations.set(nodeId, {
            serverId: serverId,
            type: type,
            registeredAt: Date.now()
        });

        if (!existingRegistration) {
            if (this.manager && this.manager.recoveryManager) {
                this.manager.recoveryManager.incrementNodeCount(serverId);
            }
        } else if (existingRegistration.serverId !== serverId) {
            // Node moved to a different server — adjust counters on both sides.
            // Use decrementNodeCount directly (not handleNodeUnregistered) to avoid
            // triggering connection-close logic for the old server, which was already
            // cleaned up by forceCleanupConnection during the config change.
            if (this.manager && this.manager.recoveryManager) {
                this.manager.recoveryManager.decrementNodeCount(existingRegistration.serverId);
                this.manager.recoveryManager.incrementNodeCount(serverId);
            }
            this.log.debug(`Node ${nodeId} re-registered from ${existingRegistration.serverId} to ${serverId}`);
        }

        this.log.debug(`Registered node ${nodeId} for ${serverId} (type: ${type})`);
    }

    unregisterNode(nodeId) {
        const registration = (this.nodeRegistrations && this.nodeRegistrations.get)
            ? this.nodeRegistrations.get(nodeId)
            : null;
        if (registration) {
            const serverId = registration.serverId;

            if (this.nodeRegistrations && this.nodeRegistrations.delete) {
                this.nodeRegistrations.delete(nodeId);
            }

            const pendingForServer = (this.pendingInitialValues && this.pendingInitialValues.get)
                ? this.pendingInitialValues.get(serverId)
                : null;
            if (pendingForServer) {
                pendingForServer.delete(nodeId);
                if (pendingForServer.size === 0 && this.pendingInitialValues && this.pendingInitialValues.delete) {
                    this.pendingInitialValues.delete(serverId);
                }
            }

            if (this.manager && typeof this.manager.handleNodeUnregistered === 'function') {
                this.manager.handleNodeUnregistered(serverId);
            }

            this.log.debug(`Unregistered node ${nodeId} from ${serverId}`);
            return serverId;
        }
        return null;
    }

    getRemainingNodesForServer(serverId) {
        return Array.from(this.nodeRegistrations.values())
            .filter(reg => reg.serverId === serverId).length;
    }

    registerPendingInitialValue(serverId, nodeId, stateId) {
        if (!this.pendingInitialValues.has(serverId)) {
            this.pendingInitialValues.set(serverId, new Map());
        }
        this.pendingInitialValues.get(serverId).set(nodeId, stateId);
        this.log.debug(`Registered pending initial value for node ${nodeId} state ${stateId}`);
    }

    registerPendingInitialValues(serverId, nodeId, stateIds) {
        if (!this.pendingInitialValues.has(serverId)) {
            this.pendingInitialValues.set(serverId, new Map());
        }
        this.pendingInitialValues.get(serverId).set(nodeId, stateIds);
        this.log.debug(`Registered ${stateIds.length} pending initial values for node ${nodeId}`);
    }

    async processPendingInitialValues(serverId, client) {
        const pending = this.pendingInitialValues.get(serverId);
        if (!pending || pending.size === 0) {
            return;
        }

        this.log.info(`Processing ${pending.size} pending initial values for ${serverId}`);

        const pendingEntries = Array.from(pending.entries());
        pending.clear();

        const processingTasks = pendingEntries.map(async ([nodeId, stateData]) => {
            try {
                const callback = this.callbacks.get(nodeId);
                if (!callback || !callback.wantsInitialValue) {
                    return;
                }

                if (Array.isArray(stateData)) {
                    await this.loadInitialValuesParallel(nodeId, serverId, stateData, callback, client);
                } else {
                    await this.fetchInitialValueWithTimeout(nodeId, stateData, callback, client);
                }
            } catch (error) {
                this.log.error(`Initial value processing failed for node ${nodeId}: ${error.message}`);
            }
        });

        await Promise.allSettled(processingTasks);

        if (pending.size === 0) {
            this.pendingInitialValues.delete(serverId);
        }
    }

    updateNodeStatus(serverId, status) {
        this.callbacks.forEach((callback, nodeId) => {
            const registration = this.nodeRegistrations.get(nodeId);
            if (registration && registration.serverId === serverId) {
                if (callback.updateStatus && status !== 'ready') {
                    try {
                        callback.updateStatus(status);
                    } catch (err) {
                        this.log.error(`Status update error for node ${nodeId}: ${err.message}`);
                    }
                }
            }
        });

        this.objectCallbacks.forEach((callback, nodeId) => {
            const registration = this.nodeRegistrations.get(nodeId);
            if (registration && registration.serverId === serverId) {
                if (callback.updateStatus && status !== 'ready') {
                    try {
                        callback.updateStatus(status);
                    } catch (err) {
                        this.log.error(`Object status update error for node ${nodeId}: ${err.message}`);
                    }
                }
            }
        });

        this.eventNodes.forEach((callback, nodeId) => {
            const registration = this.nodeRegistrations.get(nodeId);
            if (registration && registration.serverId === serverId) {
                if (callback.updateStatus) {
                    try {
                        callback.updateStatus(status);

                        if (status === 'ready') {
                            if (callback.onReconnect) {
                                callback.onReconnect();
                            }
                        }
                    } catch (err) {
                        this.log.error(`Status update error for node ${nodeId}: ${err.message}`);
                    }
                }
            }
        });
    }

    handleStateChange(serverId, stateId, state) {
        const matchingNodeIds = new Set();

        this.subscriptions.forEach((nodeIds, pattern) => {
            if (PatternMatcher.matches(stateId, pattern)) {
                nodeIds.forEach(nodeId => matchingNodeIds.add(nodeId));
            }
        });

        this.multipleStateSubscriptions.forEach((stateInfo, nodeId) => {
            if (stateInfo.subscribedStates.has(stateId)) {
                matchingNodeIds.add(nodeId);
            }
        });

        if (matchingNodeIds.size === 0) return;

        matchingNodeIds.forEach(nodeId => {
            const callback = this.callbacks.get(nodeId);
            const registration = this.nodeRegistrations.get(nodeId);
            if (callback && registration && registration.serverId === serverId) {
                try {
                    callback(stateId, state);
                } catch (err) {
                    this.log.error(`State callback error for ${nodeId}: ${err.message}`);
                }
            }
        });
    }

    handleObjectChange(serverId, objectId, objectData, operation = 'update') {
        const matchingNodeIds = new Set();

        this.objectSubscriptions.forEach((nodeIds, pattern) => {
            if (PatternMatcher.matches(objectId, pattern)) {
                nodeIds.forEach(nodeId => matchingNodeIds.add(nodeId));
            }
        });

        if (matchingNodeIds.size === 0) return;

        matchingNodeIds.forEach(nodeId => {
            const callback = this.objectCallbacks.get(nodeId);
            const registration = this.nodeRegistrations.get(nodeId);
            if (callback && registration && registration.serverId === serverId) {
                try {
                    callback(objectId, objectData, operation);
                } catch (err) {
                    this.log.error(`Object callback error for ${nodeId}: ${err.message}`);
                }
            }
        });
    }

    async subscribeObjects(nodeId, serverId, objectIdOrPattern, callback, config, isRecovery = false, manager) {
        this.registerNode(nodeId, serverId, 'subscribeObjects');
        this.objectCallbacks.set(nodeId, callback);
        if (!this.objectSubscriptions.has(objectIdOrPattern)) {
            this.objectSubscriptions.set(objectIdOrPattern, new Set());
        }
        this.objectSubscriptions.get(objectIdOrPattern).add(nodeId);
        try {
            const client = await manager.getConnection(serverId, config);
            if (this.objectCallbacks.get(nodeId) !== callback) return;

            if (client.isClientReady()) {
                const subscribed = await this.syncSharedSubscription(serverId, 'objects', objectIdOrPattern, manager);
                if (!subscribed) return;
                if (this.objectCallbacks.get(nodeId) !== callback) return;

                if (callback.onSubscribed) {
                    callback.onSubscribed();
                }

                if (callback.updateStatus) {
                    callback.updateStatus('ready');
                }
                this.log.info(`Node ${nodeId} successfully subscribed to objects on ${serverId}`);
                this.log.debug(`Object subscription details: ${objectIdOrPattern.includes('*') ? 'wildcard pattern' : 'single object'}: ${objectIdOrPattern}`);
            }

        } catch (error) {
            if (this.objectCallbacks.get(nodeId) !== callback) throw error;
            const connectionState = manager.connectionManager.getConnectionState(serverId);
            const isAuthError = error.message.includes('Authentication failed') || error.message.includes('not possible in state: auth_failed') || ErrorClassifier.isCertificateError(error.message);
            const isNetworkError = connectionState === 'network_error' || connectionState === 'retry_scheduled';
            
            // Only log subscribe errors if not caused by known connection issues
            if (!isAuthError && !isNetworkError) {
                this.log.error(`Object subscribe failed for node ${nodeId}: ${error.message}`);
            } else {
                this.log.debug(`Object subscribe skipped for node ${nodeId} (connection state: ${connectionState})`);
            }

            if (callback.updateStatus) {
                if (isAuthError || connectionState === 'auth_failed') {
                    callback.updateStatus('failed_permanently');
                } else if (error.message.includes('not possible in state')) {
                    callback.updateStatus('retrying');
                } else {
                    callback.updateStatus('retrying');
                }
            }

            this.retrySharedSubscriptions(serverId, manager);
            throw error;
        }
    }

    hasSharedSubscription(serverId, type, pattern) {
        if (type === 'logs') return this.getRemainingLogNodesForServer(serverId) > 0;
        const nodes = this.objectSubscriptions.get(pattern);
        return !!nodes && Array.from(nodes).some(nodeId => {
            const registration = this.nodeRegistrations.get(nodeId);
            return registration && registration.serverId === serverId;
        });
    }

    async syncSharedSubscription(serverId, type, pattern, manager) {
        const key = JSON.stringify([serverId, type, pattern]);
        const previous = this.sharedSubscriptionTasks.get(key) || Promise.resolve();
        const task = previous.catch(() => {}).then(async () => {
            if (this.closed) return false;
            const client = manager.connectionManager?.connections?.get(serverId);
            const wanted = this.hasSharedSubscription(serverId, type, pattern);
            if (!client || !client.isClientReady()) {
                if (!wanted) this.activeSharedSubscriptions.delete(key);
                return false;
            }
            const active = this.activeSharedSubscriptions.get(key) === client;
            if (wanted && !active) {
                if (type === 'objects') {
                    await manager.operationManager.subscribeObjects(serverId, pattern,
                        (id, objectData, operation) => this.handleObjectChange(serverId, id, objectData, operation));
                } else {
                    await manager.operationManager.subscribeToLogs(serverId, 'info',
                        logData => this.handleLogMessage(serverId, logData));
                }
                if (!this.closed && manager.connectionManager?.connections?.get(serverId) === client && client.isClientReady()) {
                    this.activeSharedSubscriptions.set(key, client);
                }
            } else if (!wanted && active) {
                if (type === 'objects') await manager.operationManager.unsubscribeObjects(serverId, pattern);
                else await manager.operationManager.unsubscribeFromLogs(serverId);
                this.activeSharedSubscriptions.delete(key);
            }
            return wanted && manager.connectionManager?.connections?.get(serverId) === client && client.isClientReady();
        });
        this.sharedSubscriptionTasks.set(key, task);
        try {
            return await task;
        } finally {
            if (this.sharedSubscriptionTasks.get(key) === task) this.sharedSubscriptionTasks.delete(key);
        }
    }

    retrySharedSubscriptions(serverId, manager) {
        if (this.closed || this.sharedRetryTimers.has(serverId)) return;
        const timer = setTimeout(async () => {
            this.sharedRetryTimers.delete(serverId);
            const client = manager.connectionManager?.connections?.get(serverId);
            if (!client || !client.isClientReady()) return;
            try {
                await this.resubscribeObjects(serverId, client);
                await this.resubscribeLogs(serverId, client);
            } catch (error) {
                this.log.error(`Shared subscription retry failed for ${serverId}: ${error.message}`);
            }
        }, 1000);
        this.sharedRetryTimers.set(serverId, timer);
    }

    async requestInitialValue(nodeId, serverId, stateId, callback, client) {
        try {
            this.log.debug(`Requesting initial value for node ${nodeId} state ${stateId}`);

            const state = await client.getState(stateId);
            if (state && state.val !== undefined) {
                this.log.debug(`Initial value received for node ${nodeId}: ${stateId} = ${state.val}`);

                if (callback.onInitialValue) {
                    callback.onInitialValue(stateId, state);
                } else {
                    callback(stateId, state);
                }
            } else {
                this.log.debug(`No initial value available for node ${nodeId} state ${stateId}`);
            }
        } catch (error) {
            this.log.error(`Initial value request failed for node ${nodeId} state ${stateId}: ${error.message}`);
        }
    }

    async registerForEvents(nodeId, serverId, callback, config, isRecovery = false, manager) {
        try {
            this.registerNode(nodeId, serverId, 'events');
            this.eventNodes.set(nodeId, callback);

            const connectionState = manager.connectionManager.getConnectionState(serverId);

            if (connectionState === 'connected') {
                if (callback.updateStatus) {
                    callback.updateStatus('ready');
                }

                this.log.info(`Node ${nodeId} successfully registered for events on ${serverId}`);
            } else if (connectionState === 'connecting') {
                if (callback.updateStatus) {
                    callback.updateStatus('connecting');
                }
            } else {
                try {
                    await manager.getConnection(serverId, config);
                } catch (error) {
                    this.log.debug(`Event node ${nodeId} registered - will receive updates when connection is ready`);

                    if (callback.updateStatus) {
                        if (error.message.includes('not possible in state: auth_failed')) {
                            callback.updateStatus('failed_permanently');
                        } else {
                            callback.updateStatus('connecting');
                        }
                    }
                }
            }

        } catch (error) {
            this.log.error(`Event registration failed for node ${nodeId}: ${error.message}`);

            if (!isRecovery) {
                const recoveryCallback = () => {
                    this.log.debug(`Attempting recovery event registration for node ${nodeId}`);
                    this.registerForEvents(nodeId, serverId, callback, config, true, manager)
                        .catch(retryError => {
                            this.log.error(`Recovery event registration failed for node ${nodeId}: ${retryError.message}`);
                        });
                };

                this.registerRecoveryCallback(serverId, recoveryCallback);
            }
            throw error;
        }
    }

    syncAllNodeStatuses(serverId) {
        const connectionStatus = this.manager.connectionManager.getConnectionStatus(serverId);
        const nodeStatus = this.manager.connectionManager.mapStateToNodeStatus(connectionStatus.status);

        this.log.debug(`Force-syncing all node statuses for ${serverId} to: ${nodeStatus}`);

        let updatedCount = 0;

        this.callbacks.forEach((callback, nodeId) => {
            const registration = this.nodeRegistrations.get(nodeId);
            if (registration && registration.serverId === serverId) {
                if (callback.updateStatus && nodeStatus !== 'ready') {
                    try {
                        callback.updateStatus(nodeStatus);
                        updatedCount++;
                    } catch (err) {
                        this.log.error(`Force sync error for node ${nodeId}: ${err.message}`);
                    }
                }
            }
        });

        this.objectCallbacks.forEach((callback, nodeId) => {
            const registration = this.nodeRegistrations.get(nodeId);
            if (registration && registration.serverId === serverId) {
                if (callback.updateStatus && nodeStatus !== 'ready') {
                    try {
                        callback.updateStatus(nodeStatus);
                        updatedCount++;
                    } catch (err) {
                        this.log.error(`Force sync error for object node ${nodeId}: ${err.message}`);
                    }
                }
            }
        });

        this.eventNodes.forEach((callback, nodeId) => {
            const registration = this.nodeRegistrations.get(nodeId);
            if (registration && registration.serverId === serverId) {
                if (callback.updateStatus) {
                    try {
                        callback.updateStatus(nodeStatus);
                        updatedCount++;
                    } catch (err) {
                        this.log.error(`Force sync error for event node ${nodeId}: ${err.message}`);
                    }
                }
            }
        });

        this.log.debug(`Force-synced ${updatedCount} nodes for ${serverId}`);
        return updatedCount;
    }

    // Helper to get mapping container per server (defensive during shutdown)
    getPatternMapping(serverId) {
        if (!this.patternMapping || typeof this.patternMapping.has !== 'function') {
            return new Map();
        }
        if (!this.patternMapping.has(serverId)) {
            this.patternMapping.set(serverId, new Map());
        }
        return this.patternMapping.get(serverId);
    }

    // Count how many requested patterns still map to a consolidated target
    countRequestsForConsolidated(serverId, consolidatedTarget) {
        const mapping = this.getPatternMapping(serverId);
        let count = 0;
        mapping.forEach((target) => {
            if (target === consolidatedTarget) count++;
        });
        return count;
    }

    hasStateRequest(serverId, pattern) {
        const nodes = this.subscriptions.get(pattern);
        if (nodes && Array.from(nodes).some(nodeId => {
            const registration = this.nodeRegistrations.get(nodeId);
            return registration && registration.serverId === serverId;
        })) return true;
        return Array.from(this.multipleStateSubscriptions.values()).some(info =>
            info.serverId === serverId && info.originalStates.includes(pattern));
    }

    reconcileStateMappings(serverId) {
        const mapping = this.patternMapping.get(serverId);
        const active = this.activeWsSubscriptions.get(serverId);
        if (!mapping || !active) return;
        const consolidated = this.consolidatedPatterns.get(serverId);
        for (const [pattern, target] of mapping) {
            if (active.has(target) || this.hasStateRequest(serverId, target)) continue;
            const fallback = this.isPatternCovered(pattern, active);
            if (fallback.covered) {
                mapping.set(pattern, fallback.coveringPattern);
                if (consolidated) consolidated.add(fallback.coveringPattern);
            }
        }
        if (consolidated) {
            for (const target of consolidated) {
                if (!active.has(target) && this.countRequestsForConsolidated(serverId, target) === 0) {
                    consolidated.delete(target);
                }
            }
        }
    }

    async releaseStatePatterns(serverId, patterns, manager) {
        const mapping = this.getPatternMapping(serverId);
        const targets = new Set();
        for (const pattern of patterns) {
            if (!this.hasStateRequest(serverId, pattern)) {
                targets.add(mapping.get(pattern) || pattern);
                mapping.delete(pattern);
            }
        }
        if (!this.processingSubscriptions.has(serverId)) this.reconcileStateMappings(serverId);
        for (const target of Array.from(targets)) {
            if (!this.getActiveSet(serverId).has(target) && this.countRequestsForConsolidated(serverId, target) === 0) {
                for (const activePattern of this.getActiveSet(serverId)) {
                    if (this.patternCovers(target, activePattern) &&
                        this.countRequestsForConsolidated(serverId, activePattern) === 0) {
                        targets.add(activePattern);
                    }
                }
            }
        }
        for (const target of targets) {
            if (this.countRequestsForConsolidated(serverId, target) !== 0) continue;
            if (this.getActiveSet(serverId).has(target) && manager.connectionManager.isConnectionReady(serverId)) {
                try {
                    await manager.operationManager.unsubscribe(serverId, target);
                } catch (error) {
                    this.log.error(`Unsubscribe error for ${target}: ${error.message}`);
                }
            }
            this.getActiveSet(serverId).delete(target);
            const consolidated = this.consolidatedPatterns.get(serverId);
            if (consolidated) consolidated.delete(target);
        }
    }

    removeQueuedNode(serverId, nodeId) {
        const queue = this.subscriptionQueue.get(serverId);
        if (!queue) return;
        for (let i = queue.length - 1; i >= 0; i--) {
            if (queue[i].nodeId === nodeId) queue.splice(i, 1);
        }
    }

    async unsubscribe(nodeId, serverId, stateIdOrPattern, manager) {
        try {
            const nodeIds = this.subscriptions.get(stateIdOrPattern);
            if (nodeIds) {
                nodeIds.delete(nodeId);
            }
            if (nodeIds && nodeIds.size === 0) {
                this.subscriptions.delete(stateIdOrPattern);
            }
            this.removeQueuedNode(serverId, nodeId);
            this.callbacks.delete(nodeId);
            await this.releaseStatePatterns(serverId, [stateIdOrPattern], manager);
            this.unregisterNode(nodeId);

            this.log.debug(`Unsubscribed node ${nodeId} from ${stateIdOrPattern}`);

        } catch (error) {
            this.log.error(`Unsubscribe error for node ${nodeId}: ${error.message}`);
        }
    }

    async unsubscribeMultiple(nodeId, serverId, stateIds, manager) {
        try {
            const multipleStateInfo = this.multipleStateSubscriptions.get(nodeId);
            const subscribedStates = multipleStateInfo ? multipleStateInfo.originalStates : stateIds;
            this.removeQueuedNode(serverId, nodeId);
            this.multipleStateSubscriptions.delete(nodeId);
            this.callbacks.delete(nodeId);
            await this.releaseStatePatterns(serverId, subscribedStates, manager);
            this.unregisterNode(nodeId);

            this.log.debug(`Unsubscribed node ${nodeId} from ${subscribedStates.length} multiple states`);

        } catch (error) {
            // Always downgrade to debug to avoid noisy errors during flow stop; retain diagnostics above
            this.log.debug(`Multiple unsubscribe exception for node ${nodeId}: ${error && error.message}`);
        }
    }

    async unsubscribeObjects(nodeId, serverId, objectIdOrPattern, manager) {
        try {
            const nodeIds = this.objectSubscriptions.get(objectIdOrPattern);
            if (nodeIds) nodeIds.delete(nodeId);
            if (nodeIds && nodeIds.size === 0) {
                this.objectSubscriptions.delete(objectIdOrPattern);
            }
            this.objectCallbacks.delete(nodeId);
            try {
                await this.syncSharedSubscription(serverId, 'objects', objectIdOrPattern, manager);
            } finally {
                this.unregisterNode(nodeId);
            }

            this.log.debug(`Unsubscribed node ${nodeId} from object pattern ${objectIdOrPattern}`);

        } catch (error) {
            this.log.error(`Object unsubscribe error for node ${nodeId}: ${error.message}`);
        }
    }

    unregisterFromEvents(nodeId) {
        try {
            this.eventNodes.delete(nodeId);
            const serverId = this.unregisterNode(nodeId);
            return serverId;
        } catch (error) {
            this.log.error(`Unregister events error for node ${nodeId}: ${error.message}`);
            return null;
        }
    }

    async subscribeToLogs(nodeId, serverId, callback, config, logLevel = 'info', isRecovery = false, manager) {
        this.registerNode(nodeId, serverId, 'subscribeToLogs');
        this.callbacks.set(nodeId, callback);
        try {
            const client = await manager.getConnection(serverId, config);
            if (this.callbacks.get(nodeId) !== callback) return;

            if (client.isClientReady()) {
                const subscribed = await this.syncSharedSubscription(serverId, 'logs', '', manager);
                if (!subscribed) return;
                if (this.callbacks.get(nodeId) !== callback) return;

                if (callback.onSubscribed) {
                    callback.onSubscribed();
                }

                if (callback.updateStatus) {
                    callback.updateStatus('ready');
                }

                this.log.info(`Node ${nodeId} successfully subscribed to live logs on ${serverId} (level: ${logLevel})`);
            }

        } catch (error) {
            if (this.callbacks.get(nodeId) !== callback) throw error;
            const connectionState = manager.connectionManager.getConnectionState(serverId);
            const isAuthError = error.message.includes('Authentication failed') || error.message.includes('not possible in state: auth_failed') || ErrorClassifier.isCertificateError(error.message);
            const isNetworkError = connectionState === 'network_error' || connectionState === 'retry_scheduled';
            
            // Only log subscribe errors if not caused by known connection issues
            if (!isAuthError && !isNetworkError) {
                this.log.error(`Log subscribe failed for node ${nodeId}: ${error.message}`);
            } else {
                this.log.debug(`Log subscribe skipped for node ${nodeId} (connection state: ${connectionState})`);
            }

            if (callback.updateStatus) {
                if (isAuthError || connectionState === 'auth_failed') {
                    callback.updateStatus('failed_permanently');
                } else if (error.message.includes('not possible in state')) {
                    callback.updateStatus('retrying');
                } else {
                    callback.updateStatus('retrying');
                }
            }

            this.retrySharedSubscriptions(serverId, manager);
            throw error;
        }
    }

    async unsubscribeFromLogs(nodeId, serverId, manager) {
        try {
            if (manager && (manager.destroyed || manager.connectionManager.destroyed)) {
                this.log.debug(`Skipping log unsubscribe for node ${nodeId} - manager is being destroyed`);
                this.callbacks.delete(nodeId);
                this.unregisterNode(nodeId);
                return;
            }

            this.callbacks.delete(nodeId);
            try {
                await this.syncSharedSubscription(serverId, 'logs', '', manager);
            } finally {
                this.unregisterNode(nodeId);
            }

            this.log.debug(`Unsubscribed node ${nodeId} from live logs`);

        } catch (error) {
            this.log.error(`Log unsubscribe error for node ${nodeId}: ${error.message}`);
        }
    }

    handleLogMessage(serverId, logData) {
        this.callbacks.forEach((callback, nodeId) => {
            const registration = this.nodeRegistrations.get(nodeId);
            if (registration && registration.serverId === serverId && registration.type === 'subscribeToLogs') {
                try {
                    callback(logData);
                } catch (err) {
                    this.log.error(`Log callback error for ${nodeId}: ${err.message}`);
                }
            }
        });
    }

    getRemainingLogNodesForServer(serverId) {
        let count = 0;
        this.nodeRegistrations.forEach((registration, nodeId) => {
            if (registration.serverId === serverId && registration.type === 'subscribeToLogs' && this.callbacks.has(nodeId)) {
                count++;
            }
        });
        return count;
    }

    async resubscribeObjects(serverId, client) {
        const objectsToSubscribe = new Set();
        const nodeCallbacks = new Map();

        this.objectSubscriptions.forEach((nodeIds, pattern) => {
            nodeIds.forEach(nodeId => {
                const registration = this.nodeRegistrations.get(nodeId);
                if (registration && registration.serverId === serverId) {
                    objectsToSubscribe.add(pattern);

                    const callback = this.objectCallbacks.get(nodeId);
                    if (callback) {
                        if (!nodeCallbacks.has(pattern)) {
                            nodeCallbacks.set(pattern, new Set());
                        }
                        nodeCallbacks.get(pattern).add({
                            nodeId: nodeId,
                            callback: callback
                        });
                    }
                }
            });
        });

        if (objectsToSubscribe.size > 0) {
            this.log.info(`Resubscribing to ${objectsToSubscribe.size} object patterns for ${serverId}`);

            for (const pattern of objectsToSubscribe) {
                try {
                    const subscribed = await this.syncSharedSubscription(serverId, 'objects', pattern, this.manager);
                    if (!subscribed) continue;

                    const callbackInfos = nodeCallbacks.get(pattern);
                    if (callbackInfos) {
                        callbackInfos.forEach(info => {
                            if (this.objectCallbacks.get(info.nodeId) !== info.callback) return;
                            if (info.callback.updateStatus) info.callback.updateStatus('ready');
                            if (info.callback.onSubscribed) {
                                info.callback.onSubscribed();
                            }
                        });
                    }

                    this.log.debug(`Resubscribed to object pattern: ${pattern}`);

                    await new Promise(r => setTimeout(r, 50));
                } catch (error) {
                    this.log.error(`Resubscribe failed for object pattern ${pattern}: ${error.message}`);
                    const callbackInfos = nodeCallbacks.get(pattern);
                    if (callbackInfos) callbackInfos.forEach(info => {
                        if (this.objectCallbacks.get(info.nodeId) === info.callback && info.callback.updateStatus) {
                            info.callback.updateStatus('retrying');
                        }
                    });
                    this.retrySharedSubscriptions(serverId, this.manager);
                }
            }
        }
    }

    async resubscribeLogs(serverId, client) {
        const logNodesToResubscribe = new Map();

        this.nodeRegistrations.forEach((registration, nodeId) => {
            if (registration.serverId === serverId && registration.type === 'subscribeToLogs') {
                const callback = this.callbacks.get(nodeId);
                if (callback) {
                    logNodesToResubscribe.set(nodeId, callback);
                }
            }
        });

        if (logNodesToResubscribe.size > 0) {
            this.log.info(`Resubscribing to logs for ${logNodesToResubscribe.size} nodes on ${serverId}`);

            try {
                const subscribed = await this.syncSharedSubscription(serverId, 'logs', '', this.manager);
                if (!subscribed) return;

                logNodesToResubscribe.forEach((callback, nodeId) => {
                    if (this.callbacks.get(nodeId) !== callback) return;
                    if (callback.updateStatus) callback.updateStatus('ready');
                    if (callback.onSubscribed) {
                        callback.onSubscribed();
                    }
                });

                this.log.debug(`Resubscribed to logs successfully`);

            } catch (error) {
                this.log.error(`Resubscribe to logs failed: ${error.message}`);
                logNodesToResubscribe.forEach((callback, nodeId) => {
                    if (this.callbacks.get(nodeId) === callback && callback.updateStatus) callback.updateStatus('retrying');
                });
                this.retrySharedSubscriptions(serverId, this.manager);
            }
        }
    }

    cleanup() {
        this.log.info('Cleaning up node registry');
        this.closed = true;

        // Clear consolidation timers
        this.consolidationTimers.forEach((timer, serverId) => {
            clearTimeout(timer);
        });
        this.sharedRetryTimers.forEach(timer => clearTimeout(timer));
        this.sharedRetryTimers.clear();
        this.sharedSubscriptionTasks.clear();
        this.activeSharedSubscriptions.clear();

        this.subscriptions.clear();
        this.objectSubscriptions.clear();
        this.callbacks.clear();
        this.objectCallbacks.clear();
        this.eventNodes.clear();
        this.nodeRegistrations.clear();
        this.recoveryCallbacks.clear();
        this.pendingInitialValues.clear();
        this.multipleStateSubscriptions.clear();
        this.consolidatedPatterns.clear();
        this.patternMapping.clear();
        this.subscriptionQueue.clear();
        this.consolidationTimers.clear();
        this.processingSubscriptions.clear();
    this.activeWsSubscriptions.clear();

        this.log.info('Node registry cleanup completed');
    }

    destroy() {
        this.cleanup();
    }

    clearAllTimers() {
        if (this.cleanupInterval) {
            clearInterval(this.cleanupInterval);
            this.cleanupInterval = null;
        }

        // Clear all consolidation timers
        this.consolidationTimers.forEach((timer, serverId) => {
            clearTimeout(timer);
        });
        this.consolidationTimers.clear();
    }

    removeAllEventListeners() {
        this.callbacks.forEach((callback, nodeId) => {
            if (callback && typeof callback === 'function') {
                Object.keys(callback).forEach(key => {
                    if (typeof callback[key] === 'function') {
                        callback[key] = null;
                    }
                });
            }
        });

        this.objectCallbacks.forEach((callback, nodeId) => {
            if (callback && typeof callback === 'function') {
                Object.keys(callback).forEach(key => {
                    if (typeof callback[key] === 'function') {
                        callback[key] = null;
                    }
                });
            }
        });
    }

    nullifyReferences() {
        this.manager = null;
        this.subscriptions = null;
        this.objectSubscriptions = null;
        this.callbacks = null;
        this.objectCallbacks = null;
        this.eventNodes = null;
        this.nodeRegistrations = null;
        this.recoveryCallbacks = null;
        this.pendingInitialValues = null;
        this.multipleStateSubscriptions = null;
        this.consolidatedPatterns = null;
        this.patternMapping = null;
        this.subscriptionQueue = null;
        this.consolidationTimers = null;
    }
}

module.exports = NodeRegistry;