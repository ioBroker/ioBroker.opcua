/**
 *
 *      ioBroker OPC UA Adapter
 *
 *      (c) 2016-2026 bluefox <dogafox@gmail.com>
 *
 *      MIT License
 *
 */
import { EventEmitter } from 'node:events';
import * as OPCUA from 'node-opcua';
import type { AdapterInstance } from '@iobroker/adapter-core';

import type { ClientOptions, VariableNative } from './types';
import {
    OPCUA_DATA_TYPES,
    fromOpcValue,
    getIoBrokerRole,
    getIoBrokerType,
    isNumericType,
    nodeIdToIobName,
    replaceNamespaceIndex,
    sanitizeIobName,
    statusCodeToQuality,
    toOpcVariant,
    validTimestamp,
} from './convert';

/** Number of monitored items, that are created with one request */
const MONITOR_CHUNK = 500;

/** Bits of the attribute "AccessLevel" */
const ACCESS_READ = 0x01;
const ACCESS_WRITE = 0x02;

/** A subscribed variable: the ioBroker object plus the OPC UA monitored item */
interface ClientVariable {
    id: string;
    obj: ioBroker.StateObject;
    /** Node ID, that is used at runtime. It differs from `native.nodeId` if the namespace index has changed */
    nodeId: string;
    item?: OPCUA.ClientMonitoredItemBase;
    /** Status of the monitored item, e.g. "BadNodeIdUnknown" */
    status?: string;
    /** The last value delivered as array, if the value rank is not stored in the object */
    isArray?: boolean;
    lastVal?: ioBroker.StateValue;
}

type Logger = Pick<ioBroker.Logger, 'silly' | 'debug' | 'info' | 'warn' | 'error'>;

/** Node information, that the admin sends to add a new state */
export interface AddStateMessage {
    nodeId: string;
    /** ID relative to "vars.", if not set it is derived from the node ID */
    iobName?: string;
    fullPath?: string;
}

/** One entry of the address space, as the admin gets it */
export interface BrowseItem {
    type: 'folder' | 'item';
    id: string;
    name: string;
    native: {
        nodeClass: string;
        browseName: string;
        typeDefinition: string;
    };
}

/** An endpoint of the server, as the admin shows it */
export interface EndpointInfo {
    endpointUrl: string;
    securityMode: 'none' | 'sign' | 'signAndEncrypt';
    securityPolicy: string;
    userTokens: string[];
    securityLevel: number;
}

/** Value of a variable, as scripts and the admin get it */
export interface ReadResult {
    nodeId: string;
    value: { dataType: string; value: ioBroker.StateValue; arrayType?: string };
    statusCode: { value: number; name: string };
    q: number;
    sourceTimestamp?: number;
    serverTimestamp?: number;
}

const POLICY_KEYS: Record<string, string> = {
    [OPCUA.SecurityPolicy.None]: 'none',
    [OPCUA.SecurityPolicy.Basic128]: 'basic128',
    [OPCUA.SecurityPolicy.Basic192]: 'basic192',
    [OPCUA.SecurityPolicy.Basic192Rsa15]: 'basic192Rsa15',
    [OPCUA.SecurityPolicy.Basic256Rsa15]: 'basic256Rsa15',
    [OPCUA.SecurityPolicy.Basic256Sha256]: 'basic256Sha256',
    [OPCUA.SecurityPolicy.Aes128_Sha256_RsaOaep]: 'aes128_Sha256_RsaOaep',
    [OPCUA.SecurityPolicy.Aes256_Sha256_RsaPss]: 'aes256_Sha256_RsaPss',
    [OPCUA.SecurityPolicy.PubSub_Aes128_CTR]: 'pubSub_Aes128_CTR',
    [OPCUA.SecurityPolicy.PubSub_Aes256_CTR]: 'pubSub_Aes256_CTR',
    [OPCUA.SecurityPolicy.Basic128Rsa15]: 'basic128Rsa15',
    [OPCUA.SecurityPolicy.Basic256]: 'basic256',
};

function toNumber(value: number | string | undefined, def: number, min = 0): number {
    const num = typeof value === 'number' ? value : parseFloat(value as string);
    return Number.isFinite(num) && num >= min ? num : def;
}

function errorText(error: unknown): string {
    if (error instanceof Error) {
        return error.message;
    }
    return typeof error === 'string' ? error : JSON.stringify(error);
}

/**
 * Whether a variable holds an array
 *
 * @param valueRank value rank of the variable: -1 scalar, 0 one or more dimensions, >= 1 array, -2 any, -3 scalar or one dimension
 * @param observed the last received value was an array
 */
function isArrayRank(valueRank: number | undefined, observed?: boolean): boolean {
    if (valueRank === undefined || valueRank < -1) {
        return !!observed;
    }
    return valueRank >= 0;
}

/**
 * Security of the channel. It is configured in `certSecurityMode` and NOT derived from the
 * authentication type. Older versions always used "SignAndEncrypt" for the certificate
 * authentication, so this stays the default there to not break existing configurations.
 *
 * @param options client options
 */
function getSecurityMode(options: ClientOptions): OPCUA.MessageSecurityMode {
    switch (options.certSecurityMode) {
        case 'sign':
            return OPCUA.MessageSecurityMode.Sign;
        case 'signAndEncrypt':
            return OPCUA.MessageSecurityMode.SignAndEncrypt;
        case 'none':
            return OPCUA.MessageSecurityMode.None;
        default:
            return options.authType === 'cert' ? OPCUA.MessageSecurityMode.SignAndEncrypt : OPCUA.MessageSecurityMode.None;
    }
}

function getSecurityPolicy(options: ClientOptions): OPCUA.SecurityPolicy {
    const key = options.certSecurityPolicy || 'none';
    const uri = Object.keys(POLICY_KEYS).find(uri => POLICY_KEYS[uri] === key);
    return (uri as OPCUA.SecurityPolicy) || OPCUA.SecurityPolicy.None;
}

export class OPCUAClient extends EventEmitter {
    private readonly adapter: AdapterInstance;
    private readonly options: ClientOptions;
    private readonly logger: Logger;
    private readonly reconnectInterval: number;
    /** Maximal number of data points, that may be subscribed */
    private readonly l?: number;

