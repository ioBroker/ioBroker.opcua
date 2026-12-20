/**
 *
 *      ioBroker OPC UA Adapter
 *
 *      (c) 2016-2026 bluefox <dogafox@gmail.com>
 *      (c) 2025-2026 Vladislav Arsic <proarsing>
 *
 *      MIT License
 *
 */
import { readFileSync } from 'node:fs';
import * as opcua from 'node-opcua';
import type { AdapterInstance } from '@iobroker/adapter-core';

import type { OpcDataType, OpcUaObjects, OpcUaStates, ServerOptions } from './types';
import { getText, qualityToStatusCode, toBoolean } from './convert';
import { registerUsedResource } from './usedResources';

interface ActiveSession {
    loginTime: Date;
    clientName: string;
    userName?: string;
}

/** A node of the address space: either an intermediate folder/object or a published state */
type UaNode = opcua.UAObject | opcua.UAVariable;

/** Information about the running server for the admin */
export interface ServerInfo {
    running: boolean;
    endpoints: string[];
    nodes: number;
    clients: { name: string; user?: string; since: number }[];
}

export class OPCUAServer {
    private readonly adapter: AdapterInstance;
    private readonly states: OpcUaStates;
    private objects: OpcUaObjects;
    private readonly options: ServerOptions;
    private server: opcua.OPCUAServer | null = null;
    private readonly activeSessions = new Map<string, ActiveSession>();
    /** Nodes of the address space by ioBroker ID: folders, objects and variables */
    private readonly nodes: Record<string, UaNode> = {};
    /** The variables by ioBroker ID */
    private readonly variables = new Map<string, opcua.UAVariable>();
    private namespace: opcua.Namespace | null = null;
    private rootFolder: opcua.UAObject | null = null;
    /** Set while a value of ioBroker is written into the address space, to not handle it as a write of a client */
    private updatingFromIoBroker = false;
    private running = false;

    constructor(adapter: AdapterInstance, states: OpcUaStates, objects: OpcUaObjects, options: ServerOptions) {
        this.adapter = adapter;
        this.states = states;
        this.objects = objects;
        this.options = options;
    }

    destroy(cb?: () => void): void {
        this.activeSessions.clear();
        this.updateClients();
        this.running = false;

        if (this.server) {
            const server = this.server;
            this.server = null;
            // to release all resources
            server.shutdown(() => {
                this.adapter.log.info('OPC UA server stopped');
                cb?.();
            });
        } else {
            cb?.();
        }
    }

    private updateClients(): void {
        const names = [...this.activeSessions.values()].map(session => session.clientName).join(', ');

        // an empty string means "not connected" in ioBroker, so it must stay empty if no client is connected
        void this.adapter.setState('info.connection', {
            val: this.activeSessions.size ? `[${this.activeSessions.size}] ${names}` : '',
            ack: true,
        });
    }

    static getOpcType(type: ioBroker.CommonType | undefined): OpcDataType {
        if (type === 'number') {
            return 'Double';
        } else if (type === 'boolean') {
            return 'Boolean';
        }
        // strings, objects and arrays are published as (JSON) string
        return 'String';
    }

    /**
     * Converts an ioBroker value into a value, that fits to the OPC UA data type of the node
     *
     * @param type OPC UA data type of the node
     * @param val the ioBroker value
     */
    static toOpcValue(type: OpcDataType | undefined, val: unknown): number | boolean | string | null {
        if (type === 'Double') {
            const num = typeof val === 'boolean' ? (val ? 1 : 0) : parseFloat(val as string);
            return Number.isFinite(num) ? num : null;
        }
        if (type === 'Boolean') {
            return val === null || val === undefined ? null : toBoolean(val);
        }
        if (val === undefined || val === null) {
            return null;
        }
        return OPCUAServer.primitiveToString(val);
    }

