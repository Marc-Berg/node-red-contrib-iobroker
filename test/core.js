const assert = require('assert');
const NodeRegistry = require('../lib/manager/node-registry');
const { ConnectionManager } = require('../lib/manager/connection-manager');
const { ManagerHelpers } = require('../lib/utils/manager-helpers');
const StateHandler = require('../lib/client/state-handler');
const { WebSocketServer } = require('ws');
const net = require('net');
const http = require('http');
const fs = require('fs');
const vm = require('vm');
const AuthManager = require('../lib/client/auth-manager');
const OperationManager = require('../lib/manager/operation-manager');

const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(condition, attempts = 200) {
    for (let i = 0; i < attempts; i++) {
        if (condition()) return;
        await delay(10);
    }
    throw new Error('Timed out waiting for condition');
}

test('events are delivered only to nodes on their originating server', () => {
    const manager = { recoveryManager: { incrementNodeCount() {} } };
    const registry = new NodeRegistry(manager);
    registry.log = quiet;
    const events = [];
    for (const server of ['a', 'b']) {
        registry.registerNode(`state-${server}`, server, 'single');
        registry.registerNode(`object-${server}`, server, 'subscribeObjects');
        registry.registerNode(`log-${server}`, server, 'subscribeToLogs');
        registry.callbacks.set(`state-${server}`, () => events.push(`state-${server}`));
        registry.objectCallbacks.set(`object-${server}`, () => events.push(`object-${server}`));
        registry.callbacks.set(`log-${server}`, () => events.push(`log-${server}`));
    }
    registry.subscriptions.set('device.*', new Set(['state-a', 'state-b']));
    registry.objectSubscriptions.set('device.*', new Set(['object-a', 'object-b']));
    const connection = new ConnectionManager();
    connection.log = quiet;
    const handlers = {};
    const client = { on(name, callback) { handlers[name] = callback; } };
    connection.connections.set('a', client);
    connection.setupClientEventHandlers(client, 'a', 1);
    connection.onStateChange = (...args) => registry.handleStateChange(...args);
    connection.onObjectChange = (...args) => registry.handleObjectChange(...args);
    handlers.stateChange('device.x', { val: 1 });
    handlers.objectChange('device.x', { type: 'state' });
    registry.handleLogMessage('a', { message: 'test' });
    assert.deepStrictEqual(events, ['state-a', 'object-a', 'log-a']);
});

test('expired queued operations never start', async () => {
    const queue = ManagerHelpers.createQueueProcessor(new Map(), new Map(), quiet);
    const started = [];
    const first = queue.enqueue('a', async () => { started.push('first'); }, 'first', 20);
    const second = queue.enqueue('a', async () => { started.push('second'); }, 'second', 20);
    const results = Promise.allSettled([first, second]);
    queue.processQueue('a');
    const outcomes = await results;
    await delay(60);
    assert.strictEqual(outcomes[1].status, 'rejected');
    assert.deepStrictEqual(started, ['first']);
});

test('destroying a state handler rejects pending requests', async () => {
    const handler = new StateHandler({ emit() {}, log: quiet });
    const pending = handler.getState('device.x');
    handler.destroy();
    await assert.rejects(pending, /closed|destroyed/i);
});

test('a connection becomes connected only after the ioBroker ready signal', async () => {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise(resolve => server.once('listening', resolve));
    let peer;
    server.on('connection', socket => { peer = socket; });
    const manager = new ConnectionManager();
    manager.log = quiet;
    const config = { id: 'config', iobhost: '127.0.0.1', iobport: server.address().port };
    const serverId = manager.getServerId(config);
    try {
        await manager.getConnection(serverId, config);
        assert.strictEqual(manager.getConnectionState(serverId), 'connecting');
        assert.strictEqual(manager.getConnectionStatus(serverId).ready, false);
        peer.send(JSON.stringify([0, 0, '___ready___', []]));
        for (let i = 0; i < 50 && !manager.isConnectionReady(serverId); i++) await delay(10);
        assert.strictEqual(manager.isConnectionReady(serverId), true);
        assert.strictEqual(manager.getConnectionState(serverId), 'connected');
    } finally {
        await manager.cleanup();
        await new Promise(resolve => server.close(resolve));
    }
});

