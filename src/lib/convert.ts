/**
 *
 *      ioBroker OPC UA Adapter
 *
 *      (c) 2016-2026 bluefox <dogafox@gmail.com>
 *
 *      MIT License
 *
 *      Conversion of values, data types and status codes between OPC UA and ioBroker.
 *      The functions have no state, so they can be tested without a server.
 */
import {
    DataType,
    LocalizedText,
    QualifiedName,
    type StatusCode,
    StatusCodes,
    Variant,
    VariantArrayType,
    coerceNodeId,
    coerceStatusCode,
} from 'node-opcua';

/** Characters, that js-controller does not accept in an object ID (same as `adapter.FORBIDDEN_CHARS`) */
export const FORBIDDEN_CHARS = /[^._\-/ :!#$%&()+=@^{}|~\p{Ll}\p{Lu}\p{Nd}]+/gu;

/** Name of every built-in OPC UA data type */
export const OPCUA_DATA_TYPES: Record<number, string> = {
    0: 'Null',
    1: 'Boolean',
    2: 'SByte',
    3: 'Byte',
    4: 'Int16',
    5: 'UInt16',
    6: 'Int32',
    7: 'UInt32',
    8: 'Int64',
    9: 'UInt64',
    10: 'Float',
    11: 'Double',
    12: 'String',
    13: 'DateTime',
    14: 'Guid',
    15: 'ByteString',
    16: 'XmlElement',
    17: 'NodeId',
    18: 'ExpandedNodeId',
    19: 'StatusCode',
    20: 'QualifiedName',
    21: 'LocalizedText',
    22: 'ExtensionObject',
    23: 'DataValue',
    24: 'Variant',
    25: 'DiagnosticInfo',
};

/** Range of the integer types, a value outside of it cannot be encoded */
const INTEGER_RANGES: Partial<Record<DataType, [number, number]>> = {
    [DataType.SByte]: [-128, 127],
    [DataType.Byte]: [0, 255],
    [DataType.Int16]: [-32768, 32767],
    [DataType.UInt16]: [0, 65535],
    [DataType.Int32]: [-2147483648, 2147483647],
    [DataType.UInt32]: [0, 4294967295],
    [DataType.Int64]: [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
    [DataType.UInt64]: [0, Number.MAX_SAFE_INTEGER],
};

/** A date before 2000-01-01 is no real time stamp, e.g. the "null" date of OPC UA (1601-01-01) */
const MIN_VALID_TS = 946684800000;

export function isNumericType(dataType: DataType | number | undefined): boolean {
    return dataType !== undefined && dataType >= DataType.SByte && dataType <= DataType.Double;
}

/**
 * ioBroker type of the state, that holds a variable of the given OPC UA data type
 *
 * @param dataType built-in OPC UA data type
 * @param isArray the variable holds an array (value rank >= 1)
 */
export function getIoBrokerType(dataType: DataType | number | undefined, isArray?: boolean): ioBroker.CommonType {
    if (isArray) {
        return 'array';
    }
    switch (dataType) {
        case DataType.Boolean:
            return 'boolean';
        case DataType.SByte:
        case DataType.Byte:
        case DataType.Int16:
        case DataType.UInt16:
        case DataType.Int32:
        case DataType.UInt32:
        case DataType.Int64:
        case DataType.UInt64:
        case DataType.Float:
        case DataType.Double:
        case DataType.DateTime:
        case DataType.StatusCode:
            return 'number';
        case DataType.ByteString:
            return 'array';
        case DataType.ExtensionObject:
        case DataType.DataValue:
        case DataType.Variant:
        case DataType.DiagnosticInfo:
            return 'object';
        default:
            return 'string';
    }
}

/**
 * A role, that fits to the type and the access of the variable, so that visualizations can use it
 *
 * @param type ioBroker type
 * @param writable the variable can be written
 * @param dataType built-in OPC UA data type
 */
export function getIoBrokerRole(type: ioBroker.CommonType, writable: boolean, dataType?: DataType | number): string {
    if (dataType === DataType.DateTime) {
        return 'value.time';
    }
    switch (type) {
        case 'boolean':
            return writable ? 'switch' : 'indicator';
        case 'number':
            return writable ? 'level' : 'value';
        case 'string':
            return writable ? 'state' : 'text';
        case 'object':
        case 'array':
            return 'json';
        default:
            return 'state';
    }
}

/**
 * Converts the status code of an OPC UA value into the quality code of ioBroker
 *
 * @param statusCode status code of the data value
 */
export function statusCodeToQuality(statusCode: StatusCode | undefined | null): ioBroker.STATE_QUALITY[keyof ioBroker.STATE_QUALITY] {
    if (!statusCode || statusCode.isGood()) {
        return 0x00;
    }
    // the two highest bits are the severity: 00 good, 01 uncertain, 10 bad
    const value = statusCode.value;
    if (!statusCode.isBad()) {
        // uncertain: the device delivered a substitute value
        return 0x40;
    }
    // without ">>> 0" the result of the bit operation is a negative 32-bit number
    const code = (value & 0xffff0000) >>> 0;
    if (
        code === StatusCodes.BadNotConnected.value ||
        code === StatusCodes.BadNoCommunication.value ||
        code === StatusCodes.BadCommunicationError.value ||
        code === StatusCodes.BadServerNotConnected.value ||
        code === StatusCodes.BadWaitingForInitialData.value
    ) {
        // device not connected
        return 0x42;
    }
    if (code === StatusCodes.BadSensorFailure.value) {
        // sensor reports error
        return 0x84;
    }
    if (code === StatusCodes.BadDeviceFailure.value) {
        // device reports error
        return 0x44;
    }
    // general problem by device
    return 0x41;
}

/**
 * Converts the quality of an ioBroker state into an OPC UA status code for the server
 *
 * @param q quality of the ioBroker state
 */
export function qualityToStatusCode(q: number | undefined): StatusCode {
    if (!q) {
        return StatusCodes.Good;
    }
    if (q === 0x02 || q === 0x12 || q === 0x42 || q === 0x82) {
        return StatusCodes.BadNotConnected;
    }
    if (q === 0x84 || q === 0x81) {
        return StatusCodes.BadSensorFailure;
    }
    if (q === 0x44 || q === 0x41) {
        return StatusCodes.BadDeviceFailure;
    }
    if (q === 0x10 || q === 0x20 || q === 0x40 || q === 0x80) {
        return StatusCodes.UncertainSubstituteValue;
    }
    return StatusCodes.Bad;
}

/**
 * Takes the time stamp of an OPC UA value, if it is valid
 *
 * @param date time stamp of the data value
 */
export function validTimestamp(date: Date | null | undefined): number | undefined {
    const ts = date instanceof Date ? date.getTime() : undefined;
    return ts && ts > MIN_VALID_TS ? ts : undefined;
}

/**
 * Converts a 64-bit value of node-opcua ([high, low]) into a number
 *
 * @param value [high, low], number or bigint
 */
function int64ToNumber(value: unknown): number | null {
    if (typeof value === 'number') {
        return value;
    }
    if (typeof value === 'bigint') {
        return Number(value);
    }
    if (Array.isArray(value) && value.length === 2) {
        return value[0] * 0x100000000 + value[1];
    }
    return null;
}

/**
 * Converts one element (a scalar) of an OPC UA value into a value, that JSON can store
 *
 * @param dataType built-in OPC UA data type
 * @param value the element
 */
function scalarFromOpc(dataType: DataType, value: any): any {
    if (value === null || value === undefined) {
        return null;
    }
    switch (dataType) {
        case DataType.Boolean:
            return !!value;
        case DataType.Int64:
        case DataType.UInt64:
            return int64ToNumber(value);
        case DataType.Float:
        case DataType.Double:
            // JSON cannot store NaN or Infinity
            return typeof value === 'number' && !Number.isFinite(value) ? null : value;
        case DataType.DateTime:
            return value instanceof Date ? (validTimestamp(value) ?? null) : value;
        case DataType.ByteString:
            return Buffer.isBuffer(value) ? Array.from(value) : value;
        case DataType.LocalizedText:
            return value.text ?? null;
        case DataType.QualifiedName:
        case DataType.NodeId:
        case DataType.ExpandedNodeId:
        case DataType.Guid:
            return value.toString();
        case DataType.StatusCode:
            return value.value ?? value;
        case DataType.ExtensionObject:
        case DataType.DataValue:
        case DataType.Variant:
        case DataType.DiagnosticInfo:
            // node-opcua decodes known structures to objects with "toJSON"
            return typeof value.toJSON === 'function' ? value.toJSON() : value;
        default:
            return value;
    }
}

/**
 * Converts an OPC UA value into the value of an ioBroker state.
 * Arrays, structures and byte strings are stored as JSON string, as ioBroker demands it.
 *
 * @param variant value, that was read from the OPC UA server
 */
export function fromOpcValue(variant: Variant | null | undefined): ioBroker.StateValue {
    if (!variant || variant.dataType === DataType.Null || variant.value === undefined) {
        return null;
    }
    const isArray = variant.arrayType === VariantArrayType.Array || variant.arrayType === VariantArrayType.Matrix;
    if (isArray) {
        const list = Array.from(variant.value as ArrayLike<any>).map(item => scalarFromOpc(variant.dataType, item));
        return JSON.stringify(list);
    }

    const value = scalarFromOpc(variant.dataType, variant.value);
    if (value !== null && typeof value === 'object') {
        return JSON.stringify(value);
    }
    return value;
}

/**
 * Interprets a string, number or boolean as boolean
 *
 * @param value the value
 */
export function toBoolean(value: unknown): boolean {
    if (typeof value === 'string') {
        const text = value.trim().toLowerCase();
        return text === 'true' || text === '1' || text === 'on' || text === 'yes';
    }
    return !!value;
}

/**
 * Converts one element (a scalar) of an ioBroker value into an OPC UA value
 *
 * @param dataType built-in OPC UA data type
 * @param value the element
 */
function scalarToOpc(dataType: DataType, value: any): any {
    switch (dataType) {
        case DataType.Boolean:
            return toBoolean(value);

        case DataType.SByte:
        case DataType.Byte:
        case DataType.Int16:
        case DataType.UInt16:
        case DataType.Int32:
        case DataType.UInt32:
        case DataType.Int64:
        case DataType.UInt64: {
            const num = typeof value === 'boolean' ? (value ? 1 : 0) : Number(value);
            if (value === null || value === '' || !Number.isFinite(num)) {
                throw new Error(`"${value}" is not a number`);
            }
            const int = Math.round(num);
            const range = INTEGER_RANGES[dataType]!;
            if (int < range[0] || int > range[1]) {
                throw new Error(`${int} is out of range for ${OPCUA_DATA_TYPES[dataType]} (${range[0]}..${range[1]})`);
            }
            return int;
        }

        case DataType.Float:
        case DataType.Double: {
            const num = typeof value === 'boolean' ? (value ? 1 : 0) : Number(value);
            if (value === null || value === '' || Number.isNaN(num)) {
                throw new Error(`"${value}" is not a number`);
            }
            return num;
        }

        case DataType.DateTime: {
            if (value instanceof Date) {
                return value;
            }
            const date =
                typeof value === 'number' || /^\d+$/.test(String(value)) ? new Date(Number(value)) : new Date(String(value));
            if (Number.isNaN(date.getTime())) {
                throw new Error(`"${value}" is no valid date`);
            }
            return date;
        }

        case DataType.ByteString:
            if (Buffer.isBuffer(value)) {
                return value;
            }
            if (Array.isArray(value)) {
                return Buffer.from(value);
            }
            if (typeof value === 'string') {
                const text = value.trim();
                if (text.startsWith('[')) {
                    return Buffer.from(JSON.parse(text));
                }
                return Buffer.from(text, 'base64');
            }
            throw new Error(`"${value}" cannot be converted to a byte string`);

        case DataType.LocalizedText:
            return new LocalizedText(typeof value === 'object' && value ? value : { text: String(value ?? '') });

        case DataType.QualifiedName:
            return new QualifiedName(typeof value === 'object' && value ? value : { name: String(value ?? '') });

        case DataType.NodeId:
            return coerceNodeId(String(value));

        case DataType.String:
        case DataType.XmlElement:
        case DataType.Guid:
            if (value === null || value === undefined) {
                return null;
            }
            return typeof value === 'object' ? JSON.stringify(value) : String(value);

        case DataType.StatusCode:
            return coerceStatusCode(Number(value));

        default:
            return value;
    }
}

/**
 * Converts the value of an ioBroker state into an OPC UA variant.
 * Structures (ExtensionObject) are not handled here, the client must construct them with the session.
 *
 * @param value value of the ioBroker state
 * @param dataType built-in OPC UA data type of the variable
 * @param isArray the variable holds an array
 */
export function toOpcVariant(value: unknown, dataType: DataType, isArray?: boolean): Variant {
    if (isArray) {
        let list: unknown = value;
        if (typeof list === 'string') {
            const text = list.trim();
            list = text ? JSON.parse(text) : [];
        }
        if (!Array.isArray(list)) {
            throw new Error('An array is expected');
        }
        return new Variant({
            dataType,
            arrayType: VariantArrayType.Array,
            value: list.map(item => scalarToOpc(dataType, item)),
        });
    }

    return new Variant({
        dataType,
        // node-opcua cannot detect by itself, if a 64-bit value is an array
        arrayType: VariantArrayType.Scalar,
        value: scalarToOpc(dataType, value),
    });
}

/**
 * Makes a valid part of an ioBroker ID from a name of the OPC UA address space
 *
 * @param name display or browse name
 */
export function sanitizeIdPart(name: string): string {
    return (
        String(name ?? '')
            .trim()
            .replace(FORBIDDEN_CHARS, '_')
            // a dot divides the levels of an ID
            .replace(/\./g, '_') || '_'
    );
}

/**
 * Makes a valid ID (relative to "vars.") from the path, that the admin calculated from the display names
 *
 * @param name path with dots between the levels
 */
export function sanitizeIobName(name: string): string {
    return String(name ?? '')
        .split('.')
        .map(part => sanitizeIdPart(part))
        .join('.');
}

/**
 * Derives the name in ioBroker from an OPC UA node ID, e.g. for a node, that was added manually
 *
 * @param nodeId node ID as string, e.g. "ns=3;s=\"DB_Data\".\"Value\""
 */
export function nodeIdToIobName(nodeId: string): string {
    const withoutNs = String(nodeId)
        .replace(/^nsu=[^;]+;/, '')
        .replace(/^ns=\d+;/, '');
    // the type of the identifier is no meaningful part of the name
    const identifier = withoutNs.replace(/^[sigb]=/, '');
    return sanitizeIobName(identifier.replace(/"/g, '').replace(/\//g, '.'));
}

/**
 * Replaces the namespace index of a node ID string
 *
 * @param nodeId node ID as string
 * @param namespaceIndex the new index
 */
export function replaceNamespaceIndex(nodeId: string, namespaceIndex: number): string {
    if (/^ns=\d+;/.test(nodeId)) {
        return nodeId.replace(/^ns=\d+;/, namespaceIndex ? `ns=${namespaceIndex};` : '');
    }
    return namespaceIndex ? `ns=${namespaceIndex};${nodeId}` : nodeId;
}

/**
 * Text of a name, that ioBroker may store translated
 *
 * @param name `common.name` of an object
 */
export function getText(name: ioBroker.StringOrTranslated | undefined): string {
    if (!name) {
        return '';
    }
    if (typeof name === 'string') {
        return name;
    }
    return name.en || name.de || Object.values(name)[0] || '';
}
