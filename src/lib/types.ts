/**
 *
 *      ioBroker OPC UA Adapter
 *
 *      (c) 2016-2026 bluefox <dogafox@gmail.com>
 *
 *      MIT License
 *
 */

/** The OPC UA data types, that the server uses for ioBroker states */
export type OpcDataType = 'Double' | 'String' | 'Boolean';

/**
 * A state, that is published by the OPC UA server. It is an ioBroker state,
 * extended by the OPC UA data type, that was derived from `common.type`.
 */
export interface OpcUaState {
    val?: any;
    ack?: boolean;
    ts?: number;
    q?: number;
    from?: string;
    lc?: number;
    /** OPC UA data type of this state */
    type?: OpcDataType;
}

export type OpcUaStates = Record<string, OpcUaState>;

export type OpcUaObjects = Record<string, ioBroker.StateObject>;

/** Certificate files, that are used by the OPC UA server and client */
export interface CertificateOptions {
    /** Own certificate. If not set, node-opcua creates a self-signed certificate in the PKI folder */
    certPublic?: string;
    certPrivate?: string;
    /** Folder with the own certificate and the lists of trusted and rejected certificates */
    pkiFolder?: string;
    /** Trust a certificate of a remote partner, that is not known yet */
    acceptUnknownCertificates?: boolean;
}

/** Where the time stamp of a value, that the client receives, comes from */
export type TimestampSource = 'source' | 'server' | 'local';

/** Options of the OPC UA client */
export interface ClientOptions extends CertificateOptions {
    clientEndpointUrl: string;
    clientReconnectInterval?: number | string;
    /** How the client authenticates itself: anonymous, with user name and password or with a certificate */
    authType?: 'none' | 'basic' | 'cert';
    /** User name and password, used if `authType` is "basic" */
    basicUserName?: string;
    basicUserPassword?: string;
    /** Security of the channel: "none", "sign" or "signAndEncrypt" */
    certSecurityMode?: string;
    certSecurityPolicy?: string;
    /** Interval in ms, in which the server sends the changes */
    publishingInterval?: number | string;
    /** Interval in ms, in which the server samples the values */
    samplingInterval?: number | string;
    /** Number of values, that the server keeps between two publishes */
    queueSize?: number | string;
    deadbandType?: 'none' | 'absolute' | 'percent';
    deadbandValue?: number | string;
    timestampSource?: TimestampSource;
    /** Confirm a written value with ack=true, if the server accepted it */
    setAckOnWrite?: boolean;
    logger?: ioBroker.Logger;
}

/** The parts of `native` of a variable object, that the client uses */
export interface VariableNative {
    /** Node ID as it was browsed, e.g. "ns=3;s=Temperature" */
    nodeId: string;
    /** Namespace URI of the node, to find the node again if the server changes the namespace index */
    nsUri?: string;
    /** Path in the browser of the admin, IDs divided by ">>" */
    fullPath?: string;
    /** Built-in OPC UA data type */
    dataType?: number;
    dataTypeStr?: string;
    /** Node ID of the data type, needed to write a structure */
    dataTypeId?: string;
    /** -1 for a scalar, 1 or more for an array */
    valueRank?: number;
    /** Per variable settings, that override the settings of the instance */
    samplingInterval?: number;
    queueSize?: number;
    deadbandType?: 'none' | 'absolute' | 'percent';
    deadbandValue?: number;
}

/** Options of the OPC UA server */
export interface ServerOptions extends CertificateOptions {
    port: number;
    /** Part of the endpoint URL: opc.tcp://host:port/UA/<name> */
    name?: string;
    allowAnonymous: boolean;
    /** User, that may connect besides the ioBroker users */
    userName?: string;
    userPassword?: string;
    /** ioBroker users may connect with their password */
    iobUsers?: boolean;
    /** Clients may not write */
    readOnly?: boolean;
    /** Lowest security, that a client may use: "none", "sign" or "signAndEncrypt" */
    minSecurity?: 'none' | 'sign' | 'signAndEncrypt';
}