test('profiles on the same host and port have isolated server identities', () => {
    const manager = new ConnectionManager();
    manager.log = quiet;
    const first = manager.getServerId({
        id: 'profile-a',
        iobhost: '127.0.0.1',
        iobport: 8081,
        user: 'first',
        password: 'secret-a'
    });
    const second = manager.getServerId({
        id: 'profile-b',
        iobhost: '127.0.0.1',
        iobport: 8081,
        user: 'second',
        password: 'secret-b'
    });
    assert.strictEqual(first, 'profile:profile-a');
    assert.strictEqual(second, 'profile:profile-b');
    assert.notStrictEqual(first, second);

    const legacy = manager.getServerId({
        iobhost: '127.0.0.1',
        iobport: 8081
    });
    assert.strictEqual(legacy, '127.0.0.1:8081');
});

test('sendTo editor preserves the selected instance while loading or when loading fails', () => {
    const options = [{ value: '', kind: 'empty' }];
    const select = { value: '', events: {} };
    const server = { value: 'server-a', events: {} };
    const timers = [];
    const requests = [];
    const notices = [];
    let definition;

    function wrap(element) {
        return {
            val(value) {
                if (arguments.length === 0) return element.value;
                element.value = element === select && !options.some(o => o.value === value) ? null : value;
                return this;
            },
            attr(key, value) { element[key] = value; return this; },
            text(value) { element.text = value; return this; },
            appendTo() { options.push(element); return this; },
            append(child) {
                child.element.kind = 'group-option';
                element.children.push(child.element);
                return this;
            },
            insertAfter() {
                if (element.kind === 'group') options.push(...element.children);
                else options.push(element);
                return this;
            },
            find(selector) {
                return {
                    remove() {
                        for (let i = options.length - 1; i >= 0; i--) {
                            const o = options[i];
                            if ((selector === 'optgroup' && o.kind === 'group-option') ||
                                (selector === 'option[data-iob-current]' && o['data-iob-current']) ||
                                (selector === 'option:contains("Loading")' && o.kind === 'loading')) {
                                options.splice(i, 1);
                            }
                        }
                        if (!options.some(o => o.value === select.value)) select.value = '';
                    }
                };
            },
            on(name, handler) { element.events[name] = handler; return this; },
            prop() { return false; },
            toggle() { return this; },
            hide() { return this; },
            element
        };
    }

    function $(selector) {
        if (selector === '#node-input-adapter') return wrap(select);
        if (selector === '#node-input-server') return wrap(server);
        if (selector.startsWith('<optgroup')) return wrap({ kind: 'group', children: [] });
        if (selector.startsWith('<option')) {
            const kind = selector.includes('Loading') ? 'loading' : 'option';
            return wrap({ kind, value: '' });
        }
        return wrap({ events: {} });
    }
    $.ajax = () => {
        const request = {};
        requests.push(request);
        return {
            done(handler) { request.done = handler; return this; },
            fail(handler) { request.fail = handler; return this; }
        };
    };
    const html = fs.readFileSync(require.resolve('../nodes/iob-sendto.html'), 'utf8');
    const script = html.match(/<script type="text\/javascript">([\s\S]*?)<\/script>/)[1];
    const RED = {
        nodes: {
            registerType(name, config) { definition = config; },
            node(id) { return { id }; }
        },
        notify(message) { notices.push(message); }
    };
    vm.runInNewContext(script, {
        RED, $, console,
        window: { ioBrokerEditorUtils: { autoSelectSingleServerConfig() {} } },
        setTimeout(callback) { timers.push(callback); }
    });

    definition.oneditprepare.call({ adapter: 'influxdb.0' });
    assert.strictEqual(select.value, 'influxdb.0');
    timers.shift()();
    requests[0].fail();
    assert.strictEqual(select.value, 'influxdb.0');
    assert.strictEqual(notices.length, 1);

    server.events.change();
    timers.shift()();
    timers.shift()();
    requests[1].done({ adapters: [{ name: 'other.0' }] });
    assert.strictEqual(select.value, 'influxdb.0');

    server.events.change();
    timers.shift()();
    timers.shift()();
    requests[2].done({ adapters: [{ name: 'influxdb.0' }, { name: 'other.0' }] });
    assert.strictEqual(select.value, 'influxdb.0');
    wrap(select).val('other.0');
    server.events.change();
    timers.shift()();
    timers.shift()();
    wrap(select).val('');
    requests[3].done({ adapters: [{ name: 'other.0' }] });
    assert.strictEqual(select.value, '');

    server.events.change();
    timers.shift()();
    timers.shift()();
    server.events.change();
    timers.shift()();
    timers.shift()();
    requests[5].done({ adapters: [{ name: 'new.0' }] });
    wrap(select).val('new.0');
    requests[4].done({ adapters: [{ name: 'old.0' }] });
    assert.strictEqual(select.value, 'new.0');
});

