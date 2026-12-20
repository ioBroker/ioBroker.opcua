const assert = require('node:assert');
const { DataType, StatusCodes, Variant, VariantArrayType } = require('node-opcua');
const {
    fromOpcValue,
    toOpcVariant,
    statusCodeToQuality,
    qualityToStatusCode,
    sanitizeIobName,
    nodeIdToIobName,
    replaceNamespaceIndex,
    getIoBrokerType,
    getIoBrokerRole,
} = require('../build/lib/convert');

describe('lib/convert', () => {
    describe('fromOpcValue', () => {
        it('converts scalars', () => {
            assert.strictEqual(fromOpcValue(new Variant({ dataType: DataType.Double, value: 1.5 })), 1.5);
            assert.strictEqual(fromOpcValue(new Variant({ dataType: DataType.Boolean, value: true })), true);
            assert.strictEqual(fromOpcValue(new Variant({ dataType: DataType.String, value: 'a' })), 'a');
            assert.strictEqual(fromOpcValue(null), null);
        });

        it('converts a 64-bit integer into a number', () => {
            const variant = new Variant({ dataType: DataType.Int64, arrayType: VariantArrayType.Scalar, value: 5000000000 });
            assert.strictEqual(fromOpcValue(variant), 5000000000);
        });

        it('converts a date into a time stamp', () => {
            const date = new Date('2026-01-02T03:04:05.000Z');
            assert.strictEqual(fromOpcValue(new Variant({ dataType: DataType.DateTime, value: date })), date.getTime());
        });

        it('converts a localized text into its text', () => {
            assert.strictEqual(fromOpcValue(new Variant({ dataType: DataType.LocalizedText, value: { text: 'Hallo' } })), 'Hallo');
        });

        it('converts an array into a JSON string', () => {
            const variant = new Variant({ dataType: DataType.Double, arrayType: VariantArrayType.Array, value: [1, 2.5] });
            assert.strictEqual(fromOpcValue(variant), '[1,2.5]');
        });

        it('converts NaN into null', () => {
            assert.strictEqual(fromOpcValue(new Variant({ dataType: DataType.Double, value: NaN })), null);
        });
    });

    describe('toOpcVariant', () => {
        it('converts strings into numbers and booleans', () => {
            assert.strictEqual(toOpcVariant('12', DataType.Int16).value, 12);
            assert.strictEqual(toOpcVariant('true', DataType.Boolean).value, true);
            assert.strictEqual(toOpcVariant(0, DataType.Boolean).value, false);
            assert.strictEqual(toOpcVariant('1.5', DataType.Float).value, 1.5);
        });

        it('refuses values out of range', () => {
            assert.throws(() => toOpcVariant(300, DataType.Byte), /out of range/);
            assert.throws(() => toOpcVariant('abc', DataType.Int32), /not a number/);
        });

        it('converts a time stamp into a date', () => {
            const variant = toOpcVariant(1767323045000, DataType.DateTime);
            assert.ok(variant.value instanceof Date);
            assert.strictEqual(variant.value.getTime(), 1767323045000);
        });

        it('converts a JSON array', () => {
            const variant = toOpcVariant('[1,2,3]', DataType.Int32, true);
            assert.strictEqual(variant.arrayType, VariantArrayType.Array);
            assert.deepStrictEqual(Array.from(variant.value), [1, 2, 3]);
        });

        it('converts a 64-bit integer', () => {
            const variant = toOpcVariant(5000000000, DataType.Int64);
            assert.strictEqual(fromOpcValue(variant), 5000000000);
        });
    });

    describe('quality', () => {
        it('maps the status codes to ioBroker quality', () => {
            assert.strictEqual(statusCodeToQuality(StatusCodes.Good), 0);
            assert.strictEqual(statusCodeToQuality(StatusCodes.UncertainLastUsableValue), 0x40);
            assert.strictEqual(statusCodeToQuality(StatusCodes.BadNotConnected), 0x42);
            assert.strictEqual(statusCodeToQuality(StatusCodes.BadSensorFailure), 0x84);
            assert.strictEqual(statusCodeToQuality(StatusCodes.BadInternalError), 0x41);
        });

        it('maps the ioBroker quality to status codes', () => {
            assert.ok(qualityToStatusCode(0).isGood());
            assert.ok(qualityToStatusCode(0x42).equals(StatusCodes.BadNotConnected));
            assert.ok(!qualityToStatusCode(0x40).isBad());
        });
    });

    describe('IDs', () => {
        it('removes forbidden characters', () => {
            assert.strictEqual(sanitizeIobName('DB_Data."Value*1"'), 'DB_Data._Value_1_');
            assert.strictEqual(sanitizeIobName('a.b c'), 'a.b c');
        });

        it('derives a name from a node ID', () => {
            assert.strictEqual(nodeIdToIobName('ns=3;s="DB_Data"."Value"'), 'DB_Data.Value');
            assert.strictEqual(nodeIdToIobName('ns=2;i=1234'), '1234');
        });

        it('replaces the namespace index', () => {
            assert.strictEqual(replaceNamespaceIndex('ns=3;s=abc', 5), 'ns=5;s=abc');
            assert.strictEqual(replaceNamespaceIndex('i=85', 2), 'ns=2;i=85');
        });
    });

    describe('types and roles', () => {
        it('derives type and role', () => {
            assert.strictEqual(getIoBrokerType(DataType.Int64), 'number');
            assert.strictEqual(getIoBrokerType(DataType.Double, true), 'array');
            assert.strictEqual(getIoBrokerType(DataType.ExtensionObject), 'object');
            assert.strictEqual(getIoBrokerRole('boolean', true), 'switch');
            assert.strictEqual(getIoBrokerRole('number', false), 'value');
            assert.strictEqual(getIoBrokerRole('number', false, DataType.DateTime), 'value.time');
        });
    });
});