    private client: OPCUA.OPCUAClient | null = null;
    private session: OPCUA.ClientSession | null = null;
    private subscription: OPCUA.ClientSubscription | null = null;
    private connected = false;
    /** The quality of all states was set to "not connected" */
    private qualityBad = false;
    private stopped = false;
    private connecting = false;
    private reconnectTimeout: NodeJS.Timeout | null = null;
    private readonly vars = new Map<string, ClientVariable>();
    /** Namespace URIs of the server, the index is the namespace index */
    private namespaceArray: string[] = [];
    /** Only objects below this prefix describe an OPC UA variable */
    private readonly varsPrefix: string;

    constructor(adapter: AdapterInstance, options: ClientOptions) {
        super();

        this.adapter = adapter;
        this.options = options || ({} as ClientOptions);
        this.logger = this.options.logger || adapter.log;
        this.l = adapter.config.l;
        this.reconnectInterval = toNumber(this.options.clientReconnectInterval, 5000, 1000);
        this.varsPrefix = `${adapter.namespace}.vars.`;
    }

    /** Reads the variables from the ioBroker objects and connects to the server */
    async start(): Promise<void> {
        const list = await this.adapter.getForeignObjectsAsync(`${this.varsPrefix}*`, 'state');
        // only the variables are of interest, not e.g. "info.connection"
        await this.adapter.subscribeObjectsAsync('vars.*');
        for (const [id, obj] of Object.entries(list || {})) {
            if (obj?.native?.nodeId) {
                this.vars.set(id, { id, obj: obj, nodeId: obj.native.nodeId });
            }
        }
        void this.adapter.setState('info.event', 'statesChanged', true);

        const url = (this.options.clientEndpointUrl || '').trim();
        if (url && url !== 'opc.tcp://') {
            this.logger.info(`Connecting to ${url} with ${this.vars.size} variables`);
            void this.connect();
        } else {
            this.logger.warn('No valid OPC UA endpoint URL is configured');
        }
    }

    // ---------------------------------------------------------------- connection

    private static createCertificateManager(options: ClientOptions): OPCUA.OPCUACertificateManager | undefined {
        if (!options.pkiFolder) {
            return undefined;
        }
        return new OPCUA.OPCUACertificateManager({
            rootFolder: options.pkiFolder,
            automaticallyAcceptUnknownCertificate: options.acceptUnknownCertificates !== false,
        });
    }

    /**
     * Creates the node-opcua client. The reconnection is done by node-opcua: it restores the session
     * and transfers or recreates the subscription with all monitored items.
     *
     * @param options client options
     * @param logger logger for the warnings
     * @param retryForever reconnect, if the connection is lost. Not wanted for a test of the connection.
     */
    static createClient(options: ClientOptions, logger: Logger, retryForever: boolean): OPCUA.OPCUAClient {
        const securityMode = getSecurityMode(options);
        let securityPolicy = getSecurityPolicy(options);

        if (securityMode !== OPCUA.MessageSecurityMode.None && securityPolicy === OPCUA.SecurityPolicy.None) {
            // a signed or encrypted channel cannot work without a policy
            securityPolicy = OPCUA.SecurityPolicy.Basic256Sha256;
            logger.warn(`No security policy is configured for the security mode "${options.certSecurityMode}". Using ${securityPolicy}.`);
        }

        const opts: OPCUA.OPCUAClientOptions = {
            applicationName: 'ioBroker.opcua',
            clientName: 'ioBroker',
            securityMode,
            securityPolicy,
            keepSessionAlive: true,
            endpointMustExist: false,
            requestedSessionTimeout: 60000,
            connectionStrategy: retryForever
                ? { initialDelay: 1000, maxDelay: 30000, maxRetry: -1 }
                : { initialDelay: 500, maxDelay: 2000, maxRetry: 1 },
        };
        const certificateManager = OPCUAClient.createCertificateManager(options);
        if (certificateManager) {
            opts.clientCertificateManager = certificateManager;
        }
        if (options.certPublic && options.certPrivate) {
            opts.certificateFile = options.certPublic;
            opts.privateKeyFile = options.certPrivate;
        }
        return OPCUA.OPCUAClient.create(opts);
    }

    /**
     * The identity, with which the session is opened. Without it node-opcua opens the session
     * anonymously, so a configured user name never reached the server.
     *
     * @param options client options
     * @param logger logger for the warnings
     */
    static getUserIdentity(options: ClientOptions, logger: Logger): OPCUA.UserIdentityInfo {
        if (options.authType !== 'basic') {
            return { type: OPCUA.UserTokenType.Anonymous };
        }

        if (!options.basicUserName) {
            logger.warn('The authentication is set to "Password", but no user name is configured. Connecting anonymously.');
            return { type: OPCUA.UserTokenType.Anonymous };
        }

        return {
            type: OPCUA.UserTokenType.UserName,
            userName: options.basicUserName,
            password: options.basicUserPassword || '',
        };
    }

    private setConnected(isConnected: boolean): void {
        if (isConnected !== this.connected) {
            this.connected = isConnected;
            this.emit(this.connected ? 'connect' : 'disconnect');
            if (isConnected) {
                this.qualityBad = false;
            } else {
                void this.markDisconnected();
            }
        }
    }

    /** Sets the quality of all states to "device not connected" (0x42), the values stay */
    private async markDisconnected(): Promise<void> {
        if (this.stopped || this.qualityBad) {
            return;
        }
        this.qualityBad = true;
        for (const variable of [...this.vars.values()]) {
            if (this.stopped || this.connected) {
                break;
            }
            try {
                let val = variable.lastVal;
                if (val === undefined) {
                    const state = await this.adapter.getForeignStateAsync(variable.id);
                    if (!state) {
                        // no value yet, nothing to mark
                        continue;
                    }
                    val = state.val;
                }
                await this.adapter.setForeignStateAsync(variable.id, { val, ack: true, q: 0x42 });
            } catch (err) {
                this.logger.debug(`Cannot set the quality of ${variable.id}: ${errorText(err)}`);
            }
        }
    }

    /** Reads all subscribed values once. After a reconnection the server sends only changed values */
    private async refreshValues(): Promise<void> {
        const list = [...this.vars.values()].filter(variable => variable.item);
        for (let i = 0; i < list.length; i += 500) {
            const session = this.session;
            if (!session || this.stopped) {
                return;
            }
            const chunk = list.slice(i, i + 500);
            try {
                const dataValues = await session.read(
                    chunk.map(variable => ({ nodeId: OPCUA.resolveNodeId(variable.nodeId), attributeId: OPCUA.AttributeIds.Value })),
                );
                dataValues.forEach((dataValue, j) => this.onValue(chunk[j], dataValue));
            } catch (err) {
                this.logger.debug(`Cannot read the values after the reconnection: ${errorText(err)}`);
            }
        }
    }