test('write timeouts are classified by read-back verification', async () => {
    const connectionManager = { destroyed: false, isConnectionReady: () => true };
    const operationManager = new OperationManager(connectionManager);
    operationManager.log = quiet;

    operationManager.getState = async () => ({ val: 42 });
    assert.strictEqual(await operationManager.verifyState('a', 'device.x', 42), true);

    operationManager.getState = async () => ({ val: 7 });
    assert.strictEqual(await operationManager.verifyState('a', 'device.x', 42, 1), false);

    operationManager.getState = async () => { throw new Error('offline'); };
    assert.strictEqual(await operationManager.verifyState('a', 'device.x', 42, 1), null);

    const unknown = operationManager.createWriteOutcomeError('setState(device.x)', 'unknown', null);
    const notApplied = operationManager.createWriteOutcomeError('setState(device.x)', 'not applied', false);
    assert.strictEqual(unknown.code, 'WRITE_OUTCOME_UNKNOWN');
    assert.strictEqual(notApplied.code, 'WRITE_OUTCOME_NOT_APPLIED');
});

test('shared state patterns remain subscribed until the last node closes', async () => {
    const unsubscribed = [];
    const manager = {
        recoveryManager: { incrementNodeCount() {} },
        handleNodeUnregistered() {},
        connectionManager: { isConnectionReady: () => true },
        operationManager: { unsubscribe: async (serverId, pattern) => unsubscribed.push([serverId, pattern]) }
    };
    const registry = new NodeRegistry(manager);
    registry.log = quiet;
    for (const id of ['one', 'two']) {
        registry.registerNode(id, 'a', 'multiple');
        registry.multipleStateSubscriptions.set(id, {
            serverId: 'a', originalStates: ['device.x'], subscribedStates: new Set(['device.x'])
        });
    }
    registry.patternMapping.set('a', new Map([['device.x', 'device.x']]));
    registry.activeWsSubscriptions.set('a', new Set(['device.x']));
    await registry.unsubscribeMultiple('one', 'a', ['device.x'], manager);
    assert.deepStrictEqual(unsubscribed, []);
    await registry.unsubscribeMultiple('two', 'a', ['device.x'], manager);
    assert.deepStrictEqual(unsubscribed, [['a', 'device.x']]);
});

test('closing a state node during resubscription releases the late acknowledgement', async () => {
    let acknowledge;
    const calls = [];
    const client = {};
    const manager = {
        recoveryManager: { incrementNodeCount() {} },
        handleNodeUnregistered() {},
        connectionManager: { connections: new Map([['a', client]]), isConnectionReady: () => true },
        operationManager: {
            subscribe: async () => {
                calls.push('subscribe');
                await new Promise(resolve => { acknowledge = resolve; });
            },
            unsubscribe: async () => calls.push('unsubscribe')
        }
    };
    const registry = new NodeRegistry(manager);
    registry.log = quiet;
    registry.registerNode('node', 'a', 'single');
    registry.callbacks.set('node', () => {});
    registry.subscriptions.set('device.x', new Set(['node']));
    const pending = registry.resubscribeStates('a', client);
    await waitFor(() => !!acknowledge);
    await registry.unsubscribe('node', 'a', 'device.x', manager);
    acknowledge();
    await pending;
    assert.deepStrictEqual(calls, ['subscribe', 'unsubscribe']);
    registry.cleanup();
});

