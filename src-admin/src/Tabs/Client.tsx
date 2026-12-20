import React, { Component } from 'react';

import { Box, Button, CircularProgress, TextField } from '@mui/material';
import { MdAdd as IconAdd } from 'react-icons/md';

import { I18n, Message as MessageDialog } from '@iobroker/gui-components';

import Browser from '../Components/Browser';
import type { BrowserNode, OnStateChangeHandler, SubscribeInfo, TabProps } from '../types';

const styles: Record<string, React.CSSProperties> = {
    tab: {
        width: '100%',
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
    },
};

interface ClientState {
    loading: boolean;
    updating: boolean;
    message: string;
    subscribes: Record<string, SubscribeInfo>;
    /** Node ID, that the user enters manually */
    nodeId: string;
    adding: boolean;
}

export default class Client extends Component<TabProps, ClientState> {
    private readonly onEventBound: OnStateChangeHandler;
    private onStateChange: OnStateChangeHandler | null = null;
    private timer: ReturnType<typeof setTimeout> | null = null;

    constructor(props: TabProps) {
        super(props);

        this.state = {
            loading: true,
            updating: false,
            message: '',
            subscribes: {},
            nodeId: '',
            adding: false,
        };

        this.onEventBound = this.onEvent.bind(this);
        void this.updateSubscribes();
    }

    componentDidMount(): void {
        void this.props.socket.subscribeState(`${this.props.adapterName}.${this.props.instance}.*`, this.onEventBound);
    }

    componentWillUnmount(): void {
        this.props.socket.unsubscribeState(`${this.props.adapterName}.${this.props.instance}.*`, this.onEventBound);
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
    }

    onEvent(id: string, event: ioBroker.State | null | undefined): void {
        if (id === `${this.props.adapterName}.${this.props.instance}.info.event` && event?.val === 'statesChanged') {
            if (this.timer) {
                clearTimeout(this.timer);
            }

            this.timer = setTimeout(() => {
                this.timer = null;
                void this.updateSubscribes();
            }, 200);
        } else if (this.onStateChange) {
            this.onStateChange(id, event);
        }
    }

    updateSubscribes(): Promise<void> {
        return this.props.socket
            .sendTo<Record<string, SubscribeInfo> & { error?: string }>(
                `${this.props.adapterName}.${this.props.instance}`,
                'getSubscribes',
                null,
            )
            .then(subscribes => {
                if (subscribes?.error) {
                    this.setState({ loading: false });
                } else {
                    this.setState({ loading: false, subscribes: subscribes || {} });
                }
            });
    }

    renderMessage(): React.JSX.Element | null {
        if (!this.state.message) {
            return null;
        }

        return (
            <MessageDialog
                text={this.state.message}
                onClose={() => this.setState({ message: '' })}
            />
        );
    }

    onSubscribeChanged(node: BrowserNode, enabled: boolean, cb?: () => void): void {
        this.setState({ updating: true }, () =>
            this.props.socket
                .sendTo<{ error?: unknown }>(
                    `${this.props.adapterName}.${this.props.instance}`,
                    enabled ? 'add' : 'del',
                    {
                        nodeId: node.id,
                        fullPath: node.fullPath,
                        iobName: node.iobName,
                    },
                )
                .then(result => {
                    if (result?.error) {
                        this.setState({ updating: false });
                        this.props.onError(
                            typeof result.error === 'string' ? result.error : JSON.stringify(result.error),
                        );
                    }
                    cb?.();
                })
                .catch(e => this.props.onError(e.toString())),
        );
    }

    addNodeId(): void {
        const nodeId = this.state.nodeId.trim();
        if (!nodeId) {
            return;
        }
        this.setState({ adding: true }, () =>
            this.props.socket
                .sendTo<{ error?: unknown }>(`${this.props.adapterName}.${this.props.instance}`, 'add', {
                    nodeId,
                    fullPath: '',
                })
                .then(result => {
                    if (result?.error) {
                        this.setState({ adding: false });
                        this.props.onError(
                            typeof result.error === 'string' ? result.error : JSON.stringify(result.error),
                        );
                    } else {
                        this.setState({ adding: false, nodeId: '' });
                    }
                })
                .catch(e => {
                    this.setState({ adding: false });
                    this.props.onError(e.toString());
                }),
        );
    }

    render(): React.JSX.Element {
        return (
            <div style={styles.tab}>
                {this.renderMessage()}
                <Box sx={{ display: 'flex', alignItems: 'flex-end', gap: 2, mb: 1 }}>
                    <TextField
                        variant="standard"
                        style={{ width: 400 }}
                        label={I18n.t('Add node manually')}
                        placeholder='ns=3;s="DB_Data"."Value"'
                        value={this.state.nodeId}
                        disabled={this.state.adding}
                        onChange={e => this.setState({ nodeId: e.target.value })}
                        onKeyUp={e => e.key === 'Enter' && this.addNodeId()}
                    />
                    <Button
                        variant="outlined"
                        startIcon={<IconAdd />}
                        disabled={!this.state.nodeId.trim() || this.state.adding}
                        onClick={() => this.addNodeId()}
                    >
                        {I18n.t('Add')}
                    </Button>
                </Box>
                {this.state.loading ? <CircularProgress size={20} /> : null}
                <Box sx={{ flex: 1, minHeight: 0 }}>
                    <Browser
                        socket={this.props.socket}
                        adapterName={this.props.adapterName}
                        instance={this.props.instance}
                        updating={this.state.updating}
                        registerOnStateChange={func => (this.onStateChange = func)}
                        subscribes={this.state.subscribes}
                        onSubscribeChanged={(node, enabled, cb) => this.onSubscribeChanged(node, enabled, cb)}
                    />
                </Box>
            </div>
        );
    }
}
