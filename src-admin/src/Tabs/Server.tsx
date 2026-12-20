import React, { Component } from 'react';

import { Box, CircularProgress, Table, TableBody, TableCell, TableHead, TableRow, Typography } from '@mui/material';

import { I18n } from '@iobroker/gui-components';

import type { TabProps } from '../types';

/** Information about the running server, as the backend delivers it for the "serverInfo" command */
interface ServerInfo {
    running: boolean;
    endpoints: string[];
    nodes: number;
    clients: { name: string; user?: string; since: number }[];
}

interface ServerState {
    alive: boolean | null;
    info: ServerInfo | null;
}

const sxStyles = {
    section: {
        display: 'flex',
        flexDirection: 'column',
        gap: 1,
        p: 2,
        mb: 2,
        border: '1px solid',
        borderColor: 'divider',
        borderRadius: 2,
        color: 'text.primary',
    },
    title: {
        fontWeight: 'bold',
    },
};

export default class Server extends Component<TabProps, ServerState> {
    private timer: ReturnType<typeof setInterval> | null = null;

    constructor(props: TabProps) {
        super(props);

        this.state = {
            alive: null,
            info: null,
        };
    }

    componentDidMount(): void {
        void this.update();
        this.timer = setInterval(() => void this.update(), 5000);
    }

    componentWillUnmount(): void {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }

    async update(): Promise<void> {
        const state = await this.props.socket.getState(
            `system.adapter.${this.props.adapterName}.${this.props.instance}.alive`,
        );
        if (!state?.val) {
            this.setState({ alive: false, info: null });
            return;
        }
        try {
            const info = await this.props.socket.sendTo<ServerInfo>(
                `${this.props.adapterName}.${this.props.instance}`,
                'serverInfo',
                null,
            );
            this.setState({ alive: true, info });
        } catch {
            this.setState({ alive: true, info: null });
        }
    }

    render(): React.JSX.Element {
        if (this.state.alive === null) {
            return <CircularProgress />;
        }
        if (!this.state.alive) {
            return <Typography sx={{ color: 'text.primary' }}>{I18n.t('The instance is not running')}</Typography>;
        }
        const info = this.state.info;
        if (!info) {
            return <CircularProgress />;
        }

        return (
            <Box sx={{ width: '100%', height: '100%', overflow: 'auto' }}>
                <Box sx={sxStyles.section}>
                    <Typography sx={sxStyles.title}>{I18n.t('Status')}</Typography>
                    <Typography>
                        {info.running
                            ? I18n.t('The server is running')
                            : I18n.t('The server is not running, see the log')}
                    </Typography>
                    <Typography>{`${I18n.t('Published states')}: ${info.nodes}`}</Typography>
                </Box>
                <Box sx={sxStyles.section}>
                    <Typography sx={sxStyles.title}>{I18n.t('Endpoints')}</Typography>
                    {info.endpoints.map(endpoint => (
                        <Typography
                            key={endpoint}
                            sx={{ fontFamily: 'monospace', fontSize: 13 }}
                        >
                            {endpoint}
                        </Typography>
                    ))}
                </Box>
                <Box sx={sxStyles.section}>
                    <Typography
                        sx={sxStyles.title}
                    >{`${I18n.t('Connected clients')}: ${info.clients.length}`}</Typography>
                    {info.clients.length ? (
                        <Table size="small">
                            <TableHead>
                                <TableRow>
                                    <TableCell>{I18n.t('Client')}</TableCell>
                                    <TableCell>{I18n.t('Username')}</TableCell>
                                    <TableCell>{I18n.t('Connected since')}</TableCell>
                                </TableRow>
                            </TableHead>
                            <TableBody>
                                {info.clients.map((client, i) => (
                                    <TableRow key={i}>
                                        <TableCell>{client.name}</TableCell>
                                        <TableCell>{client.user || I18n.t('Anonymous')}</TableCell>
                                        <TableCell>{new Date(client.since).toLocaleString()}</TableCell>
                                    </TableRow>
                                ))}
                            </TableBody>
                        </Table>
                    ) : null}
                </Box>
            </Box>
        );
    }
}
