/**
 *
 *      ioBroker OPC UA Adapter
 *
 *      (c) 2016-2026 bluefox <dogafox@gmail.com>
 *
 *      MIT License
 *
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as utils from '@iobroker/adapter-core'; // Get common adapter utils

import { OPCUAClient, type AddStateMessage } from './lib/client';
import { OPCUAServer } from './lib/server';
import type { ClientOptions, OpcUaObjects, OpcUaStates } from './lib/types';

const messageboxRegex = /\.messagebox$/;

interface CertificatesResult {
    certificates?: ioBroker.Certificates;
    leConfig?: boolean;
    error?: Error | null;
}

function errorText(error: unknown): string {
    if (error instanceof Error) {
        return error.message;
    }
    return typeof error === 'string' ? error : JSON.stringify(error);
}

/**
 * Explains the usual reasons, why a connection fails. The admin translates the returned key.
 *
 * @param text error text of node-opcua
 */
function connectionHint(text: string): string | undefined {
    if (/BadUserAccessDenied|BadIdentityToken/.test(text)) {
        return 'hint_wrong_password';
    }
    if (/BadCertificate|BadSecurityChecksFailed/.test(text)) {
        return 'hint_certificate';
    }
    if (/BadSecurityModeRejected|BadSecurityPolicyRejected|endpoint/i.test(text) && /security|cannot find/i.test(text)) {
        return 'hint_security';
    }
    if (/ECONNREFUSED/.test(text)) {
        return 'hint_refused';
    }
    if (/ENOTFOUND|EAI_AGAIN/.test(text)) {
        return 'hint_unknown_host';
    }
    if (/timeout|timed out|ETIMEDOUT|EHOSTUNREACH/i.test(text)) {
        return 'hint_timeout';
    }
    return undefined;
}

export class OpcUaAdapter extends utils.Adapter {
    private server: OPCUAServer | null = null;
    private client: OPCUAClient | null = null;
    private states: OpcUaStates = {};
    private readonly objects: OpcUaObjects = {};
    /** Own certificate, if the certificates of ioBroker are used. Otherwise node-opcua creates one in the PKI folder */
    private certificateFile: string | undefined;
    private privateKeyFile: string | undefined;
    private dataDir = '';

    public constructor(options: Partial<utils.AdapterOptions> = {}) {
        super({ ...options, name: 'opcua' });

        this.on('ready', () => this.onReady());
        this.on('message', obj => this.onMessage(obj));
        this.on('unload', cb => this.onUnload(cb));
        this.on('stateChange', (id, state) => this.onStateChange(id, state));
        this.on('objectChange', (id, obj) => this.onObjectChange(id, obj));
    }

    private get pkiFolder(): string {
        return join(this.dataDir, 'pki');
    }

    private async onReady(): Promise<void> {
        void this.checkPasswordMigration();

        this.dataDir = utils.getAbsoluteInstanceDataDir(this);
        try {
            mkdirSync(this.dataDir, { recursive: true });
        } catch (err) {
            this.log.warn(`Cannot create the data folder ${this.dataDir}: ${errorText(err)}`);
        }

        const data = await this.readCertificates(this.config.authType);
        if (data.error) {
            this.log.error(
                `Cannot enable secure OPC UA server/client, because no certificates found: ${this.config.certPublic}, ${this.config.certPrivate}`,
            );
            return;
        }

        this.config.certificates = data.certificates;
        this.config.leConfig = data.leConfig;

        if (data.certificates) {
            const files = this.storeCertificates(data.certificates, 'certificate.pem', 'privatekey.pem');
            this.certificateFile = files.cert;
            this.privateKeyFile = files.key;
        }

        await this.main();
    }

    /**
     * Writes the certificates of ioBroker into the data folder of the instance, because node-opcua needs files
     *
     * @param certificates the certificates
     * @param certName file name of the public certificate
     * @param keyName file name of the private key
     */
    private storeCertificates(certificates: ioBroker.Certificates, certName: string, keyName: string): { cert: string; key: string } {
        const cert = join(this.dataDir, certName);
        const key = join(this.dataDir, keyName);
        if (!existsSync(cert) || readFileSync(cert).toString('utf8') !== certificates.cert) {
            writeFileSync(cert, certificates.cert);
        }
        if (!existsSync(key) || readFileSync(key).toString('utf8') !== certificates.key) {
            writeFileSync(key, certificates.key);
        }
        return { cert, key };
    }