test('a failed wildcard replacement preserves and later releases the existing exact subscription', async () => {
    const calls = [];
    const manager = {
        recoveryManager: { incrementNodeCount() {} },
        handleNodeUnregistered() {},
        connectionManager: { isConnectionReady: () => true },
        operationManager: {
            subscribe: async () => { throw new Error('denied'); },
            unsubscribe: async (serverId, pattern) => calls.push(pattern)
        }
    };
    const registry = new NodeRegistry(manager);
    registry.log = quiet;
    for (const [node, pattern] of [['exact', 'device.x'], ['wildcard', 'device.*']]) {
        registry.registerNode(node, 'a', 'single');
        registry.callbacks.set(node, () => {});
        registry.subscriptions.set(pattern, new Set([node]));
    }
    registry.activeWsSubscriptions.set('a', new Set(['device.x']));
    registry.consolidatedPatterns.set('a', new Set(['device.x']));
    registry.patternMapping.set('a', new Map([['device.x', 'device.x']]));
    registry.queueSubscription('a', {
        nodeId: 'wildcard', pattern: 'device.*', type: 'single', callback: registry.callbacks.get('wildcard')
    });
    try {
        await registry.executeConsolidatedSubscription('a', manager);
        await registry.unsubscribe('wildcard', 'a', 'device.*', manager);
        await registry.unsubscribe('exact', 'a', 'device.x', manager);
        assert.deepStrictEqual(calls, ['device.x']);
    } finally {
        registry.cleanup();
    }
});

test('closing all nodes during wildcard replacement releases the old exact subscription', async () => {
    let rejectSubscribe;
    const calls = [];
    const manager = {
        recoveryManager: { incrementNodeCount() {} },
        handleNodeUnregistered() {},
        connectionManager: { isConnectionReady: () => true },
        operationManager: {
            subscribe: async () => new Promise((resolve, reject) => { rejectSubscribe = reject; }),
            unsubscribe: async (serverId, pattern) => calls.push(pattern)
        }
    };
    const registry = new NodeRegistry(manager);
    registry.log = quiet;
    for (const [node, pattern] of [['exact', 'device.x'], ['wildcard', 'device.*']]) {
        registry.registerNode(node, 'a', 'single');
        registry.callbacks.set(node, () => {});
        registry.subscriptions.set(pattern, new Set([node]));
    }
    registry.activeWsSubscriptions.set('a', new Set(['device.x']));
    registry.consolidatedPatterns.set('a', new Set(['device.x']));
    registry.patternMapping.set('a', new Map([['device.x', 'device.x']]));
    registry.queueSubscription('a', {
        nodeId: 'wildcard', pattern: 'device.*', type: 'single', callback: registry.callbacks.get('wildcard')
    });
    const pending = registry.executeConsolidatedSubscription('a', manager);
    try {
        await waitFor(() => !!rejectSubscribe);
        await registry.unsubscribe('wildcard', 'a', 'device.*', manager);
        await registry.unsubscribe('exact', 'a', 'device.x', manager);
        rejectSubscribe(new Error('denied'));
        await pending;
        assert.deepStrictEqual(calls, ['device.x']);
    } finally {
        registry.cleanup();
    }
});

test('failed subscriptions are not reported as ready', async () => {
    const statuses = [];
    const manager = {
        recoveryManager: { incrementNodeCount() {} },
        connectionManager: { isConnectionReady: () => true },
        operationManager: { subscribe: async () => { throw new Error('denied'); } }
    };
    const registry = new NodeRegistry(manager);
    registry.log = quiet;
    const callback = () => {};
    callback.updateStatus = status => statuses.push(status);
    callback.onSubscribed = () => statuses.push('subscribed');
    registry.registerNode('node', 'a', 'single');
    registry.callbacks.set('node', callback);
    registry.subscriptions.set('device.x', new Set(['node']));
    registry.queueSubscription('a', { nodeId: 'node', pattern: 'device.x', type: 'single', callback });
    try {
        await registry.executeConsolidatedSubscription('a', manager);
        assert.deepStrictEqual(statuses, ['retrying']);
        assert.strictEqual(registry.getActiveSet('a').size, 0);
    } finally {
        registry.cleanup();
    }
});