    private scheduleReconnect(): void {
        if (this.stopped || this.reconnectTimeout) {
            return;
        }
        this.reconnectTimeout = setTimeout(() => {
            this.reconnectTimeout = null;
            void this.connect();
        }, this.reconnectInterval);
    }

    private async connect(): Promise<void> {
        if (this.stopped || this.connecting) {
            return;
        }
        this.connecting = true;
        const url = this.options.clientEndpointUrl.trim();
        try {
            await this.closeConnection();
            const client = OPCUAClient.createClient(this.options, this.logger, true);
            this.client = client;

            let backoffLogged = false;
            client.on('backoff', (retry: number, nextDelay: number) => {
                // the server cannot be reached: the stored values are old
                void this.markDisconnected();
                const text = `Cannot connect to ${url}, retry ${retry + 1} in ${Math.round(nextDelay / 1000)}s`;
                if (backoffLogged) {
                    this.logger.debug(text);
                } else {
                    backoffLogged = true;
                    this.logger.warn(text);
                }
            });
            // depending on how the connection broke, node-opcua emits one of them or both
            const onConnectionLost = (): void => {
                if (this.connected) {
                    this.logger.warn(`Connection to ${url} lost, reconnecting...`);
                    this.setConnected(false);
                }
            };
            client.on('connection_lost', onConnectionLost);
            client.on('start_reconnection', onConnectionLost);
            client.on('connection_reestablished', () => {
                this.logger.info(`Connection to ${url} reestablished`);
                this.setConnected(true);
            });
            client.on('timed_out_request', () => this.logger.debug('Request timed out'));

            await client.connect(url);
            this.logger.debug(`Connected to ${url}`);

            const userIdentity = OPCUAClient.getUserIdentity(this.options, this.logger);
            this.logger.debug(
                `Creating session as ${userIdentity.type === OPCUA.UserTokenType.UserName ? `user "${this.options.basicUserName}"` : 'anonymous'}`,
            );
            const session = await client.createSession(userIdentity);
            this.session = session;
            session.on('session_closed', (statusCode: OPCUA.StatusCode) => {
                if (!this.stopped && this.session === session) {
                    this.logger.warn(`Session was closed by the server: ${statusCode.toString()}`);
                    this.setConnected(false);
                    this.scheduleReconnect();
                }
            });
            session.on('keepalive_failure', () => this.logger.warn('Keepalive of the session failed'));
            // the session was reactivated or created anew after a lost connection
            session.on('session_repaired', () => {
                this.logger.debug('Session repaired');
                void this.readNamespaceArray().then(() => this.refreshValues());
            });

            await this.readNamespaceArray();

            const subscription = await session.createSubscription2({
                requestedPublishingInterval: toNumber(this.options.publishingInterval, 1000, 10),
                requestedLifetimeCount: 60,
                requestedMaxKeepAliveCount: 10,
                // 0: no limit. With a limit, many changes were delayed over several publishing intervals
                maxNotificationsPerPublish: 0,
                publishingEnabled: true,
                priority: 10,
            });
            this.subscription = subscription;
            subscription.on('status_changed', (status: OPCUA.StatusCode) =>
                this.logger.debug(`Subscription status changed: ${status.toString()}`),
            );
            subscription.on('internal_error', (err: Error) => this.logger.warn(`Subscription error: ${err.message}`));
            this.logger.debug(`Subscription started. subscriptionId=${subscription.subscriptionId}`);

            await this.monitorVariables([...this.vars.values()]);
            this.logger.info(`Connected to ${url}, ${this.countMonitored()} variables subscribed`);
            this.setConnected(true);
        } catch (err) {
            if (!this.stopped) {
                this.logger.error(`Cannot connect to ${url}: ${errorText(err)}`);
                this.setConnected(false);
                await this.closeConnection();
                this.scheduleReconnect();
            }
        } finally {
            this.connecting = false;
        }
    }

    private async closeConnection(): Promise<void> {
        for (const variable of this.vars.values()) {
            delete variable.item;
        }
        const { client, session, subscription } = this;
        this.subscription = null;
        this.session = null;
        this.client = null;
        try {
            await subscription?.terminate();
        } catch {
            // ignore
        }
        try {
            await session?.close();
        } catch {
            // ignore
        }
        try {
            client?.removeAllListeners();
            await client?.disconnect();
        } catch {
            // ignore
        }
    }

    async destroy(cb?: () => void): Promise<void> {
        this.stopped = true;
        if (this.reconnectTimeout) {
            clearTimeout(this.reconnectTimeout);
            this.reconnectTimeout = null;
        }
        await this.closeConnection();
        this.setConnected(false);
        cb?.();
    }

    /**
     * Connects with the given settings, opens a session and closes everything again.
     * Used by the button "Test connection" of the admin, the running instance is not touched.
     *
     * @param options settings from the admin
     * @param logger logger
     * @param timeout time in ms for the whole test
     */
    static async testConnection(options: ClientOptions, logger: Logger, timeout = 15000): Promise<string> {
        const client = OPCUAClient.createClient(options, logger, false);
        let timer: NodeJS.Timeout | null = null;
        const test = async (): Promise<string> => {
            await client.connect(options.clientEndpointUrl.trim());
            const session = await client.createSession(OPCUAClient.getUserIdentity(options, logger));
            let info = '';
            try {
                const buildInfo = await session.read({
                    nodeId: OPCUA.VariableIds.Server_ServerStatus_BuildInfo,
                    attributeId: OPCUA.AttributeIds.Value,
                });
                const value = buildInfo.value?.value;
                if (value?.productName) {
                    info = `${value.productName}${value.softwareVersion ? ` ${value.softwareVersion}` : ''}${
                        value.manufacturerName ? ` (${value.manufacturerName})` : ''
                    }`;
                }
            } catch {
                // the build info is optional
            }
            await session.close();
            return info;
        };

        try {
            return await Promise.race([
                test(),
                new Promise<string>((_resolve, reject) => {
                    timer = setTimeout(() => reject(new Error('timeout')), timeout);
                }),
            ]);
        } finally {
            if (timer) {
                clearTimeout(timer);
            }
            try {
                await client.disconnect();
            } catch {
                // ignore
            }
        }
    }