    private onUnload(cb?: () => void): void {
        // Only client or server can be defined
        if (this.client) {
            void this.client.destroy(cb);
        } else if (this.server) {
            this.server.destroy(cb);
        } else {
            cb?.();
        }
    }

    private onObjectChange(id: string, obj: ioBroker.Object | null | undefined): void {
        if (this.config.type === 'server') {
            void this.server?.onObjectChange(id, obj);
        } else {
            this.client?.onObjectChange(id, obj);
        }
    }

    // is called if a subscribed state changes
    private onStateChange(id: string, state: ioBroker.State | null | undefined): void {
        if (!id) {
            return;
        }

        if (this.config.type === 'server') {
            // State deleted
            if (!state) {
                this.server?.onStateChange(id, null);
                return;
            }
        }
        if (!state) {
            return;
        }

        // you can use the ack flag to detect if state is desired or acknowledged
        if ((this.config.sendAckToo || !state.ack) && !messageboxRegex.test(id)) {
            if (this.config.type === 'server') {
                const old = this.states[id];
                // If value really changed
                if (!this.config.onchange || !old || old.val !== state.val || old.ack !== state.ack || old.q !== state.q) {
                    this.server?.onStateChange(id, state);
                }
            } else {
                this.client?.onStateChange(id, state);
            }
        }
    }

    /**
     * Since the password is listed in `encryptedNative`, a password that was stored as plain text
     * by an older version cannot be decrypted anymore. Inform the user once, that it must be entered again.
     */
    private async checkPasswordMigration(): Promise<void> {
        if (this.config.authType !== 'basic' || !this.config.basicUserPassword || this.config.passwordMigrated) {
            return;
        }

        const text =
            'The password is stored encrypted now. The previously saved password cannot be read anymore and must be entered again in the instance settings.';
        this.log.warn(text);

        try {
            await this.registerNotification('opcua', 'passwordMigration', text);
        } catch (e: any) {
            this.log.warn(`Cannot register the notification about the password: ${e.message}`);
        }
    }

    private readCertificates(type: string, publicCert?: string, privateCert?: string): Promise<CertificatesResult> {
        return new Promise(resolve => {
            if (type !== 'cert') {
                resolve({});
                return;
            }

            if (publicCert && privateCert) {
                this.getCertificates(publicCert, privateCert, undefined, (error, certificates, leConfig) =>
                    resolve({ certificates, leConfig, error }),
                );
            } else {
                this.getCertificates(undefined, undefined, undefined, (error, certificates, leConfig) =>
                    resolve({ certificates, leConfig, error }),
                );
            }
        });
    }

    private reply(obj: ioBroker.Message, result: unknown): void {
        if (obj.callback) {
            this.sendTo(obj.from, obj.command, result as ioBroker.MessagePayload, obj.callback);
        }
    }

    /**
     * Errors are sent as text: an Error object arrives as `{}` in the admin and broke its page
     *
     * @param obj the message
     * @param error the error
     */
    private replyError(obj: ioBroker.Message, error: unknown): void {
        this.reply(obj, { error: errorText(error) });
    }

    /**
     * Runs a command, that needs the connected client, and sends the result or the error back
     *
     * @param obj the message
     * @param handler the command
     */
    private withClient(obj: ioBroker.Message, handler: (client: OPCUAClient, message: any) => Promise<unknown>): void {
        if (!this.client) {
            this.replyError(obj, this.config.type === 'server' ? 'This instance is an OPC UA server, not a client' : 'no connection');
            return;
        }
        handler(this.client, obj.message)
            .then(result => this.reply(obj, result))
            .catch(error => this.replyError(obj, error));
    }