    private static primitiveToString(val: unknown): string {
        if (typeof val === 'string') {
            return val;
        }
        if (typeof val === 'number' || typeof val === 'boolean' || typeof val === 'bigint') {
            return String(val);
        }
        return JSON.stringify(val);
    }

    /**
     * Converts a value, that a client wrote, into the value for ioBroker
     *
     * @param common common part of the ioBroker object
     * @param val the value of the client
     */
    private static toIoBrokerValue(common: ioBroker.StateCommon, val: unknown): ioBroker.StateValue {
        if (val === null || val === undefined) {
            return null;
        }
        if (common.type === 'number') {
            const num = typeof val === 'boolean' ? (val ? 1 : 0) : Number(val);
            return Number.isFinite(num) ? num : null;
        }
        if (common.type === 'boolean') {
            return toBoolean(val);
        }
        return OPCUAServer.primitiveToString(val);
    }

    private makeVariant(id: string): opcua.VariantOptions {
        const state = this.states[id] || {};
        const dataType = state.type || 'String';
        const value = OPCUAServer.toOpcValue(dataType, state.val);
        return {
            dataType: opcua.DataType[dataType],
            // node-opcua does not accept null for Double and Boolean
            value: value === null ? (dataType === 'Double' ? 0 : dataType === 'Boolean' ? false : '') : value,
        };
    }

    private makeStatusCode(id: string): opcua.StatusCode {
        const state = this.states[id];
        if (!state || state.val === undefined || (state.val === null && state.type !== 'String')) {
            return opcua.StatusCodes.BadWaitingForInitialData;
        }
        return qualityToStatusCode(state.q);
    }

    /**
     * Writes the value of ioBroker into the node, so that subscribed clients get it immediately
     *
     * @param id ID of the state
     */
    private updateNode(id: string): void {
        const variable = this.variables.get(id);
        if (!variable) {
            return;
        }
        const state = this.states[id];
        this.updatingFromIoBroker = true;
        try {
            variable.setValueFromSource(
                this.makeVariant(id),
                this.makeStatusCode(id),
                state?.ts ? new Date(state.ts) : new Date(),
            );
        } catch (err: any) {
            this.adapter.log.warn(`Cannot update ${id}: ${err.message}`);
        } finally {
            this.updatingFromIoBroker = false;
        }
    }

    onStateChange(id: string, state?: ioBroker.State | null): void {
        if (!this.running) {
            return;
        }
        if (state) {
            const type = this.states[id]?.type;
            this.states[id] = { ...state, type };
        } else if (this.states[id]) {
            // state deleted: the node stays (the object exists), but has no value anymore
            this.states[id] = { type: this.states[id].type };
        }
        this.updateNode(id);
    }

    /**
     * Adds, changes or removes the node of an ioBroker object at runtime
     *
     * @param id ID of the object
     * @param obj the object, `null` if it was deleted
     */
    async onObjectChange(id: string, obj: ioBroker.Object | null | undefined): Promise<void> {
        if (!this.running) {
            return;
        }
        if (!obj || obj.type !== 'state') {
            if (this.variables.has(id)) {
                this.removeNode(id);
                this.adapter.log.debug(`Node ${id} removed`);
            }
            return;
        }
        const existing = this.variables.get(id);
        if (existing) {
            const type = OPCUAServer.getOpcType(obj.common?.type);
            // only a change of the type or of the access needs a new node
            if (type === this.states[id]?.type && this.isWritable(obj) === this.isNodeWritable(existing)) {
                return;
            }
            this.removeNode(id);
        }
        const state = await this.adapter.getForeignStateAsync(id);
        if (state) {
            this.states[id] = state;
        }
        if (this.addNode(id, obj)) {
            this.adapter.log.debug(`Node ${id} added`);
        }
    }

    private isWritable(obj: ioBroker.StateObject): boolean {
        return !this.options.readOnly && obj.common.write !== false;
    }