    /**
     * Reads the endpoints of a server, so that the user can select the security in the admin
     *
     * @param options settings from the admin, only the URL and the certificates are used
     * @param logger logger
     */
    static async getEndpoints(options: ClientOptions, logger: Logger): Promise<EndpointInfo[]> {
        const client = OPCUAClient.createClient(
            { ...options, certSecurityMode: 'none', certSecurityPolicy: 'none', authType: 'none' },
            logger,
            false,
        );
        let timer: NodeJS.Timeout | null = null;
        try {
            const endpoints = await Promise.race([
                (async () => {
                    await client.connect(options.clientEndpointUrl.trim());
                    return client.getEndpoints();
                })(),
                new Promise<OPCUA.EndpointDescription[]>((_resolve, reject) => {
                    timer = setTimeout(() => reject(new Error('timeout')), 15000);
                }),
            ]);
            return endpoints.map(endpoint => ({
                endpointUrl: endpoint.endpointUrl || '',
                securityMode:
                    endpoint.securityMode === OPCUA.MessageSecurityMode.SignAndEncrypt
                        ? 'signAndEncrypt'
                        : endpoint.securityMode === OPCUA.MessageSecurityMode.Sign
                          ? 'sign'
                          : 'none',
                securityPolicy: POLICY_KEYS[endpoint.securityPolicyUri || ''] || endpoint.securityPolicyUri || '',
                securityLevel: endpoint.securityLevel,
                // a server offers a login type once per security policy: show it only once
                userTokens: [
                    ...new Set(
                        (endpoint.userIdentityTokens || []).map(token =>
                            token.tokenType === OPCUA.UserTokenType.UserName
                                ? 'basic'
                                : token.tokenType === OPCUA.UserTokenType.Certificate
                                  ? 'cert'
                                  : token.tokenType === OPCUA.UserTokenType.Anonymous
                                    ? 'none'
                                    : OPCUA.UserTokenType[token.tokenType],
                        ),
                    ),
                ],
            }));
        } finally {
            if (timer) {
                clearTimeout(timer);
            }
            try {
                await client.disconnect();
            } catch {
                // ignore
            }
        }
    }

    // ---------------------------------------------------------------- namespaces

    private async readNamespaceArray(): Promise<void> {
        if (!this.session) {
            return;
        }
        try {
            const dataValue = await this.session.read({
                nodeId: OPCUA.VariableIds.Server_NamespaceArray,
                attributeId: OPCUA.AttributeIds.Value,
            });
            const list = dataValue.value?.value;
            if (Array.isArray(list)) {
                this.namespaceArray = list;
            }
        } catch (err) {
            this.logger.debug(`Cannot read the namespace array: ${errorText(err)}`);
        }
        this.updateRuntimeNodeIds();
    }

    /**
     * The namespace index of a node can change, e.g. after an update of the PLC program.
     * The namespace URI does not change, so the node is found again with it.
     */
    private updateRuntimeNodeIds(): void {
        for (const variable of this.vars.values()) {
            variable.nodeId = this.getRuntimeNodeId(variable.obj.native as VariableNative);
        }
    }

    private getRuntimeNodeId(native: VariableNative): string {
        if (!native.nsUri || !this.namespaceArray.length) {
            return native.nodeId;
        }
        const index = this.namespaceArray.indexOf(native.nsUri);
        if (index === -1) {
            return native.nodeId;
        }
        const current = OPCUA.resolveNodeId(native.nodeId).namespace;
        if (current === index) {
            return native.nodeId;
        }
        const nodeId = replaceNamespaceIndex(native.nodeId, index);
        this.logger.info(`Namespace "${native.nsUri}" has now the index ${index}: ${native.nodeId} => ${nodeId}`);
        return nodeId;
    }

    private getNamespaceUri(nodeId: string): string | undefined {
        try {
            const index = OPCUA.resolveNodeId(nodeId).namespace;
            // namespace 0 is the standard namespace of OPC UA, its index never changes
            return index ? this.namespaceArray[index] : undefined;
        } catch {
            return undefined;
        }
    }

    // ---------------------------------------------------------------- monitoring

    private countMonitored(): number {
        let count = 0;
        this.vars.forEach(variable => variable.item && count++);
        return count;
    }

    private getMonitoringParameters(native: VariableNative, withFilter: boolean): OPCUA.MonitoringParametersOptions {
        const params: OPCUA.MonitoringParametersOptions = {
            samplingInterval: toNumber(native.samplingInterval ?? this.options.samplingInterval, 100, 0),
            queueSize: Math.round(toNumber(native.queueSize ?? this.options.queueSize, 10, 1)),
            discardOldest: true,
        };
        const deadbandType = native.deadbandType || this.options.deadbandType || 'none';
        const deadbandValue = toNumber(native.deadbandValue ?? this.options.deadbandValue, 0, 0);
        // a deadband is allowed for numbers only, the server refuses it for other types
        if (withFilter && deadbandType !== 'none' && deadbandValue > 0 && isNumericType(native.dataType)) {
            params.filter = new OPCUA.DataChangeFilter({
                trigger: OPCUA.DataChangeTrigger.StatusValue,
                deadbandType: deadbandType === 'percent' ? OPCUA.DeadbandType.Percent : OPCUA.DeadbandType.Absolute,
                deadbandValue,
            });
        }
        return params;
    }