    private onMessage(obj: ioBroker.Message): void {
        if (!obj?.command) {
            return;
        }

        switch (obj.command) {
            case 'test':
                // Try to connect to the OPC UA server with the settings from the admin
                if (obj.callback && obj.message) {
                    void this.testConnection(obj);
                }
                break;

            case 'endpoints':
                if (obj.callback && obj.message) {
                    void this.getEndpoints(obj);
                }
                break;

            case 'uuid':
                if (obj.callback) {
                    void this.getForeignObjectAsync('system.meta.uuid').then(uuidObj =>
                        this.reply(obj, { uuid: uuidObj?.native?.uuid }),
                    );
                }
                break;

            case 'serverInfo':
                this.reply(obj, this.server ? this.server.getInfo() : { running: false, endpoints: [], nodes: 0, clients: [] });
                break;

            case 'browse':
                // the admin sends the node ID as plain string, an object with "path" or "nodeId" is accepted too
                this.withClient(obj, async (client, message) => {
                    const path = typeof message === 'string' ? message : message?.path || message?.nodeId || '';
                    const list = await client.browse(path);
                    return { list, path };
                });
                break;

            case 'read':
                // nodeId, [nodeId, ...] or {nodeId}/{nodeIds}
                this.withClient(obj, (client, message) => {
                    const target = typeof message === 'string' || Array.isArray(message) ? message : message?.nodeIds || message?.nodeId || message?.id;
                    if (!target) {
                        throw new Error('No node ID given');
                    }
                    return client.read(target);
                });
                break;

            case 'write':
                // {nodeId | id, value, dataType?}
                this.withClient(obj, async (client, message) => {
                    const target = message?.nodeId || message?.id;
                    if (!target || message.value === undefined) {
                        throw new Error('nodeId and value are required');
                    }
                    await client.write(target, message.value, message.dataType);
                    return { result: 'ok' };
                });
                break;

            case 'call':
                // {objectId, methodId, inputArguments: [value | {dataType, value}]}
                this.withClient(obj, (client, message) => {
                    if (!message?.objectId || !message?.methodId) {
                        throw new Error('objectId and methodId are required');
                    }
                    return client.callMethod(message.objectId, message.methodId, message.inputArguments || message.args || []);
                });
                break;

            case 'history':
                // {nodeId | id, start, end, count?}
                this.withClient(obj, async (client, message) => {
                    const target = message?.nodeId || message?.id;
                    if (!target) {
                        throw new Error('No node ID given');
                    }
                    const end = message.end ?? Date.now();
                    const start = message.start ?? (typeof end === 'number' ? end : Date.parse(end)) - 3600000;
                    return { result: await client.readHistory(target, start, end, message.count) };
                });
                break;

            case 'getSubscribes':
                this.withClient(obj, client => client.getSubscribes());
                break;

            case 'add': {
                const message = obj.message as AddStateMessage | AddStateMessage[];
                this.withClient(obj, async client => {
                    // one node or a list of nodes (e.g. all variables of a folder)
                    const list = Array.isArray(message) ? message : [message];
                    for (const node of list) {
                        if (node?.nodeId) {
                            await client.addState(node);
                        }
                    }
                    return client.getSubscribes();
                });
                break;
            }

            case 'del': {
                const message = obj.message as { nodeId: string } | { nodeId: string }[];
                this.withClient(obj, async client => {
                    const list = Array.isArray(message) ? message : [message];
                    for (const node of list) {
                        if (node?.nodeId) {
                            await client.delState(node.nodeId);
                        }
                    }
                    return client.getSubscribes();
                });
                break;
            }
        }
    }

    /**
     * Builds the client options from the settings, that the admin sends for a test
     *
     * @param message settings of the admin
     */
    private async getTestOptions(message: Record<string, any>): Promise<ClientOptions> {
        const data = await this.readCertificates(message.authType, message.certPublic, message.certPrivate);
        if (data.error) {
            throw new Error('Certificates not found');
        }
        let certPublic: string | undefined;
        let certPrivate: string | undefined;
        if (message.authType === 'cert' && data.certificates) {
            const files = this.storeCertificates(data.certificates, 'certificateTest.pem', 'privateKeyTest.pem');
            certPublic = files.cert;
            certPrivate = files.key;
        }
        return {
            clientEndpointUrl: message.clientEndpointUrl || '',
            certPublic,
            certPrivate,
            pkiFolder: this.pkiFolder,
            acceptUnknownCertificates: message.acceptUnknownCertificates !== false,
            // the test must use the same authentication as the running instance
            authType: message.authType,
            basicUserName: message.basicUserName,
            basicUserPassword: message.basicUserPassword,
            certSecurityMode: message.certSecurityMode,
            certSecurityPolicy: message.certSecurityPolicy,
        };
    }

    /**
     * Check from the admin UI, if the given endpoint can be reached
     *
     * @param obj message from the admin UI with the connection settings
     */
    private async testConnection(obj: ioBroker.Message): Promise<void> {
        try {
            const options = await this.getTestOptions(obj.message as Record<string, any>);
            const url = options.clientEndpointUrl.trim();
            if (!url || url === 'opc.tcp://') {
                throw new Error('No valid OPC UA endpoint URL');
            }
            const info = await OPCUAClient.testConnection(options, this.log);
            this.reply(obj, { result: info ? `Connected to ${info}` : 'Connected' });
        } catch (err) {
            const text = errorText(err);
            this.log.warn(`Test of the connection failed: ${text}`);
            this.reply(obj, { error: text, hint: connectionHint(text) });
        }
    }