test('a multiple-state node becomes ready only when every pattern is active', async () => {
    const registry = new NodeRegistry({ recoveryManager: { incrementNodeCount() {} } });
    registry.log = quiet;
    let ready = 0;
    const callback = () => {};
    callback.onSubscribed = () => { ready++; };
    registry.callbacks.set('node', callback);
    registry.multipleStateSubscriptions.set('node', {
        serverId: 'a', originalStates: ['one', 'two'], subscribedStates: new Set()
    });
    const mapping = new Map([['one', 'one'], ['two', 'two']]);
    const queue = ['one', 'two'].map(pattern => ({ nodeId: 'node', type: 'multiple', pattern, callback }));
    registry.activeWsSubscriptions.set('a', new Set(['one']));
    registry.processQueuedNodes('a', queue, { patternMapping: mapping });
    assert.strictEqual(ready, 0);
    registry.getActiveSet('a').add('two');
    registry.processQueuedNodes('a', [queue[1]], { patternMapping: mapping });
    assert.strictEqual(ready, 1);
    assert.deepStrictEqual([...registry.multipleStateSubscriptions.get('node').subscribedStates], ['one', 'two']);
});

test('object subscriptions are shared and a pending subscription can be released', async () => {
    let acknowledge;
    const calls = [];
    const client = { isClientReady: () => true };
    const manager = {
        recoveryManager: { incrementNodeCount() {} },
        handleNodeUnregistered() {},
        connectionManager: { connections: new Map([['a', client]]), getConnectionState: () => 'connected' },
        getConnection: async () => client,
        operationManager: {
            subscribeObjects: async () => {
                calls.push('subscribe');
                await new Promise(resolve => { acknowledge = resolve; });
            },
            unsubscribeObjects: async () => calls.push('unsubscribe')
        }
    };
    const registry = new NodeRegistry(manager);
    registry.log = quiet;
    const first = registry.subscribeObjects('one', 'a', 'device.*', () => {}, {}, false, manager);
    const second = registry.subscribeObjects('two', 'a', 'device.*', () => {}, {}, false, manager);
    await waitFor(() => !!acknowledge);
    const closing = registry.unsubscribeObjects('one', 'a', 'device.*', manager);
    acknowledge();
    await Promise.all([first, second, closing]);
    assert.deepStrictEqual(calls, ['subscribe']);
    await registry.unsubscribeObjects('two', 'a', 'device.*', manager);
    assert.deepStrictEqual(calls, ['subscribe', 'unsubscribe']);
    registry.cleanup();
});

test('closing the last object node during subscribe releases the late acknowledgement', async () => {
    let acknowledge;
    let notified = false;
    const calls = [];
    const client = { isClientReady: () => true };
    const manager = {
        recoveryManager: { incrementNodeCount() {} },
        handleNodeUnregistered() {},
        connectionManager: { connections: new Map([['a', client]]), getConnectionState: () => 'connected' },
        getConnection: async () => client,
        operationManager: {
            subscribeObjects: async () => {
                calls.push('subscribe');
                await new Promise(resolve => { acknowledge = resolve; });
            },
            unsubscribeObjects: async () => calls.push('unsubscribe')
        }
    };
    const registry = new NodeRegistry(manager);
    registry.log = quiet;
    const callback = () => {};
    callback.onSubscribed = () => { notified = true; };
    const pending = registry.subscribeObjects('node', 'a', 'device.*', callback, {}, false, manager);
    await waitFor(() => !!acknowledge);
    const closing = registry.unsubscribeObjects('node', 'a', 'device.*', manager);
    acknowledge();
    await Promise.all([pending, closing]);
    assert.strictEqual(notified, false);
    assert.deepStrictEqual(calls, ['subscribe', 'unsubscribe']);
    registry.cleanup();
});

