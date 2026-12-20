/**
 * End-to-end tests: the client of the adapter against a real node-opcua server,
 * and the server of the adapter against a real node-opcua client.
 */
const assert = require('node:assert');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const opcua = require('node-opcua');

const { OPCUAClient } = require('../build/lib/client');
const { OPCUAServer } = require('../build/lib/server');
const { MockAdapter } = require('./lib/mockAdapter');

const PASSWORD = 'pa§$w€rd"ä!';
const tmp = mkdtempSync(join(tmpdir(), 'opcua-test-'));

function wait(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitFor(check, timeout = 10000, text = 'condition') {
    const start = Date.now();
    while (Date.now() - start < timeout) {
        const result = await check();
        if (result) {
            return result;
        }
        await wait(50);
    }
    throw new Error(`Timeout waiting for ${text}`);
}

/** Creates a test server with variables of different types, a method and history */
async function createTestServer(port) {
    const server = new opcua.OPCUAServer({
        port,
        serverCertificateManager: new opcua.OPCUACertificateManager({
            rootFolder: join(tmp, 'test-server-pki'),
            automaticallyAcceptUnknownCertificate: true,
        }),
        allowAnonymous: true,
        userManager: { isValidUser: (user, password) => user === 'user' && password === PASSWORD },
    });
    await server.initialize();
    const addressSpace = server.engine.addressSpace;
    const ns = addressSpace.getOwnNamespace();
    const device = ns.addObject({ organizedBy: addressSpace.rootFolder.objects, browseName: 'Device' });
    const rw = 'CurrentRead | CurrentWrite';
    const nodes = {};

    nodes.temperature = ns.addAnalogDataItem({
        componentOf: device,
        nodeId: 's=Temperature',
        browseName: 'Temperature',
        dataType: 'Double',
        accessLevel: rw,
        userAccessLevel: rw,
        engineeringUnitsRange: { low: -40, high: 100 },
        engineeringUnits: opcua.makeEUInformation('°C', '°C', 'degree Celsius'),
        value: { dataType: opcua.DataType.Double, value: 21.5 },
    });
    addressSpace.installHistoricalDataNode(nodes.temperature);

    nodes.counter = ns.addVariable({
        componentOf: device,
        nodeId: 's=Counter',
        browseName: 'Counter',
        dataType: 'Int64',
        accessLevel: 'CurrentRead',
        userAccessLevel: 'CurrentRead',
        value: { dataType: opcua.DataType.Int64, arrayType: opcua.VariantArrayType.Scalar, value: [1, 705032704] },
    });
    nodes.switch = ns.addVariable({
        componentOf: device,
        nodeId: 's=Switch',
        browseName: 'Switch',
        dataType: 'Boolean',
        accessLevel: rw,
        userAccessLevel: rw,
        value: { dataType: opcua.DataType.Boolean, value: false },
    });
    nodes.text = ns.addVariable({
        componentOf: device,
        nodeId: 's=Text',
        browseName: 'Text',
        dataType: 'String',
        accessLevel: rw,
        userAccessLevel: rw,
        value: { dataType: opcua.DataType.String, value: 'initial' },
    });
    nodes.time = ns.addVariable({
        componentOf: device,
        nodeId: 's=Time',
        browseName: 'Time',
        dataType: 'DateTime',
        accessLevel: 'CurrentRead',
        userAccessLevel: 'CurrentRead',
        value: { dataType: opcua.DataType.DateTime, value: new Date('2026-01-02T03:04:05Z') },
    });
    nodes.array = ns.addVariable({
        componentOf: device,
        nodeId: 's=Array',
        browseName: 'Array',
        dataType: 'Double',
        valueRank: 1,
        arrayDimensions: [3],
        accessLevel: rw,
        userAccessLevel: rw,
        value: { dataType: opcua.DataType.Double, arrayType: opcua.VariantArrayType.Array, value: [1, 2, 3] },
    });
    const buildInfoType = addressSpace.findDataType('BuildInfo');
    nodes.info = ns.addVariable({
        componentOf: device,
        nodeId: 's=Info',
        browseName: 'Info',
        dataType: buildInfoType,
        accessLevel: rw,
        userAccessLevel: rw,
        value: {
            dataType: opcua.DataType.ExtensionObject,
            value: addressSpace.constructExtensionObject(buildInfoType, { productName: 'PLC', softwareVersion: '1.0' }),
        },
    });
    nodes.bad = ns.addVariable({
        componentOf: device,
        nodeId: 's=Bad',
        browseName: 'Bad',
        dataType: 'Double',
        accessLevel: 'CurrentRead',
        userAccessLevel: 'CurrentRead',
    });
    nodes.bad.setValueFromSource({ dataType: opcua.DataType.Double, value: 0 }, opcua.StatusCodes.BadSensorFailure);

    nodes.add = ns.addMethod(device, {
        nodeId: 's=Add',
        browseName: 'Add',
        inputArguments: [
            { name: 'a', dataType: opcua.DataType.Double },
            { name: 'b', dataType: opcua.DataType.Double },
        ],
        outputArguments: [{ name: 'sum', dataType: opcua.DataType.Double }],
    });
    nodes.add.bindMethod((inputArguments, _context, callback) =>
        callback(null, {
            statusCode: opcua.StatusCodes.Good,
            outputArguments: [{ dataType: opcua.DataType.Double, value: inputArguments[0].value + inputArguments[1].value }],
        }),
    );

    await server.start();
    return { server, nodes, device };
}

describe('OPC UA client of the adapter', function () {
    this.timeout(60000);

    const port = 26000 + Math.floor(Math.random() * 1000);
    const url = `opc.tcp://localhost:${port}`;
    let testServer;
    let adapter;
    let client;
    const id = name => `opcua.0.vars.Device.${name}`;

    before(async function () {
        this.timeout(120000);
        testServer = await createTestServer(port);
        adapter = new MockAdapter({});
        client = new OPCUAClient(adapter, {
            clientEndpointUrl: url,
            pkiFolder: join(tmp, 'client-pki'),
            clientReconnectInterval: 1000,
            publishingInterval: 100,
            samplingInterval: 50,
            logger: adapter.log,
        });
        adapter.onObjectChange = (_id, obj) => client.onObjectChange(_id, obj);
        const connected = new Promise(resolve => client.once('connect', resolve));
        await client.start();
        await connected;
    });

    after(async () => {
        await client?.destroy();
        await testServer?.server.shutdown();
    });

    it('browses the address space', async () => {
        const objects = await client.browse('i=85');
        const device = objects.find(item => item.name === 'Device');
        assert.ok(device, 'Device not found');
        assert.strictEqual(device.type, 'folder');
        const children = await client.browse(device.id);
        const names = children.map(item => item.name);
        for (const name of ['Temperature', 'Counter', 'Switch', 'Array', 'Info', 'Add']) {
            assert.ok(names.includes(name), `${name} not found in ${names}`);
        }
        assert.strictEqual(children.find(item => item.name === 'Temperature').native.nodeClass, 'Variable');
        // the analog item has properties, e.g. the unit: a variable can be browsed too
        const properties = await client.browse('ns=1;s=Temperature');
        assert.ok(properties.find(item => item.name === 'EngineeringUnits'));
    });

    it('creates objects with type, access, unit and range of the variables', async () => {
        for (const name of ['Temperature', 'Counter', 'Switch', 'Text', 'Time', 'Array', 'Info', 'Bad']) {
            await client.addState({ nodeId: `ns=1;s=${name}`, iobName: `Device.${name}`, fullPath: name });
        }
        const temperature = adapter.objects[id('Temperature')];
        assert.strictEqual(temperature.common.type, 'number');
        assert.strictEqual(temperature.common.unit, '°C');
        assert.strictEqual(temperature.common.min, -40);
        assert.strictEqual(temperature.common.max, 100);
        assert.strictEqual(temperature.common.write, true);
        assert.strictEqual(temperature.common.role, 'level');
        assert.strictEqual(temperature.native.dataType, opcua.DataType.Double);
        assert.strictEqual(temperature.native.nsUri, testServer.server.engine.addressSpace.getOwnNamespace().namespaceUri);

        const counter = adapter.objects[id('Counter')];
        assert.strictEqual(counter.common.write, false);
        assert.strictEqual(counter.common.role, 'value');

        assert.strictEqual(adapter.objects[id('Array')].common.type, 'array');
        assert.strictEqual(adapter.objects[id('Time')].common.role, 'value.time');
        const info = adapter.objects[id('Info')];
        assert.strictEqual(info.common.type, 'object');
        assert.ok(opcua.sameNodeId(opcua.resolveNodeId(info.native.dataTypeId), opcua.resolveNodeId('i=338')), info.native.dataTypeId);
    });

    it('subscribes the values with quality', async () => {
        await adapter.waitForState(id('Temperature'), s => s.val === 21.5 && s.ack && s.q === 0);
        await adapter.waitForState(id('Counter'), s => s.val === 5000000000);
        await adapter.waitForState(id('Array'), s => s.val === '[1,2,3]');
        await adapter.waitForState(id('Time'), s => s.val === new Date('2026-01-02T03:04:05Z').getTime());
        await adapter.waitForState(id('Info'), s => typeof s.val === 'string' && JSON.parse(s.val).productName === 'PLC');
        // a bad value of the server is reported as quality "sensor reports error"
        await adapter.waitForState(id('Bad'), s => s.q === 0x84);
    });

    it('receives changes of the server', async () => {
        testServer.nodes.temperature.setValueFromSource({ dataType: opcua.DataType.Double, value: 25 });
        await adapter.waitForState(id('Temperature'), s => s.val === 25 && s.ack);
    });

    it('writes values and confirms them with ack', async () => {
        client.onStateChange(id('Switch'), { val: true, ack: false, from: 'system.adapter.javascript.0' });
        await waitFor(() => testServer.nodes.switch.readValue().value.value === true, 5000, 'switch on the server');
        await adapter.waitForState(id('Switch'), s => s.val === true && s.ack);

        client.onStateChange(id('Array'), { val: '[4,5,6]', ack: false, from: 'system.adapter.javascript.0' });
        await waitFor(
            () => Array.from(testServer.nodes.array.readValue().value.value || []).join() === '4,5,6',
            5000,
            'array on the server',
        );
    });

    it('writes a structure from JSON', async () => {
        client.onStateChange(id('Info'), {
            val: JSON.stringify({ productName: 'New', softwareVersion: '2.0' }),
            ack: false,
            from: 'system.adapter.javascript.0',
        });
        await waitFor(() => testServer.nodes.info.readValue().value.value?.productName === 'New', 5000, 'structure on the server');
    });

    it('reports the error of a refused write', async () => {
        client.onStateChange(id('Counter'), { val: 1, ack: false, from: 'system.adapter.javascript.0' });
        await waitFor(
            () => adapter.logs.find(l => l.level === 'warn' && l.text.includes('Cannot write variable') && l.text.includes('Counter')),
            5000,
            'warning',
        );
    });

    it('does not write its own updates back', async () => {
        const before = testServer.nodes.text.readValue().value.value;
        client.onStateChange(id('Text'), { val: 'echo', ack: true, from: 'system.adapter.opcua.0' });
        await wait(300);
        assert.strictEqual(testServer.nodes.text.readValue().value.value, before);
    });

    it('reads, writes and calls methods for scripts', async () => {
        const read = await client.read('ns=1;s=Temperature');
        assert.strictEqual(read.value.value, 25);
        assert.strictEqual(read.value.dataType, 'Double');
        const list = await client.read(['ns=1;s=Switch', id('Text')]);
        assert.strictEqual(list.length, 2);

        await client.write('ns=1;s=Text', 'hello');
        assert.strictEqual(testServer.nodes.text.readValue().value.value, 'hello');
        await client.write('ns=1;s=Switch', 0, 'Boolean');
        assert.strictEqual(testServer.nodes.switch.readValue().value.value, false);

        const result = await client.callMethod(testServer.device.nodeId.toString(), 'ns=1;s=Add', [2, 3]);
        assert.deepStrictEqual(result.outputArguments, [5]);
    });

    it('reads the history', async () => {
        testServer.nodes.temperature.setValueFromSource({ dataType: opcua.DataType.Double, value: 26 });
        await wait(100);
        const history = await client.readHistory('ns=1;s=Temperature', Date.now() - 60000, Date.now() + 1000);
        assert.ok(history.length >= 2, `only ${history.length} values`);
        assert.strictEqual(history[history.length - 1].val, 26);
        // no bounding values without a value
        assert.ok(history.every(entry => entry.val !== null), JSON.stringify(history));
    });

    it('unsubscribes a deleted variable', async () => {
        await client.delState('ns=1;s=Switch');
        assert.ok(!adapter.objects[id('Switch')]);
        const subscribes = await client.getSubscribes();
        assert.ok(!subscribes['ns=1;s=Switch']);
        assert.ok(subscribes['ns=1;s=Temperature']);
    });

    it('tests the connection with user and password (special characters)', async () => {
        const options = { clientEndpointUrl: url, pkiFolder: join(tmp, 'client-pki'), authType: 'basic', basicUserName: 'user' };
        const info = await OPCUAClient.testConnection({ ...options, basicUserPassword: PASSWORD }, adapter.log);
        assert.ok(typeof info === 'string');
        await assert.rejects(() => OPCUAClient.testConnection({ ...options, basicUserPassword: 'wrong' }, adapter.log), err => {
            // the admin gets the text of the error, no empty object
            assert.ok(err.message.length > 0);
            return true;
        });
    });

    it('lists the endpoints of the server', async () => {
        const list = await OPCUAClient.getEndpoints({ clientEndpointUrl: url, pkiFolder: join(tmp, 'client-pki') }, adapter.log);
        assert.ok(list.find(endpoint => endpoint.securityMode === 'none'));
        assert.ok(list.find(endpoint => endpoint.securityMode === 'signAndEncrypt' && endpoint.securityPolicy === 'basic256Sha256'));
        assert.ok(list[0].userTokens.includes('basic'));
    });

    it('reconnects and subscribes again after a restart of the server', async function () {
        this.timeout(90000);
        await testServer.server.shutdown();
        // while the server is away, the values stay, but the quality says "not connected"
        await adapter.waitForState(id('Counter'), s => s.q === 0x42, 30000);
        testServer = await createTestServer(port);
        await waitFor(() => client.connected, 60000, 'reconnection');
        // the values are read again, so the quality is good again, even if a value did not change
        await adapter.waitForState(id('Counter'), s => s.q === 0, 30000);
        testServer.nodes.temperature.setValueFromSource({ dataType: opcua.DataType.Double, value: 30 });
        await adapter.waitForState(id('Temperature'), s => s.val === 30, 30000);
    });
});

describe('OPC UA server of the adapter', function () {
    this.timeout(60000);

    const port = 27000 + Math.floor(Math.random() * 1000);
    let adapter;
    let server;
    let client;
    let session;

    const objects = {
        'javascript.0.temp': {
            type: 'state',
            common: { name: 'Temperature', type: 'number', role: 'value.temperature', unit: '°C', min: 0, max: 100, read: true, write: true },
            native: {},
        },
        'javascript.0.flag': {
            type: 'state',
            common: { name: 'Flag', type: 'boolean', role: 'indicator', read: true, write: false },
            native: {},
        },
        'javascript.0.text': {
            type: 'state',
            common: { name: { en: 'Text', de: 'Text' }, type: 'string', role: 'text', read: true, write: true },
            native: {},
        },
        'javascript.0.a.b': {
            type: 'state',
            common: { name: 'Parent', type: 'number', role: 'value', read: true, write: true },
            native: {},
        },
        'javascript.0.a.b.c': {
            type: 'state',
            common: { name: 'Child', type: 'number', role: 'value', read: true, write: true },
            native: {},
        },
    };

    const readNode = async id => session.read({ nodeId: `ns=1;s=${id}`, attributeId: opcua.AttributeIds.Value });

    before(async function () {
        this.timeout(120000);
        adapter = new MockAdapter({});
        const states = {
            'javascript.0.temp': { val: 21, ack: true, ts: Date.now(), q: 0 },
            'javascript.0.flag': { val: true, ack: true, ts: Date.now(), q: 0 },
            'javascript.0.text': { val: 'abc', ack: true, ts: Date.now(), q: 0 },
            'javascript.0.a.b': { val: 1, ack: true, ts: Date.now(), q: 0 },
            'javascript.0.a.b.c': { val: 2, ack: true, ts: Date.now(), q: 0 },
        };
        server = new OPCUAServer(adapter, states, { ...objects }, {
            port,
            pkiFolder: join(tmp, 'server-pki'),
            allowAnonymous: true,
        });
        await server.start();

        client = opcua.OPCUAClient.create({
            endpointMustExist: false,
            connectionStrategy: { maxRetry: 1, initialDelay: 100 },
            clientCertificateManager: new opcua.OPCUACertificateManager({
                rootFolder: join(tmp, 'test-client-pki'),
                automaticallyAcceptUnknownCertificate: true,
            }),
        });
        await client.connect(`opc.tcp://localhost:${port}/UA/IoBroker`);
        session = await client.createSession();
    });

    after(async () => {
        await session?.close();
        await client?.disconnect();
        await new Promise(resolve => server.destroy(resolve));
    });

    it('publishes the states with their values', async () => {
        assert.strictEqual((await readNode('javascript.0.temp')).value.value, 21);
        assert.strictEqual((await readNode('javascript.0.flag')).value.value, true);
        assert.strictEqual((await readNode('javascript.0.text')).value.value, 'abc');
        // a state can be the parent of another state
        assert.strictEqual((await readNode('javascript.0.a.b')).value.value, 1);
        assert.strictEqual((await readNode('javascript.0.a.b.c')).value.value, 2);
        assert.strictEqual(server.getInfo().nodes, 5);
    });

    it('publishes the unit of a number', async () => {
        const result = await session.browse({
            nodeId: 'ns=1;s=javascript.0.temp',
            referenceTypeId: 'HasProperty',
            browseDirection: opcua.BrowseDirection.Forward,
            resultMask: 63,
        });
        assert.ok(result.references.find(ref => ref.browseName.name === 'EngineeringUnits'));
    });

    it('pushes changes immediately to subscribed clients', async () => {
        const subscription = await session.createSubscription2({ requestedPublishingInterval: 50, publishingEnabled: true });
        const item = await subscription.monitor(
            { nodeId: 'ns=1;s=javascript.0.temp', attributeId: opcua.AttributeIds.Value },
            { samplingInterval: 0, queueSize: 10 },
            opcua.TimestampsToReturn.Both,
        );
        const values = [];
        item.on('changed', dataValue => values.push(dataValue.value.value));
        await waitFor(() => values.includes(21), 5000, 'initial value');
        server.onStateChange('javascript.0.temp', { val: 22.5, ack: true, ts: Date.now(), q: 0 });
        await waitFor(() => values.includes(22.5), 2000, 'pushed value');
        await subscription.terminate();
    });

    it('maps the quality to the status code', async () => {
        server.onStateChange('javascript.0.temp', { val: 22.5, ack: true, ts: Date.now(), q: 0x42 });
        const dataValue = await readNode('javascript.0.temp');
        assert.ok(dataValue.statusCode.equals(opcua.StatusCodes.BadNotConnected), dataValue.statusCode.toString());
        server.onStateChange('javascript.0.temp', { val: 23, ack: true, ts: Date.now(), q: 0 });
    });

    it('writes values of clients into ioBroker with ack=false', async () => {
        const statusCode = await session.write({
            nodeId: 'ns=1;s=javascript.0.temp',
            attributeId: opcua.AttributeIds.Value,
            value: { value: { dataType: opcua.DataType.Double, value: 30 } },
        });
        assert.ok(statusCode.isGood(), statusCode.toString());
        const state = await adapter.waitForState('javascript.0.temp', s => s.val === 30, 2000);
        assert.strictEqual(state.ack, false);
    });

    it('refuses to write a read-only state', async () => {
        const statusCode = await session.write({
            nodeId: 'ns=1;s=javascript.0.flag',
            attributeId: opcua.AttributeIds.Value,
            value: { value: { dataType: opcua.DataType.Boolean, value: false } },
        });
        assert.ok(statusCode.isBad(), statusCode.toString());
        assert.strictEqual(adapter.states['javascript.0.flag'], undefined);
    });

    it('does not acknowledge a state, when a client reads it', async () => {
        server.onStateChange('javascript.0.text', { val: 'command', ack: false, ts: Date.now(), q: 0 });
        await readNode('javascript.0.text');
        assert.strictEqual(adapter.states['javascript.0.text'], undefined);
    });

    it('adds and removes nodes of new and deleted objects', async () => {
        adapter.states['javascript.0.new'] = { val: 7, ack: true, ts: Date.now(), q: 0 };
        await server.onObjectChange('javascript.0.new', {
            type: 'state',
            common: { name: 'New', type: 'number', role: 'value', read: true, write: true },
            native: {},
        });
        assert.strictEqual((await readNode('javascript.0.new')).value.value, 7);
        await server.onObjectChange('javascript.0.new', null);
        const dataValue = await readNode('javascript.0.new');
        assert.ok(dataValue.statusCode.equals(opcua.StatusCodes.BadNodeIdUnknown), dataValue.statusCode.toString());
    });
});

describe('Authentication of the OPC UA server', function () {
    this.timeout(60000);

    const port = 28000 + Math.floor(Math.random() * 1000);
    let adapter;
    let server;

    before(async function () {
        this.timeout(120000);
        adapter = new MockAdapter({});
        server = new OPCUAServer(
            adapter,
            { 'javascript.0.x': { val: 1, ack: true, ts: Date.now(), q: 0 } },
            { 'javascript.0.x': { type: 'state', common: { name: 'x', type: 'number', role: 'value', read: true, write: true }, native: {} } },
            {
                port,
                pkiFolder: join(tmp, 'server-pki-auth'),
                allowAnonymous: false,
                userName: 'opc',
                userPassword: PASSWORD,
                iobUsers: true,
                readOnly: true,
            },
        );
        await server.start();
    });

    after(async () => {
        await new Promise(resolve => server.destroy(resolve));
    });

    async function connect(userIdentity) {
        const client = opcua.OPCUAClient.create({
            endpointMustExist: false,
            connectionStrategy: { maxRetry: 1, initialDelay: 100 },
            clientCertificateManager: new opcua.OPCUACertificateManager({
                rootFolder: join(tmp, 'test-client-pki'),
                automaticallyAcceptUnknownCertificate: true,
            }),
        });
        await client.connect(`opc.tcp://localhost:${port}/UA/IoBroker`);
        try {
            const session = await client.createSession(userIdentity);
            await session.close();
            return true;
        } catch {
            return false;
        } finally {
            await client.disconnect();
        }
    }

    it('refuses anonymous clients', async () => {
        assert.strictEqual(await connect({ type: opcua.UserTokenType.Anonymous }), false);
    });

    it('accepts the configured user', async () => {
        assert.strictEqual(await connect({ type: opcua.UserTokenType.UserName, userName: 'opc', password: PASSWORD }), true);
        assert.strictEqual(await connect({ type: opcua.UserTokenType.UserName, userName: 'opc', password: 'wrong' }), false);
    });

    it('accepts ioBroker users', async () => {
        assert.strictEqual(await connect({ type: opcua.UserTokenType.UserName, userName: 'admin', password: 'iobroker' }), true);
        assert.strictEqual(await connect({ type: opcua.UserTokenType.UserName, userName: 'admin', password: 'x' }), false);
    });

    it('refuses writes in read-only mode', async () => {
        const client = opcua.OPCUAClient.create({
            endpointMustExist: false,
            connectionStrategy: { maxRetry: 1, initialDelay: 100 },
            clientCertificateManager: new opcua.OPCUACertificateManager({
                rootFolder: join(tmp, 'test-client-pki'),
                automaticallyAcceptUnknownCertificate: true,
            }),
        });
        await client.connect(`opc.tcp://localhost:${port}/UA/IoBroker`);
        const session = await client.createSession({ type: opcua.UserTokenType.UserName, userName: 'opc', password: PASSWORD });
        const statusCode = await session.write({
            nodeId: 'ns=1;s=javascript.0.x',
            attributeId: opcua.AttributeIds.Value,
            value: { value: { dataType: opcua.DataType.Double, value: 5 } },
        });
        await session.close();
        await client.disconnect();
        assert.ok(statusCode.isBad(), statusCode.toString());
    });
});

after(() => {
    try {
        rmSync(tmp, { recursive: true, force: true });
    } catch {
        // ignore
    }
});