    /**
     * Creates the monitored items for many variables with few requests. Variables with the same
     * settings are monitored together, in chunks of {@link MONITOR_CHUNK} items.
     *
     * @param variables the variables
     * @param withFilter use the deadband. If the server refuses it, the items are created again without.
     */
    private async monitorVariables(variables: ClientVariable[], withFilter = true): Promise<void> {
        const subscription = this.subscription;
        if (!subscription) {
            return;
        }

        let todo = variables.filter(variable => !variable.item);
        if (this.l) {
            const free = Math.max(0, this.l - this.countMonitored());
            if (todo.length > free) {
                this.logger.warn(`Your license only allows ${this.l} data points! ${todo.length - free} variables were not subscribed.`);
                todo = todo.slice(0, free);
            }
        }

        const groups = new Map<string, { params: OPCUA.MonitoringParametersOptions; list: ClientVariable[] }>();
        for (const variable of todo) {
            const params = this.getMonitoringParameters(variable.obj.native as VariableNative, withFilter);
            const key = JSON.stringify(params);
            if (!groups.has(key)) {
                groups.set(key, { params, list: [] });
            }
            groups.get(key)!.list.push(variable);
        }

        const retryWithoutFilter: ClientVariable[] = [];

        for (const { params, list } of groups.values()) {
            for (let i = 0; i < list.length; i += MONITOR_CHUNK) {
                const chunk = list.slice(i, i + MONITOR_CHUNK);
                let group: OPCUA.ClientMonitoredItemGroup;
                try {
                    group = await subscription.monitorItems(
                        chunk.map(variable => ({
                            nodeId: OPCUA.resolveNodeId(variable.nodeId),
                            attributeId: OPCUA.AttributeIds.Value,
                        })),
                        params,
                        OPCUA.TimestampsToReturn.Both,
                    );
                } catch (err) {
                    this.logger.error(`Cannot subscribe ${chunk.length} variables: ${errorText(err)}`);
                    continue;
                }
                if (this.subscription !== subscription) {
                    // the connection was closed in the meantime
                    return;
                }

                group.monitoredItems.forEach((item, index) => {
                    const variable = chunk[index];
                    const statusCode = item.statusCode;
                    if (statusCode && statusCode.isBad()) {
                        if (
                            params.filter &&
                            (statusCode.equals(OPCUA.StatusCodes.BadFilterNotAllowed) ||
                                statusCode.equals(OPCUA.StatusCodes.BadMonitoredItemFilterUnsupported) ||
                                statusCode.equals(OPCUA.StatusCodes.BadMonitoredItemFilterInvalid) ||
                                statusCode.equals(OPCUA.StatusCodes.BadDeadbandFilterInvalid))
                        ) {
                            retryWithoutFilter.push(variable);
                        } else {
                            variable.status = statusCode.name;
                            this.logger.warn(`Cannot subscribe ${variable.id} (${variable.nodeId}): ${statusCode.toString()}`);
                            this.writeQuality(variable, statusCode);
                        }
                        void item.terminate().catch(() => {
                            // ignore
                        });
                        return;
                    }
                    variable.item = item;
                    variable.status = 'Good';
                    item.on('changed', (dataValue: OPCUA.DataValue) => this.onValue(variable, dataValue));
                });
            }
        }

        if (retryWithoutFilter.length) {
            this.logger.warn(
                `The server does not support the deadband for ${retryWithoutFilter.length} variables, they are subscribed without it`,
            );
            await this.monitorVariables(retryWithoutFilter, false);
        }
    }

    private async unmonitor(variable: ClientVariable): Promise<void> {
        const item = variable.item;
        delete variable.item;
        if (item) {
            try {
                await item.terminate();
            } catch {
                // ignore
            }
        }
    }

    private getTimestamp(dataValue: OPCUA.DataValue): number {
        switch (this.options.timestampSource) {
            case 'source':
                return validTimestamp(dataValue.sourceTimestamp) || validTimestamp(dataValue.serverTimestamp) || Date.now();
            case 'server':
                return validTimestamp(dataValue.serverTimestamp) || Date.now();
            default:
                return Date.now();
        }
    }

    /**
     * Writes the quality of a bad variable, the value stays
     *
     * @param variable the variable
     * @param statusCode status code of the server
     */
    private writeQuality(variable: ClientVariable, statusCode: OPCUA.StatusCode): void {
        void this.adapter.setForeignState(variable.id, {
            val: variable.lastVal ?? null,
            ack: true,
            q: statusCodeToQuality(statusCode),
        });
    }

    /**
     * Writes the value, that was received from the OPC UA server, into the ioBroker state
     *
     * @param variable the variable
     * @param dataValue value with status code and time stamps
     */
    private onValue(variable: ClientVariable, dataValue: OPCUA.DataValue): void {
        if (!this.vars.has(variable.id)) {
            return;
        }
        const q = statusCodeToQuality(dataValue.statusCode);
        const variant = dataValue.value;
        let val: ioBroker.StateValue;
        if (variant && variant.dataType !== OPCUA.DataType.Null) {
            variable.isArray = variant.arrayType !== OPCUA.VariantArrayType.Scalar;
            val = fromOpcValue(variant);
            variable.lastVal = val;
        } else if (q) {
            // a bad value has often no value at all: keep the last one and report the quality only
            val = variable.lastVal ?? null;
        } else {
            val = null;
        }

        this.logger.silly(`New value for ${variable.id}: ${val} (q=${q})`);
        void this.adapter.setForeignState(variable.id, { val, ack: true, ts: this.getTimestamp(dataValue), q });
    }

    // ---------------------------------------------------------------- object changes

    onObjectChange(id: string, obj?: ioBroker.Object | null): void {
        // an object without "native.nodeId" is no OPC UA variable and must not be subscribed
        if (!id.startsWith(this.varsPrefix)) {
            return;
        }

        const variable = this.vars.get(id);
        if (variable && (!obj || !obj.native?.nodeId)) {
            this.vars.delete(id);
            void this.unmonitor(variable).then(() => {
                this.logger.debug(`Unsubscribed from ${id}`);
                void this.adapter.setState('info.event', 'statesChanged', true);
            });
        } else if (obj?.type === 'state' && obj.native?.nodeId) {
            const native = obj.native as VariableNative;
            if (variable) {
                const oldNative = variable.obj.native as VariableNative;
                variable.obj = obj;
                // the settings of the monitored item or the node itself changed
                if (
                    oldNative.nodeId !== native.nodeId ||
                    JSON.stringify(this.getMonitoringParameters(oldNative, true)) !==
                        JSON.stringify(this.getMonitoringParameters(native, true))
                ) {
                    variable.nodeId = this.getRuntimeNodeId(native);
                    void this.unmonitor(variable).then(() => this.monitorVariables([variable]));
                }
                return;
            }
            const newVariable: ClientVariable = { id, obj, nodeId: this.getRuntimeNodeId(native) };
            this.vars.set(id, newVariable);
            void this.monitorVariables([newVariable]).then(() => {
                this.logger.debug(`Subscribed on ${id}`);
                void this.adapter.setState('info.event', 'statesChanged', true);
            });
        }
    }

    getSubscribes(): Promise<Record<string, { fullPath: string; id: string; status?: string }>> {
        const subscribers: Record<string, { fullPath: string; id: string; status?: string }> = {};
        this.vars.forEach((variable, id) => {
            const native = variable.obj.native as VariableNative;
            subscribers[native.nodeId] = { fullPath: native.fullPath || '', id, status: variable.status };
        });
        return Promise.resolve(subscribers);
    }

    // ---------------------------------------------------------------- write