    private isNodeWritable(variable: opcua.UAVariable): boolean {
        return !!(variable.accessLevel & opcua.AccessLevelFlag.CurrentWrite);
    }

    private removeNode(id: string): void {
        const variable = this.variables.get(id);
        if (!variable || !this.server?.engine.addressSpace) {
            return;
        }
        this.variables.delete(id);
        delete this.nodes[id];
        try {
            this.server.engine.addressSpace.deleteNode(variable);
        } catch (err: any) {
            this.adapter.log.warn(`Cannot remove node ${id}: ${err.message}`);
        }
    }

    /**
     * Creates the folders and the variable for an ioBroker state
     *
     * @param id ID of the state
     * @param obj the object of the state
     * @returns true if the node was created
     */
    private addNode(id: string, obj: ioBroker.StateObject): boolean {
        const namespace = this.namespace;
        const rootFolder = this.rootFolder;
        if (!namespace || !rootFolder || !obj?.common) {
            return false;
        }
        const parts = id.split('.');

        if (parts.length < 3) {
            this.adapter.log.warn(`Invalid name: ${id}`);
            return false;
        }

        const type = OPCUAServer.getOpcType(obj.common.type);
        this.states[id] ||= {};
        this.states[id].type = type;

        // "adapter.instance" is the device folder directly under "IOBroker"
        const deviceId = `${parts[0]}.${parts[1]}`;
        let parent: UaNode = (this.nodes[deviceId] ||= namespace.addFolder(rootFolder, { browseName: deviceId }));

        // create the intermediate levels of the unified namespace
        let prefix = deviceId;
        for (let i = 2; i < parts.length - 1; i++) {
            prefix += `.${parts[i]}`;
            if (!this.nodes[prefix]) {
                // a state can be the parent of another state - "Organizes" is not allowed from a variable
                this.nodes[prefix] = namespace.addObject(
                    parent.nodeClass === opcua.NodeClass.Variable
                        ? { componentOf: parent, browseName: parts[i] }
                        : { organizedBy: parent, browseName: parts[i] },
                );
            }
            parent = this.nodes[prefix];
        }

        const writable = this.isWritable(obj);
        const accessLevel = writable ? 'CurrentRead | CurrentWrite' : 'CurrentRead';
        const name = getText(obj.common.name);
        const description = [name, obj.common.desc ? getText(obj.common.desc) : ''].filter(t => t).join(': ');

        const options = {
            componentOf: parent,
            nodeId: `s=${id}`, // a string nodeID
            browseName: parts[parts.length - 1],
            displayName: parts[parts.length - 1],
            description: description || undefined,
            dataType: type,
            accessLevel,
            userAccessLevel: accessLevel,
            // 0: a subscribed client gets every change immediately, the value is written on change
            minimumSamplingInterval: 0,
        };

        let variable: opcua.UAVariable;
        try {
            const hasRange = typeof obj.common.min === 'number' && typeof obj.common.max === 'number' && obj.common.max > obj.common.min;
            if (type === 'Double' && (obj.common.unit || hasRange)) {
                // an analog item tells the client the unit and the range of the value
                variable = namespace.addAnalogDataItem({
                    ...options,
                    engineeringUnitsRange: hasRange ? { low: obj.common.min!, high: obj.common.max! } : undefined,
                    engineeringUnits: obj.common.unit
                        ? opcua.makeEUInformation(obj.common.unit, obj.common.unit, obj.common.unit)
                        : undefined,
                });
            } else {
                variable = namespace.addVariable(options);
            }
        } catch (err: any) {
            this.adapter.log.warn(`Cannot create node for ${id}: ${err.message}`);
            return false;
        }

        this.nodes[id] = variable;
        this.variables.set(id, variable);
        this.updateNode(id);

        if (writable) {
            // a value written by a client: the default setter of node-opcua stores it, here it goes to ioBroker
            variable.on('value_changed', (dataValue: opcua.DataValue) => {
                if (this.updatingFromIoBroker) {
                    return;
                }
                const val = OPCUAServer.toIoBrokerValue(obj.common, dataValue.value?.value);
                this.adapter.log.debug(`Client wrote ${id}: ${val}`);
                this.states[id] = { ...this.states[id], val, ack: false, ts: Date.now() };
                void this.adapter.setForeignState(id, { val, ack: false });
            });
        }
        return true;
    }