test('log subscriptions are released only after the last log node closes', async () => {
    const calls = [];
    const client = { isClientReady: () => true };
    const manager = {
        recoveryManager: { incrementNodeCount() {} },
        handleNodeUnregistered() {},
        connectionManager: { connections: new Map([['a', client]]), getConnectionState: () => 'connected' },
        getConnection: async () => client,
        operationManager: {
            subscribeToLogs: async () => calls.push('subscribe'),
            unsubscribeFromLogs: async () => calls.push('unsubscribe')
        }
    };
    const registry = new NodeRegistry(manager);
    registry.log = quiet;
    await Promise.all(['one', 'two'].map(nodeId =>
        registry.subscribeToLogs(nodeId, 'a', () => {}, {}, 'info', false, manager)));
    await registry.unsubscribeFromLogs('one', 'a', manager);
    assert.deepStrictEqual(calls, ['subscribe']);
    await registry.unsubscribeFromLogs('two', 'a', manager);
    assert.deepStrictEqual(calls, ['subscribe', 'unsubscribe']);
    registry.cleanup();
});

test('a failed object subscription is retried on an established connection', async () => {
    let attempts = 0;
    let ready = false;
    const client = { isClientReady: () => true };
    const manager = {
        recoveryManager: { incrementNodeCount() {} },
        handleNodeUnregistered() {},
        connectionManager: { connections: new Map([['a', client]]), getConnectionState: () => 'connected' },
        getConnection: async () => client,
        operationManager: {
            subscribeObjects: async () => {
                if (++attempts === 1) throw new Error('denied');
            },
            unsubscribeObjects: async () => {}
        }
    };
    const registry = new NodeRegistry(manager);
    registry.log = quiet;
    const callback = () => {};
    callback.onSubscribed = () => { ready = true; };
    try {
        await assert.rejects(registry.subscribeObjects('node', 'a', 'device.*', callback, {}, false, manager));
        assert.strictEqual(ready, false);
        await waitFor(() => ready);
        assert.strictEqual(attempts, 2);
        await registry.unsubscribeObjects('node', 'a', 'device.*', manager);
    } finally {
        registry.cleanup();
    }
});