    /**
     * Writes a value of ioBroker to the OPC UA server
     *
     * @param id ID of the ioBroker state
     * @param state the state with the new value
     */
    onStateChange(id: string, state?: ioBroker.State | null): void {
        const variable = this.vars.get(id);
        if (!variable || !state) {
            if (!variable) {
                this.logger.warn(`Cannot write variable ${id}: unknown`);
            }
            return;
        }
        // the own updates from the server must not be written back
        if (state.ack && state.from === `system.adapter.${this.adapter.namespace}`) {
            return;
        }
        if (!this.session) {
            this.logger.warn(`Cannot write variable ${id}: no connection`);
            return;
        }
        this.writeVariable(variable, state.val)
            .then(() => {
                this.logger.debug(`Variable ${id} was written with ${state.val}`);
                if (this.options.setAckOnWrite !== false) {
                    void this.adapter.setForeignState(id, { val: state.val, ack: true, q: 0 });
                }
            })
            .catch(err => {
                this.logger.warn(`Cannot write variable ${id}: ${errorText(err)}`);
            });
    }

    /**
     * Builds the OPC UA value for a variable. A structure is built with the data type definition of the server.
     *
     * @param native description of the variable
     * @param nodeId node ID, that is used at runtime
     * @param value the value
     * @param isArray the last value was an array (for objects, that do not store the value rank)
     */
    private async buildVariant(native: VariableNative, nodeId: string, value: unknown, isArray?: boolean): Promise<OPCUA.Variant> {
        const session = this.session;
        if (!session) {
            throw new Error('not connected');
        }
        let dataType = native.dataType;
        let dataTypeId = native.dataTypeId;
        const valueRank = native.valueRank;
        if (!dataType) {
            // the variable had no value, when it was added: ask the server for its type
            dataType = await session.getBuiltInDataType(OPCUA.resolveNodeId(nodeId));
        }
        if (dataType === OPCUA.DataType.ExtensionObject && !dataTypeId) {
            const result = await session.read({ nodeId, attributeId: OPCUA.AttributeIds.DataType });
            dataTypeId = result.value?.value?.toString();
        }

        if (dataType === OPCUA.DataType.ExtensionObject) {
            if (!dataTypeId) {
                throw new Error('The data type of the structure is unknown');
            }
            let pojo: unknown = value;
            if (typeof pojo === 'string') {
                pojo = JSON.parse(pojo);
            }
            const typeId = OPCUA.resolveNodeId(dataTypeId);
            if (Array.isArray(pojo)) {
                const list = await Promise.all(pojo.map(item => session.constructExtensionObject(typeId, item)));
                return new OPCUA.Variant({
                    dataType: OPCUA.DataType.ExtensionObject,
                    arrayType: OPCUA.VariantArrayType.Array,
                    value: list,
                });
            }
            if (!pojo || typeof pojo !== 'object') {
                throw new Error('A structure must be written as JSON object');
            }
            return new OPCUA.Variant({
                dataType: OPCUA.DataType.ExtensionObject,
                value: await session.constructExtensionObject(typeId, pojo as Record<string, unknown>),
            });
        }

        return toOpcVariant(value, dataType, isArrayRank(valueRank, isArray));
    }

    private async writeVariable(variable: ClientVariable, value: unknown): Promise<void> {
        const variant = await this.buildVariant(variable.obj.native as VariableNative, variable.nodeId, value, variable.isArray);
        await this.writeNode(variable.nodeId, variant);
    }

    /**
     * Writes only the value: some servers (e.g. Siemens S7) refuse a write with time stamps or status code
     *
     * @param nodeId node to write
     * @param variant value
     */
    private async writeNode(nodeId: string, variant: OPCUA.Variant): Promise<void> {
        if (!this.session) {
            throw new Error('not connected');
        }
        const statusCode = await this.session.write({
            nodeId: OPCUA.resolveNodeId(nodeId),
            attributeId: OPCUA.AttributeIds.Value,
            value: { value: variant },
        });
        if (!statusCode.isGood()) {
            throw new Error(statusCode.toString());
        }
    }

    /**
     * Writes a value to any node, e.g. from a script with `sendTo('opcua.0', 'write', {nodeId, value})`
     *
     * @param target node ID or ID of a subscribed ioBroker state
     * @param value the value
     * @param dataType optional name of the data type, e.g. "Int16". If not set, it is read from the server.
     */
    async write(target: string, value: unknown, dataType?: string): Promise<void> {
        const variable = this.findVariable(target);
        if (variable && !dataType) {
            return this.writeVariable(variable, value);
        }
        const nodeId = variable?.nodeId || target;
        if (dataType) {
            const type = (OPCUA.DataType as unknown as Record<string, number>)[dataType];
            if (type === undefined) {
                throw new Error(`Unknown data type ${dataType}`);
            }
            const native: VariableNative = {
                nodeId,
                dataType: type,
                valueRank: Array.isArray(value) ? 1 : -1,
            };
            return this.writeNode(nodeId, await this.buildVariant(native, nodeId, value));
        }
        const info = await this.readNodeInfo(nodeId);
        return this.writeNode(nodeId, await this.buildVariant(info, nodeId, value));
    }

    private findVariable(target: string): ClientVariable | undefined {
        if (this.vars.has(target)) {
            return this.vars.get(target);
        }
        if (this.vars.has(`${this.varsPrefix}${target}`)) {
            return this.vars.get(`${this.varsPrefix}${target}`);
        }
        for (const variable of this.vars.values()) {
            if (variable.nodeId === target || (variable.obj.native as VariableNative).nodeId === target) {
                return variable;
            }
        }
        return undefined;
    }

    // ---------------------------------------------------------------- browse / read

    private async browseAll(nodeId: string): Promise<OPCUA.ReferenceDescription[]> {
        const session = this.session;
        if (!session) {
            throw new Error('not connected');
        }
        let result = await session.browse({
            nodeId: OPCUA.resolveNodeId(nodeId || 'RootFolder'),
            referenceTypeId: 'HierarchicalReferences',
            includeSubtypes: true,
            browseDirection: OPCUA.BrowseDirection.Forward,
            nodeClassMask:
                OPCUA.NodeClassMask.Object | OPCUA.NodeClassMask.Variable | OPCUA.NodeClassMask.Method | OPCUA.NodeClassMask.View,
            resultMask: 0x3f,
        });
        if (result.statusCode.isBad()) {
            throw new Error(result.statusCode.toString());
        }
        let references = result.references || [];
        while (result.continuationPoint) {
            result = await session.browseNext(result.continuationPoint, false);
            references = references.concat(result.references || []);
        }
        return references;
    }