    private async isValidUser(userName: string, password: string): Promise<boolean> {
        if (this.options.userName && userName === this.options.userName && password === this.options.userPassword) {
            return true;
        }
        if (this.options.iobUsers) {
            try {
                const [ok] = await this.adapter.checkPasswordAsync(userName, password);
                return ok;
            } catch {
                return false;
            }
        }
        return false;
    }

    private getSecurityModes(): opcua.MessageSecurityMode[] {
        switch (this.options.minSecurity) {
            case 'signAndEncrypt':
                return [opcua.MessageSecurityMode.SignAndEncrypt];
            case 'sign':
                return [opcua.MessageSecurityMode.Sign, opcua.MessageSecurityMode.SignAndEncrypt];
            default:
                return [opcua.MessageSecurityMode.None, opcua.MessageSecurityMode.Sign, opcua.MessageSecurityMode.SignAndEncrypt];
        }
    }

    private getSecurityPolicies(): opcua.SecurityPolicy[] {
        const policies = [
            opcua.SecurityPolicy.Basic256Sha256,
            opcua.SecurityPolicy.Aes128_Sha256_RsaOaep,
            opcua.SecurityPolicy.Aes256_Sha256_RsaPss,
        ];
        if (!this.options.minSecurity || this.options.minSecurity === 'none') {
            policies.unshift(opcua.SecurityPolicy.None);
        }
        return policies;
    }

    getInfo(): ServerInfo {
        return {
            running: this.running,
            endpoints:
                this.server?.endpoints.flatMap(endpoint =>
                    endpoint
                        .endpointDescriptions()
                        .map(
                            description =>
                                `${description.endpointUrl} (${opcua.MessageSecurityMode[description.securityMode]}, ${
                                    (description.securityPolicyUri || '').split('#')[1] || 'None'
                                })`,
                        ),
                ) || [],
            nodes: this.variables.size,
            clients: [...this.activeSessions.values()].map(session => ({
                name: session.clientName,
                user: session.userName,
                since: session.loginTime.getTime(),
            })),
        };
    }

    private buildAddressSpace(): void {
        const server = this.server!;
        const addressSpace = server.engine.addressSpace!;
        this.namespace = addressSpace.getOwnNamespace();

        // Create new folder under the 'Objects' root folder
        this.rootFolder = this.namespace.addFolder(addressSpace.rootFolder.objects, { browseName: 'IOBroker' });

        // Sorted, so that a parent ID is always processed before its children:
        // a string that is the prefix of another one always sorts first.
        let count = 0;
        Object.keys(this.objects)
            .sort()
            .forEach(id => this.addNode(id, this.objects[id]) && count++);

        // free memory
        this.objects = {};
        this.adapter.log.info(`Published ${count} states`);
    }