test('destroying authentication aborts an in-flight token request', async () => {
    const server = http.createServer((request, response) => { request.resume(); });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const client = { clientId: 'test', destroyed: false, useSSL: false, options: {} };
    const auth = new AuthManager(client);
    auth.log = quiet;
    const requestReceived = new Promise(resolve => server.once('request', resolve));
    try {
        const result = auth.getOAuthToken('127.0.0.1', server.address().port, 'user', 'password').catch(error => error);
        await requestReceived;
        client.destroyed = true;
        auth.destroy();
        assert.match((await result).message, /destroyed/);
        assert.strictEqual(auth.pendingTokenRequests.size, 0);
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
});

test('clearing a queue cancels scheduled operations', async () => {
    const queue = ManagerHelpers.createQueueProcessor(new Map(), new Map(), quiet);
    let started = false;
    const pending = queue.enqueue('a', async () => { started = true; }, 'write', 100);
    const result = pending.catch(error => error);
    queue.processQueue('a');
    queue.clearQueue('a', new Error('closed'));
    assert.match((await result).message, /closed/);
    await delay(60);
    assert.strictEqual(started, false);
});

test('two servers keep live state events and shared subscriptions separate', async () => {
    const manager = require('../lib/manager/websocket-manager');
    manager.log = quiet;
    manager.connectionManager.log = quiet;
    manager.nodeRegistry.log = quiet;
    manager.recoveryManager.log = quiet;
    manager.operationManager.log = quiet;
    const servers = [];
    const peers = [];
    const commands = [[], []];
    const received = [];
    const statuses = [];
    try {
        for (let index = 0; index < 2; index++) {
            const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
            servers.push(server);
            server.on('connection', socket => {
                peers[index] = socket;
                socket.on('message', data => {
                    const message = JSON.parse(data.toString());
                    if (message[0] !== 3) return;
                    commands[index].push(message[2]);
                    const reply = () => socket.readyState === 1 &&
                        socket.send(JSON.stringify([3, message[1], null, [null]]));
                    if (message[2] === 'subscribe') setTimeout(reply, 180);
                    else reply();
                });
            });
            await new Promise(resolve => server.once('listening', resolve));
        }
        const configs = servers.map((server, index) => ({
            id: `config-${index}`, iobhost: '127.0.0.1', iobport: server.address().port
        }));
        const ids = configs.map(config => manager.getServerId(config));
        const callback = name => {
            const fn = (id, state) => received.push([name, id, state.val]);
            fn.onSubscribed = () => statuses.push(name);
            return fn;
        };
        const a = callback('a');
        const a2 = callback('a2');
        const b = callback('b');
        await Promise.all([
            manager.subscribe('a', ids[0], 'device.x', a, configs[0]),
            manager.subscribe('a2', ids[0], 'device.x', a2, configs[0]),
            manager.subscribe('b', ids[1], 'device.x', b, configs[1])
        ]);
        peers.forEach(socket => socket.send(JSON.stringify([0, 0, '___ready___', []])));
        await waitFor(() => commands[0].includes('subscribe'));
        await manager.subscribe('a3', ids[0], 'device.x', callback('a3'), configs[0]);
        await waitFor(() => statuses.includes('a') && statuses.includes('a2') && statuses.includes('a3') && statuses.includes('b'));
        assert.strictEqual(commands[0].filter(name => name === 'subscribe').length, 1);
        peers[0].send(JSON.stringify([0, 1, 'stateChange', ['device.x', { val: 123 }]]));
        await waitFor(() => received.length === 3);
        assert.deepStrictEqual(received.map(item => item[0]).sort(), ['a', 'a2', 'a3']);
        await manager.unsubscribe('a', ids[0], 'device.x');
        assert.strictEqual(commands[0].filter(name => name === 'unsubscribe').length, 0);
        await manager.unsubscribe('a2', ids[0], 'device.x');
        assert.strictEqual(commands[0].filter(name => name === 'unsubscribe').length, 0);
        await manager.unsubscribe('a3', ids[0], 'device.x');
        assert.strictEqual(commands[0].filter(name => name === 'unsubscribe').length, 1);
        await manager.unsubscribe('b', ids[1], 'device.x');
        await delay(350);
    } finally {
        for (const server of servers) {
            for (const client of server.clients) client.terminate();
            await new Promise(resolve => server.close(resolve));
        }
    }
});

test('a state node recovers when its initially unavailable server starts', async () => {
    const server = net.createServer();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    await new Promise(resolve => server.close(resolve));
    const manager = require('../lib/manager/websocket-manager');
    manager.log = quiet;
    manager.connectionManager.log = quiet;
    manager.nodeRegistry.log = quiet;
    manager.recoveryManager.log = quiet;
    manager.operationManager.log = quiet;
    const config = { id: 'offline', iobhost: '127.0.0.1', iobport: port };
    const serverId = manager.getServerId(config);
    let websocketServer;
    let subscribed = false;
    const callback = () => {};
    callback.onSubscribed = () => { subscribed = true; };
    try {
        await assert.rejects(manager.subscribe('node', serverId, 'device.x', callback, config));
        assert.strictEqual(manager.recoveryManager.getNodeCount(serverId), 1);
        assert.strictEqual(manager.recoveryManager.getRecoveryStatus(serverId).retryScheduled, true);
        websocketServer = new WebSocketServer({ port, host: '127.0.0.1' });
        websocketServer.on('connection', socket => {
            socket.on('message', data => {
                const message = JSON.parse(data.toString());
                if (message[0] === 3) socket.send(JSON.stringify([3, message[1], null, [null]]));
            });
            socket.send(JSON.stringify([0, 0, '___ready___', []]));
        });
        await new Promise(resolve => websocketServer.once('listening', resolve));
        await waitFor(() => subscribed, 1200);
        await manager.unsubscribe('node', serverId, 'device.x');
        assert.strictEqual(manager.recoveryManager.getNodeCount(serverId), 0);
    } finally {
        await manager.cleanup();
        if (websocketServer) {
            for (const client of websocketServer.clients) client.terminate();
            await new Promise(resolve => websocketServer.close(resolve));
        }
    }
});

(async () => {
    let failed = 0;
    for (const { name, fn } of tests) {
        try {
            await fn();
            console.log(`ok - ${name}`);
        } catch (error) {
            failed++;
            console.error(`not ok - ${name}\n${error.stack}`);
        }
    }
    if (failed) process.exitCode = 1;
})();