    /**
     * Lists the children of a node. Variables are listed as "item", but they can have children too:
     * e.g. the members of a structure in a Siemens PLC.
     *
     * @param nodeId node to browse, the root folder if not set
     */
    async browse(nodeId?: string): Promise<BrowseItem[]> {
        const references = await this.browseAll(nodeId || 'RootFolder');
        return references.map(ref => ({
            type: ref.nodeClass === OPCUA.NodeClass.Variable || ref.nodeClass === OPCUA.NodeClass.Method ? 'item' : 'folder',
            id: ref.nodeId.toString(),
            name: ref.displayName?.text || ref.browseName?.name || ref.nodeId.toString(),
            native: {
                nodeClass: OPCUA.NodeClass[ref.nodeClass],
                browseName: ref.browseName?.toString() || '',
                typeDefinition: ref.typeDefinition?.toString() || '',
            },
        }));
    }

    async read(nodeIds: string | string[]): Promise<ReadResult | ReadResult[]> {
        const session = this.session;
        if (!session) {
            throw new Error('not connected');
        }
        const list = (Array.isArray(nodeIds) ? nodeIds : [nodeIds]).map(target => this.findVariable(target)?.nodeId || target);
        const dataValues = await session.read(
            list.map(nodeId => ({ nodeId: OPCUA.resolveNodeId(nodeId), attributeId: OPCUA.AttributeIds.Value })),
        );
        const results = dataValues.map((dataValue, i) => ({
            nodeId: list[i],
            value: {
                dataType: OPCUA_DATA_TYPES[dataValue.value?.dataType ?? 0] || String(dataValue.value?.dataType),
                value: fromOpcValue(dataValue.value),
                arrayType: dataValue.value ? OPCUA.VariantArrayType[dataValue.value.arrayType] : undefined,
            },
            statusCode: { value: dataValue.statusCode.value, name: dataValue.statusCode.name },
            q: statusCodeToQuality(dataValue.statusCode),
            sourceTimestamp: validTimestamp(dataValue.sourceTimestamp),
            serverTimestamp: validTimestamp(dataValue.serverTimestamp),
        }));
        return Array.isArray(nodeIds) ? results : results[0];
    }

    /**
     * Reads everything, that describes a variable: type, access, unit and range
     *
     * @param nodeId the variable
     */
    private async readNodeInfo(nodeId: string): Promise<
        VariableNative & {
            value?: ioBroker.StateValue;
            readable: boolean;
            writable: boolean;
            description?: string;
            displayName?: string;
            unit?: string;
            min?: number;
            max?: number;
        }
    > {
        const session = this.session;
        if (!session) {
            throw new Error('not connected');
        }
        const node = OPCUA.resolveNodeId(nodeId);
        const attributes = [
            OPCUA.AttributeIds.Value,
            OPCUA.AttributeIds.DataType,
            OPCUA.AttributeIds.ValueRank,
            OPCUA.AttributeIds.AccessLevel,
            OPCUA.AttributeIds.UserAccessLevel,
            OPCUA.AttributeIds.Description,
            OPCUA.AttributeIds.DisplayName,
        ];
        const [value, dataTypeId, valueRank, accessLevel, userAccessLevel, description, displayName] = await session.read(
            attributes.map(attributeId => ({ nodeId: node, attributeId })),
        );
        if (value.statusCode.equals(OPCUA.StatusCodes.BadNodeIdUnknown)) {
            throw new Error(`Node ${nodeId} not found`);
        }

        let dataType: OPCUA.DataType | undefined;
        try {
            dataType = await session.getBuiltInDataType(node);
        } catch {
            dataType = value.value?.dataType;
        }

        // the access of the user is more exact, but not every server delivers it
        const access = userAccessLevel.statusCode.isGood()
            ? userAccessLevel.value.value
            : accessLevel.statusCode.isGood()
              ? accessLevel.value.value
              : ACCESS_READ | ACCESS_WRITE;

        const info: Awaited<ReturnType<OPCUAClient['readNodeInfo']>> = {
            nodeId,
            nsUri: this.getNamespaceUri(nodeId),
            dataType,
            dataTypeStr: dataType !== undefined ? OPCUA_DATA_TYPES[dataType] : undefined,
            dataTypeId: dataTypeId.statusCode.isGood() ? dataTypeId.value.value?.toString() : undefined,
            valueRank: valueRank.statusCode.isGood() ? valueRank.value.value : undefined,
            value: value.statusCode.isGood() ? fromOpcValue(value.value) : undefined,
            readable: !!(access & ACCESS_READ),
            writable: !!(access & ACCESS_WRITE),
            description: description.statusCode.isGood() ? description.value.value?.text || undefined : undefined,
            displayName: displayName.statusCode.isGood() ? displayName.value.value?.text || undefined : undefined,
        };

        // unit and range of an analog item are properties of the variable
        if (isNumericType(dataType)) {
            try {
                const properties = await session.browse({
                    nodeId: node,
                    referenceTypeId: 'HasProperty',
                    includeSubtypes: true,
                    browseDirection: OPCUA.BrowseDirection.Forward,
                    resultMask: 0x3f,
                });
                const euNode = properties.references?.find(ref => ref.browseName.name === 'EngineeringUnits');
                const rangeNode = properties.references?.find(ref => ref.browseName.name === 'EURange');
                const toRead = [euNode, rangeNode].filter(ref => ref) as OPCUA.ReferenceDescription[];
                if (toRead.length) {
                    const values = await session.read(
                        toRead.map(ref => ({ nodeId: ref.nodeId, attributeId: OPCUA.AttributeIds.Value })),
                    );
                    toRead.forEach((ref, i) => {
                        const val = values[i].value?.value;
                        if (!val) {
                            return;
                        }
                        if (ref === euNode && val.displayName?.text) {
                            info.unit = val.displayName.text;
                        } else if (ref === rangeNode && typeof val.low === 'number' && typeof val.high === 'number' && val.high > val.low) {
                            info.min = val.low;
                            info.max = val.high;
                        }
                    });
                }
            } catch (err) {
                this.logger.debug(`Cannot read the properties of ${nodeId}: ${errorText(err)}`);
            }
        }
        return info;
    }

    // ---------------------------------------------------------------- add / delete

