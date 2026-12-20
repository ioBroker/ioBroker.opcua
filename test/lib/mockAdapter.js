/**
 * A minimal in-memory adapter, so that the OPC UA client and server can be tested without js-controller
 */
class MockAdapter {
    constructor(config = {}) {
        this.namespace = 'opcua.0';
        this.config = config;
        this.objects = {};
        this.states = {};
        this.logs = [];
        this.users = { admin: 'iobroker' };
        const log = level => text => {
            this.logs.push({ level, text });
            if (process.env.DEBUG_OPCUA) {
                console.log(`[${level}] ${text}`);
            }
        };
        this.log = { silly: log('silly'), debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') };
        this.listeners = [];
    }

    fullId(id) {
        return id.startsWith(`${this.namespace}.`) ? id : `${this.namespace}.${id}`;
    }

    /** Waits until a state fulfills the condition */
    waitForState(id, check, timeout = 10000) {
        return new Promise((resolve, reject) => {
            const current = this.states[id];
            if (current && check(current)) {
                return resolve(current);
            }
            const timer = setTimeout(() => {
                this.listeners = this.listeners.filter(l => l !== listener);
                reject(new Error(`Timeout waiting for ${id}, last value: ${JSON.stringify(this.states[id])}`));
            }, timeout);
            const listener = (_id, state) => {
                if (_id === id && check(state)) {
                    clearTimeout(timer);
                    this.listeners = this.listeners.filter(l => l !== listener);
                    resolve(state);
                }
            };
            this.listeners.push(listener);
        });
    }

    _setState(id, state, ack) {
        if (state === null || typeof state !== 'object') {
            state = { val: state };
        }
        const full = { val: null, ack: false, ts: Date.now(), q: 0, from: `system.adapter.${this.namespace}`, ...state };
        if (typeof ack === 'boolean') {
            full.ack = ack;
        }
        this.states[id] = full;
        this.listeners.forEach(listener => listener(id, full));
        return Promise.resolve(id);
    }

    setState(id, state, ack) {
        return this._setState(this.fullId(id), state, ack);
    }
    setStateAsync(id, state, ack) {
        return this.setState(id, state, ack);
    }
    setForeignState(id, state, ack) {
        return this._setState(id, state, ack);
    }
    setForeignStateAsync(id, state, ack) {
        return this._setState(id, state, ack);
    }
    getForeignStateAsync(id) {
        return Promise.resolve(this.states[id] || null);
    }

    _match(pattern, id) {
        const regex = new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
        return regex.test(id);
    }

    getForeignObjectsAsync(pattern, type) {
        const result = {};
        Object.keys(this.objects)
            .filter(id => this._match(pattern, id) && (!type || this.objects[id].type === type))
            .forEach(id => (result[id] = this.objects[id]));
        return Promise.resolve(result);
    }
    getForeignObjectAsync(id) {
        return Promise.resolve(this.objects[id] || null);
    }
    getObjectAsync(id) {
        return this.getForeignObjectAsync(this.fullId(id));
    }
    setForeignObjectAsync(id, obj) {
        this.objects[id] = { ...obj, _id: id };
        this.onObjectChange?.(id, this.objects[id]);
        return Promise.resolve({ id });
    }
    setObjectAsync(id, obj) {
        return this.setForeignObjectAsync(this.fullId(id), obj);
    }
    extendForeignObjectAsync(id, part) {
        const obj = this.objects[id] || { common: {}, native: {} };
        this.objects[id] = {
            ...obj,
            common: { ...obj.common, ...(part.common || {}) },
            native: { ...obj.native, ...(part.native || {}) },
        };
        this.onObjectChange?.(id, this.objects[id]);
        return Promise.resolve({ id });
    }
    delForeignObjectAsync(id) {
        delete this.objects[id];
        this.onObjectChange?.(id, null);
        return Promise.resolve();
    }
    subscribeObjectsAsync() {
        return Promise.resolve();
    }
    checkPasswordAsync(user, password) {
        return Promise.resolve([this.users[user] === password, `system.user.${user}`]);
    }
}

module.exports = { MockAdapter };