    private async getEndpoints(obj: ioBroker.Message): Promise<void> {
        try {
            const options = await this.getTestOptions(obj.message as Record<string, any>);
            const list = await OPCUAClient.getEndpoints(options, this.log);
            this.reply(obj, { list });
        } catch (err) {
            const text = errorText(err);
            this.reply(obj, { error: text, hint: connectionHint(text) });
        }
    }

    private async startClient(): Promise<void> {
        // create a connected object and state
        const obj = await this.getObjectAsync('info.connection');
        if (obj?.common?.type !== 'boolean') {
            await this.setObjectAsync('info.connection', {
                type: 'state',
                common: {
                    role: 'indicator.connected',
                    name: 'If connected to OPC UA server',
                    type: 'boolean',
                    read: true,
                    write: false,
                    def: false,
                },
                native: {},
            });
        }
        await this.setStateAsync('info.connection', false, true);

        const client = new OPCUAClient(this, {
            clientEndpointUrl: this.config.clientEndpointUrl,
            certPublic: this.certificateFile,
            certPrivate: this.privateKeyFile,
            pkiFolder: this.pkiFolder,
            acceptUnknownCertificates: this.config.acceptUnknownCertificates !== false,
            clientReconnectInterval: this.config.clientReconnectInterval,
            authType: this.config.authType,
            basicUserName: this.config.basicUserName,
            basicUserPassword: this.config.basicUserPassword,
            certSecurityMode: this.config.certSecurityMode,
            certSecurityPolicy: this.config.certSecurityPolicy,
            publishingInterval: this.config.publishingInterval,
            samplingInterval: this.config.samplingInterval,
            queueSize: this.config.queueSize,
            deadbandType: this.config.deadbandType,
            deadbandValue: this.config.deadbandValue,
            timestampSource: this.config.timestampSource,
            setAckOnWrite: this.config.setAckOnWrite !== false,
        });
        this.client = client;

        client.on('connect', () => void this.setState('info.connection', true, true));
        client.on('disconnect', () => void this.setState('info.connection', false, true));

        await client.start();
    }

    private async startServer(): Promise<void> {
        const port = parseInt(this.config.port as string, 10) || 4840;
        this.server = new OPCUAServer(this, this.states, this.objects, {
            port,
            name: this.config.name,
            certPublic: this.certificateFile,
            certPrivate: this.privateKeyFile,
            pkiFolder: this.pkiFolder,
            acceptUnknownCertificates: this.config.acceptUnknownCertificates !== false,
            allowAnonymous: this.config.serverAllowAnonymous !== false,
            userName: this.config.basicUserName,
            userPassword: this.config.basicUserPassword,
            iobUsers: !!this.config.serverIobUsers,
            readOnly: !!this.config.serverReadOnly,
            minSecurity: this.config.serverMinSecurity || 'none',
        });
        await this.server.start();
    }

    private async readStatesForPattern(pattern: string): Promise<void> {
        const states = await this.getForeignStatesAsync(pattern);
        const objects = await this.getForeignObjectsAsync(pattern, 'state');

        let count = 0;
        for (const [id, obj] of Object.entries(objects || {})) {
            if (!messageboxRegex.test(id) && !id.startsWith('system.') && obj?.common && obj.type === 'state') {
                this.objects[id] = obj;
                if (states?.[id]) {
                    this.states[id] = states[id];
                }
                count++;
            }
        }
        this.log.debug(`Pattern "${pattern}": ${count} states`);
    }

    private async main(): Promise<void> {
        // Subscribe on own variables to publish it
        if (this.config.type === 'server') {
            const patterns = (this.config.patterns || '')
                .split(',')
                .map(p => p.trim())
                .filter(p => p);
            for (const pattern of patterns) {
                await this.subscribeForeignStatesAsync(pattern);
                // new and deleted states are added to or removed from the address space at runtime
                await this.subscribeForeignObjectsAsync(pattern);
                try {
                    await this.readStatesForPattern(pattern);
                } catch (err) {
                    this.log.error(`Cannot read states for "${pattern}": ${errorText(err)}`);
                }
            }
            await this.startServer();
        } else {
            // client
            await this.subscribeStatesAsync('vars.*');
            await this.startClient();
        }
    }
}

// If started as allInOne mode => return function to create instance
if (require.main !== module) {
    module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new OpcUaAdapter(options);
} else {
    // or start the instance directly
    (() => new OpcUaAdapter())();
}