    async addState(node: AddStateMessage): Promise<string> {
        const info = await this.readNodeInfo(node.nodeId);
        const name = sanitizeIobName(node.iobName || '') || nodeIdToIobName(node.nodeId);
        const id = `${this.varsPrefix}${name}`;
        const type = getIoBrokerType(info.dataType, info.valueRank !== undefined && info.valueRank >= 0);

        const native: VariableNative = {
            nodeId: node.nodeId,
            fullPath: node.fullPath,
            dataType: info.dataType,
            dataTypeStr: info.dataTypeStr,
            valueRank: info.valueRank,
        };
        if (info.nsUri) {
            native.nsUri = info.nsUri;
        }
        if (info.dataType === OPCUA.DataType.ExtensionObject && info.dataTypeId) {
            native.dataTypeId = info.dataTypeId;
        }

        const obj: ioBroker.SettableStateObject = {
            type: 'state',
            common: {
                name: info.displayName || node.nodeId.replace(/^ns=\d+;[sigb]=/, ''),
                read: info.readable,
                write: info.writable,
                role: getIoBrokerRole(type, info.writable, info.dataType),
                type,
            },
            native,
        };
        if (info.description) {
            obj.common.desc = info.description;
        }
        if (info.unit) {
            obj.common.unit = info.unit;
        }
        if (info.min !== undefined && info.max !== undefined) {
            obj.common.min = info.min;
            obj.common.max = info.max;
        }

        // an existing object keeps the settings, that the user made (e.g. the name or the role)
        const existing = await this.adapter.getForeignObjectAsync(id);
        if (existing) {
            await this.adapter.extendForeignObjectAsync(id, { native });
        } else {
            await this.adapter.setForeignObjectAsync(id, obj);
        }
        if (info.value === undefined) {
            this.logger.debug(`The variable ${node.nodeId} was added, but has no value yet`);
        }
        return id;
    }

    async delState(nodeId: string): Promise<void> {
        for (const [id, variable] of this.vars) {
            if ((variable.obj.native as VariableNative).nodeId === nodeId) {
                // goes to onObjectChange
                await this.adapter.delForeignObjectAsync(id);
                return;
            }
        }
    }

    // ---------------------------------------------------------------- methods / history

    /**
     * Calls a method of the server, e.g. from a script with `sendTo('opcua.0', 'call', {...})`
     *
     * @param objectId node ID of the object, that owns the method
     * @param methodId node ID of the method
     * @param inputArguments arguments, either plain values or `{dataType, value}`
     */
    async callMethod(
        objectId: string,
        methodId: string,
        inputArguments: unknown[] = [],
    ): Promise<{ statusCode: string; outputArguments: ioBroker.StateValue[] }> {
        const session = this.session;
        if (!session) {
            throw new Error('not connected');
        }

        let definitions: { dataType: OPCUA.DataType; valueRank: number }[] = [];
        if (inputArguments.some(arg => !arg || typeof arg !== 'object' || !('dataType' in (arg)))) {
            // the types of the arguments are described by the method itself
            const args = await session.getArgumentDefinition(OPCUA.resolveNodeId(methodId));
            definitions = await Promise.all(
                (args.inputArguments || []).map(async arg => {
                    let dataType = OPCUA.DataType.Variant;
                    try {
                        dataType = await this.getBuiltInDataTypeOfTypeId(arg.dataType);
                    } catch {
                        // keep Variant
                    }
                    return { dataType, valueRank: arg.valueRank };
                }),
            );
        }

        const variants = inputArguments.map((arg, i) => {
            if (arg && typeof arg === 'object' && 'dataType' in (arg)) {
                const { dataType, value } = arg as { dataType: string; value: unknown };
                const type = (OPCUA.DataType as unknown as Record<string, number>)[dataType];
                if (type === undefined) {
                    throw new Error(`Unknown data type ${dataType}`);
                }
                return toOpcVariant(value, type, Array.isArray(value));
            }
            const definition = definitions[i];
            if (!definition) {
                throw new Error(`The method has no argument ${i + 1}`);
            }
            return toOpcVariant(arg, definition.dataType, definition.valueRank > 0);
        });

        const result = await session.call({
            objectId: OPCUA.resolveNodeId(objectId),
            methodId: OPCUA.resolveNodeId(methodId),
            inputArguments: variants,
        });
        if (result.statusCode.isBad()) {
            throw new Error(result.statusCode.toString());
        }
        return {
            statusCode: result.statusCode.name,
            outputArguments: (result.outputArguments || []).map(variant => fromOpcValue(variant)),
        };
    }

    private async getBuiltInDataTypeOfTypeId(dataTypeId: OPCUA.NodeId): Promise<OPCUA.DataType> {
        if (dataTypeId.namespace === 0 && typeof dataTypeId.value === 'number' && dataTypeId.value <= 25) {
            return dataTypeId.value;
        }
        // a sub type, e.g. an enumeration or "Duration": the server knows the built-in type behind it
        return OPCUA.findBasicDataType(this.session!, dataTypeId);
    }

    /**
     * Reads the history of a variable, if the server stores it
     *
     * @param target node ID or ID of a subscribed state
     * @param start start of the period (ms or date string)
     * @param end end of the period (ms or date string)
     * @param count maximal number of values
     */
    async readHistory(
        target: string,
        start: number | string,
        end: number | string,
        count?: number,
    ): Promise<{ val: ioBroker.StateValue; ts: number; q: number }[]> {
        const session = this.session;
        if (!session) {
            throw new Error('not connected');
        }
        const nodeId = this.findVariable(target)?.nodeId || target;
        const result = await session.readHistoryValue(
            OPCUA.resolveNodeId(nodeId),
            new Date(start),
            new Date(end),
            // node-opcua fails with undefined options and requests the bounding values, if returnBounds is not false
            count ? { numValuesPerNode: count, returnBounds: false } : { returnBounds: false },
        );
        if (result.statusCode.isBad()) {
            throw new Error(result.statusCode.toString());
        }
        const dataValues: OPCUA.DataValue[] = (result.historyData as OPCUA.HistoryData | undefined)?.dataValues || [];
        return dataValues
            // some servers deliver the bounds anyway: they are placeholders without a value
            .filter(dataValue => !dataValue.statusCode.name.startsWith('BadBound'))
            .map(dataValue => ({
            val: fromOpcValue(dataValue.value),
            ts: validTimestamp(dataValue.sourceTimestamp) || validTimestamp(dataValue.serverTimestamp) || 0,
            q: statusCodeToQuality(dataValue.statusCode),
        }));
    }
}