    async start(): Promise<void> {
        const { adapter, options } = this;

        adapter.log.info('[..] Starting OPC UA Server...');

        const pack: { version: string } = JSON.parse(readFileSync(`${__dirname}/../../package.json`, 'utf8'));

        if (!options.allowAnonymous && !options.userName && !options.iobUsers) {
            adapter.log.warn('Anonymous access is disabled, but no user is configured: no client can connect');
        }

        const serverOptions: opcua.OPCUAServerOptions = {
            port: options.port, // the port of the listening socket of the server
            resourcePath: `/UA/${options.name || 'IoBroker'}`, // this path will be added to the endpoint resource name
            buildInfo: {
                productName: 'ioBroker.opcua',
                productUri: 'urn:ioBroker:opcua',
                manufacturerName: 'ioBroker',
                softwareVersion: pack.version,
                buildNumber: pack.version,
                buildDate: new Date(),
            },
            serverInfo: {
                applicationName: { text: `ioBroker ${adapter.namespace}` },
            },
            allowAnonymous: options.allowAnonymous,
            securityModes: this.getSecurityModes(),
            securityPolicies: this.getSecurityPolicies(),
            userManager: {
                isValidUserAsync: (userName: string, password: string, callback: (err: Error | null, ok?: boolean) => void): void => {
                    this.isValidUser(userName, password).then(
                        ok => {
                            if (!ok) {
                                adapter.log.warn(`Client tried to connect with an invalid user "${userName}"`);
                            }
                            callback(null, ok);
                        },
                        err => callback(err),
                    );
                },
            },
        };
        if (options.pkiFolder) {
            serverOptions.serverCertificateManager = new opcua.OPCUACertificateManager({
                rootFolder: options.pkiFolder,
                automaticallyAcceptUnknownCertificate: options.acceptUnknownCertificates !== false,
            });
        }
        // without an own certificate node-opcua creates a self-signed one in the PKI folder
        if (options.certPublic && options.certPrivate) {
            serverOptions.certificateFile = options.certPublic;
            serverOptions.privateKeyFile = options.certPrivate;
        }

        const server = new opcua.OPCUAServer(serverOptions);
        this.server = server;
        this.activeSessions.clear();

        // create a connected object and state
        const obj = await adapter.getObjectAsync('info.connection');
        if (obj?.common?.type !== 'string') {
            await adapter.setObjectAsync('info.connection', {
                type: 'state',
                common: {
                    role: 'info.clients',
                    name: 'List of connected clients',
                    type: 'string',
                    read: true,
                    write: false,
                    def: '',
                },
                native: {},
            });
        }
        this.updateClients();

        try {
            await server.initialize();
        } catch (err: any) {
            adapter.log.error(`[ERR] OPC UA server initialization: ${err.message}`);
            return;
        }
        adapter.log.info('[OK] OPC UA server is now ready.');

        this.buildAddressSpace();
        this.running = true;

        // Event listeners for client activity
        server.on('session_activated', (session: opcua.ServerSession): void => {
            try {
                const sessionId = session.nodeId.toString();
                const userName = (session.userIdentityToken as opcua.UserNameIdentityToken | undefined)?.userName || undefined;
                this.activeSessions.set(sessionId, {
                    loginTime: new Date(),
                    // the application name says more than the session name (e.g. "UaExpert" instead of "Session1")
                    clientName: session.clientDescription?.applicationName?.text || session.sessionName?.toString() || sessionId,
                    userName: userName || undefined,
                });
                adapter.log.info(
                    `New session created from client: ${this.activeSessions.get(sessionId)!.clientName}${userName ? ` (user "${userName}")` : ''}`,
                );
                this.updateClients();
            } catch (err: any) {
                adapter.log.error(`Error during adding new session to activeSessions: ${err.message}`);
            }
        });

        server.on('session_closed', (session: opcua.ServerSession): void => {
            this.activeSessions.delete(session.nodeId.toString());
            adapter.log.info(`Session closed from client: ${session.sessionName?.toString()}`);
            this.updateClients();
        });

        try {
            await server.start();
        } catch (err: any) {
            adapter.log.error(`Cannot start OPC UA server on port ${options.port}: ${err.message ?? err}`);
            this.running = false;
            return;
        }
        adapter.log.info(
            `Started OPC UA server on port ${options.port}. URL: ${server.endpoints[0]?.endpointDescriptions()[0]?.endpointUrl}, nodes: ${this.variables.size}`,
        );
        void registerUsedResource(adapter, 'tcpPort', { port: options.port });
    }
}
