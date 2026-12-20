import React, { Component } from 'react';

import {
    Box,
    Select,
    InputLabel,
    MenuItem,
    TextField,
    Snackbar,
    IconButton,
    CircularProgress,
    FormControl,
    FormControlLabel,
    FormHelperText,
    Checkbox,
    Button,
    Dialog,
    DialogTitle,
    DialogContent,
    DialogActions,
    Table,
    TableHead,
    TableBody,
    TableRow,
    TableCell,
    Typography,
} from '@mui/material';

import { MdFlashOn as IconConnect, MdClose as IconClose, MdSearch as IconSearch } from 'react-icons/md';

import { I18n, Logo, Message as DialogMessage, Error as DialogError } from '@iobroker/gui-components';

import type { OptionsProps } from '../types';

const styles: Record<string, React.CSSProperties> = {
    serverURL: {
        width: '30%',
        minWidth: 300,
    },
    patterns: {
        width: '100%',
        minWidth: 300,
    },
    field: {
        width: 200,
    },
    number: {
        width: 200,
    },
};

const sxStyles = {
    section: {
        display: 'flex',
        flexDirection: 'column',
        gap: 2,
        p: 2,
        border: '1px solid',
        borderColor: 'divider',
        borderRadius: 2,
    },
    row: {
        display: 'flex',
        flexWrap: 'wrap',
        // fields with and without help text start at the same height
        alignItems: 'flex-start',
        gap: 2,
    },
    buttonRow: {
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: 2,
    },
    title: {
        color: 'text.primary',
        fontWeight: 'bold',
    },
    checkbox: {
        '& .MuiFormControlLabel-label': { color: 'text.primary' },
    },
};

interface Certificate {
    name: string;
    type: 'public' | 'private' | 'chained';
}

/** An endpoint of the server, as the backend delivers it for the "endpoints" command */
interface EndpointInfo {
    endpointUrl: string;
    securityMode: 'none' | 'sign' | 'signAndEncrypt';
    securityPolicy: string;
    userTokens: string[];
    securityLevel: number;
}

interface OptionsState {
    toast: string;
    isInstanceAlive: boolean;
    certificates: Certificate[] | null;
    requesting: boolean;
    passwordRepeat: string;
    errorText: string;
    messageText: string;
    endpoints: EndpointInfo[] | null;
}

const SECURITY_POLICIES: Record<string, string> = {
    none: 'None',
    basic256Sha256: 'Basic256Sha256',
    aes128_Sha256_RsaOaep: 'Aes128_Sha256_RsaOaep',
    aes256_Sha256_RsaPss: 'Aes256_Sha256_RsaPss',
    basic256: 'Basic256 (deprecated)',
    basic128Rsa15: 'Basic128Rsa15 (deprecated)',
    basic128: 'Basic128',
    basic192: 'Basic192',
    basic192Rsa15: 'Basic192Rsa15',
    basic256Rsa15: 'Basic256Rsa15',
    pubSub_Aes128_CTR: 'PubSub_Aes128_CTR',
    pubSub_Aes256_CTR: 'PubSub_Aes256_CTR',
};

/** The backend sends errors as text, but an older or a foreign backend may send an object */
function toText(error: unknown): string {
    if (typeof error === 'string') {
        return error;
    }
    if (error instanceof Error) {
        return error.message;
    }
    try {
        return JSON.stringify(error);
    } catch {
        return String(error);
    }
}

/** Error text of the backend with the translated explanation of the usual reason */
function errorWithHint(error: unknown, hint?: string): string {
    const text = I18n.t(toText(error));
    return hint ? `${I18n.t(hint)}: ${text}` : text;
}

export default class Options extends Component<OptionsProps, OptionsState> {
    private readonly textPasswordMismatch: string;

    constructor(props: OptionsProps) {
        super(props);

        this.state = {
            toast: '',
            isInstanceAlive: false,
            certificates: null,
            requesting: false,
            passwordRepeat: this.props.native.basicUserPassword,
            errorText: '',
            messageText: '',
            endpoints: null,
        };

        this.textPasswordMismatch = I18n.t('Password repeat mismatch');
    }

    async componentDidMount(): Promise<void> {
        const obj = await this.props.socket.getObject(
            `system.adapter.${this.props.adapterName}.${this.props.instance}`,
        );
        const state = await this.props.socket.getState(
            `system.adapter.${this.props.adapterName}.${this.props.instance}.alive`,
        );
        const certificates = await this.props.socket.getCertificates();
        this.setState({ certificates, isInstanceAlive: !!(obj?.common?.enabled && state?.val) });
    }

    showError(text: unknown): void {
        this.setState({ errorText: toText(text) });
    }

    renderError(): React.JSX.Element | null {
        if (!this.state.errorText) {
            return null;
        }
        return (
            <DialogError
                text={this.state.errorText}
                title={I18n.t('Error')}
                onClose={() => this.setState({ errorText: '' })}
            />
        );
    }

    renderToast(): React.JSX.Element | null {
        if (!this.state.toast) {
            return null;
        }
        return (
            <Snackbar
                anchorOrigin={{
                    vertical: 'bottom',
                    horizontal: 'left',
                }}
                open={true}
                autoHideDuration={6000}
                onClose={() => this.setState({ toast: '' })}
                message={<span id="message-id">{this.state.toast}</span>}
                action={
                    <IconButton
                        key="close"
                        aria-label="Close"
                        color="inherit"
                        onClick={() => this.setState({ toast: '' })}
                    >
                        <IconClose />
                    </IconButton>
                }
            />
        );
    }

    renderCert(type: 'public' | 'private'): React.JSX.Element {
        return (
            <FormControl
                style={styles.field}
                variant="standard"
            >
                <InputLabel>
                    {type === 'public' ? I18n.t('Public certificate') : I18n.t('Private certificate')}
                </InputLabel>
                <Select
                    variant="standard"
                    value={(type === 'public' ? this.props.native.certPublic : this.props.native.certPrivate) || ''}
                    onChange={e =>
                        this.props.onChange(type === 'public' ? 'certPublic' : 'certPrivate', e.target.value)
                    }
                    autoWidth
                >
                    {this.state.certificates
                        ? this.state.certificates
                              .filter(cert => cert.type === type)
                              .map(cert => (
                                  <MenuItem
                                      key={cert.name}
                                      value={cert.name}
                                  >
                                      {cert.name}
                                  </MenuItem>
                              ))
                        : null}
                </Select>
            </FormControl>
        );
    }

    renderCheckbox(attr: string, label: string, help?: string, defaultValue = false): React.JSX.Element {
        const value = this.props.native[attr] === undefined ? defaultValue : !!this.props.native[attr];
        return (
            <Box>
                <FormControlLabel
                    sx={sxStyles.checkbox}
                    control={
                        <Checkbox
                            disabled={this.state.requesting}
                            checked={value}
                            onChange={e => this.props.onChange(attr, e.target.checked)}
                        />
                    }
                    label={I18n.t(label)}
                />
                {help ? <FormHelperText sx={{ mt: -1, ml: 4 }}>{I18n.t(help)}</FormHelperText> : null}
            </Box>
        );
    }

    renderNumber(attr: string, label: string, defaultValue: number, help?: string, unit?: string): React.JSX.Element {
        const value =
            this.props.native[attr] === undefined || this.props.native[attr] === ''
                ? defaultValue
                : this.props.native[attr];
        return (
            <TextField
                variant="standard"
                type="number"
                disabled={this.state.requesting}
                style={styles.number}
                label={I18n.t(label) + (unit ? ` (${unit})` : '')}
                value={value}
                helperText={help ? I18n.t(help) : undefined}
                onChange={e => this.props.onChange(attr, e.target.value === '' ? '' : Number(e.target.value))}
            />
        );
    }

    renderSelect(
        attr: string,
        label: string,
        options: Record<string, string>,
        defaultValue: string,
        width = 200,
    ): React.JSX.Element {
        return (
            <FormControl
                style={{ width }}
                variant="standard"
            >
                <InputLabel>{I18n.t(label)}</InputLabel>
                <Select
                    variant="standard"
                    disabled={this.state.requesting}
                    value={this.props.native[attr] || defaultValue}
                    onChange={e => this.props.onChange(attr, e.target.value)}
                >
                    {Object.keys(options).map(key => (
                        <MenuItem
                            key={key}
                            value={key}
                        >
                            {I18n.t(options[key])}
                        </MenuItem>
                    ))}
                </Select>
            </FormControl>
        );
    }

    renderClientConnection(): React.JSX.Element {
        const testDisabled =
            this.state.requesting ||
            !this.state.isInstanceAlive ||
            (this.props.native.authType === 'basic' &&
                this.props.native.basicUserPassword !== this.state.passwordRepeat);
        return (
            <Box sx={sxStyles.section}>
                <Typography sx={sxStyles.title}>{I18n.t('Connection')}</Typography>
                <Box sx={sxStyles.buttonRow}>
                    <TextField
                        variant="standard"
                        disabled={this.state.requesting}
                        style={styles.serverURL}
                        label={I18n.t('OPC UA Server URL')}
                        value={this.props.native.clientEndpointUrl}
                        helperText={I18n.t('e.g. opc.tcp://192.168.1.10:4840')}
                        onChange={e => this.props.onChange('clientEndpointUrl', e.target.value)}
                    />
                    <Button
                        variant="contained"
                        color="primary"
                        disabled={testDisabled}
                        onClick={() => this.checkConnection()}
                        startIcon={
                            this.state.requesting ? (
                                <CircularProgress
                                    size={18}
                                    thickness={4}
                                    variant="indeterminate"
                                    disableShrink
                                />
                            ) : (
                                <IconConnect />
                            )
                        }
                    >
                        {I18n.t('Test connection')}
                    </Button>
                    <Button
                        variant="outlined"
                        color="primary"
                        disabled={this.state.requesting || !this.state.isInstanceAlive}
                        onClick={() => this.findEndpoints()}
                        startIcon={<IconSearch />}
                    >
                        {I18n.t('Find endpoints')}
                    </Button>
                </Box>
                {!this.state.isInstanceAlive ? (
                    <FormHelperText>{I18n.t('The instance must run to test the connection')}</FormHelperText>
                ) : null}
            </Box>
        );
    }

    renderBasicAuth(server?: boolean): React.JSX.Element {
        return (
            <Box sx={sxStyles.row}>
                <TextField
                    variant="standard"
                    disabled={this.state.requesting}
                    style={styles.field}
                    label={I18n.t(server ? 'Additional user' : 'Username')}
                    value={this.props.native.basicUserName}
                    helperText={server ? I18n.t('Optional, besides the ioBroker users') : undefined}
                    autoComplete="off"
                    onChange={e => this.props.onChange('basicUserName', e.target.value)}
                />
                <TextField
                    variant="standard"
                    disabled={this.state.requesting}
                    type="password"
                    style={styles.field}
                    label={I18n.t('Password')}
                    value={this.props.native.basicUserPassword}
                    autoComplete="new-password"
                    onChange={e => {
                        const value = e.target.value;
                        this.props.onChange('basicUserPassword', value, () =>
                            // the password is entered anew, so it is stored encrypted from now on
                            this.props.onChange('passwordMigrated', true, () =>
                                this.props.onConfigError(
                                    value !== this.state.passwordRepeat ? this.textPasswordMismatch : '',
                                ),
                            ),
                        );
                    }}
                />
                <TextField
                    variant="standard"
                    disabled={this.state.requesting}
                    type="password"
                    error={this.props.native.basicUserPassword !== this.state.passwordRepeat}
                    helperText={
                        this.props.native.basicUserPassword !== this.state.passwordRepeat
                            ? this.textPasswordMismatch
                            : ''
                    }
                    style={styles.field}
                    label={I18n.t('Password repeat')}
                    value={this.state.passwordRepeat}
                    autoComplete="new-password"
                    onChange={e => {
                        const passwordRepeat = e.target.value;
                        this.setState({ passwordRepeat }, () =>
                            this.props.onConfigError(
                                passwordRepeat !== this.props.native.basicUserPassword ? this.textPasswordMismatch : '',
                            ),
                        );
                    }}
                />
            </Box>
        );
    }

    renderClientSecurity(): React.JSX.Element {
        const securityMode = this.props.native.certSecurityMode || 'none';
        return (
            <Box sx={sxStyles.section}>
                <Typography sx={sxStyles.title}>{I18n.t('Security')}</Typography>
                <Box sx={sxStyles.row}>
                    {this.renderSelect(
                        'authType',
                        'Authentication',
                        { none: 'Anonymous', basic: 'Password', cert: 'Certificates' },
                        'none',
                    )}
                    {this.renderSelect(
                        'certSecurityMode',
                        'Security mode',
                        { none: 'None', sign: 'Sign', signAndEncrypt: 'SignAndEncrypt' },
                        'none',
                    )}
                    {securityMode !== 'none'
                        ? this.renderSelect(
                              'certSecurityPolicy',
                              'Security policy',
                              SECURITY_POLICIES,
                              'basic256Sha256',
                              240,
                          )
                        : null}
                </Box>
                {this.props.native.authType === 'basic' ? this.renderBasicAuth() : null}
                {this.props.native.authType === 'cert' ? (
                    <Box sx={sxStyles.row}>
                        {this.renderCert('public')}
                        {this.renderCert('private')}
                    </Box>
                ) : null}
                {this.props.native.authType !== 'cert' && securityMode !== 'none' ? (
                    <FormHelperText>{I18n.t('hint_own_certificate')}</FormHelperText>
                ) : null}
                {this.renderCheckbox(
                    'acceptUnknownCertificates',
                    'Trust unknown certificates automatically',
                    'hint_trust_certificates',
                    true,
                )}
            </Box>
        );
    }

    renderClientSubscription(): React.JSX.Element {
        const deadbandType = this.props.native.deadbandType || 'none';
        return (
            <Box sx={sxStyles.section}>
                <Typography sx={sxStyles.title}>{I18n.t('Subscription')}</Typography>
                <Box sx={sxStyles.row}>
                    {this.renderNumber(
                        'publishingInterval',
                        'Publishing interval',
                        1000,
                        'How often the server sends changes',
                        'ms',
                    )}
                    {this.renderNumber(
                        'samplingInterval',
                        'Sampling interval',
                        100,
                        'How often the server reads the values',
                        'ms',
                    )}
                    {this.renderNumber('queueSize', 'Queue size', 10)}
                    {this.renderNumber('clientReconnectInterval', 'Reconnect interval', 5000, undefined, 'ms')}
                </Box>
                <Box sx={sxStyles.row}>
                    {this.renderSelect(
                        'deadbandType',
                        'Deadband',
                        { none: 'None', absolute: 'Absolute', percent: 'Percent of range' },
                        'none',
                    )}
                    {deadbandType !== 'none'
                        ? this.renderNumber('deadbandValue', 'Deadband value', 0, 'Only for numbers')
                        : null}
                    {this.renderSelect(
                        'timestampSource',
                        'Time stamp',
                        { local: 'Time of receipt', source: 'Source (PLC)', server: 'OPC UA server' },
                        'local',
                        240,
                    )}
                </Box>
                <FormHelperText>{I18n.t('hint_per_variable')}</FormHelperText>
            </Box>
        );
    }

    renderServerSettings(): React.JSX.Element {
        const port = this.props.native.port || 4840;
        const name = this.props.native.name || 'IoBroker';
        return (
            <Box sx={sxStyles.section}>
                <Typography sx={sxStyles.title}>{I18n.t('Server')}</Typography>
                <Box sx={sxStyles.row}>
                    {this.renderNumber('port', 'Port', 4840)}
                    <TextField
                        variant="standard"
                        disabled={this.state.requesting}
                        style={styles.field}
                        label={I18n.t('Server name')}
                        value={this.props.native.name || ''}
                        placeholder="IoBroker"
                        onChange={e => this.props.onChange('name', e.target.value)}
                    />
                    <FormHelperText
                        sx={{ alignSelf: 'center' }}
                    >{`opc.tcp://<host>:${port}/UA/${name}`}</FormHelperText>
                </Box>
                <TextField
                    variant="standard"
                    disabled={this.state.requesting}
                    style={styles.patterns}
                    label={I18n.t('Mask for states')}
                    value={this.props.native.patterns}
                    onChange={e => this.props.onChange('patterns', e.target.value)}
                    helperText={I18n.t('e.g. "javascript.0.*, hm-rpc.0.*" (divided by comma)')}
                />
            </Box>
        );
    }

    renderServerSecurity(): React.JSX.Element {
        return (
            <Box sx={sxStyles.section}>
                <Typography sx={sxStyles.title}>{I18n.t('Security')}</Typography>
                <Box sx={sxStyles.row}>
                    <FormControl
                        style={{ width: 340 }}
                        variant="standard"
                    >
                        <InputLabel>{I18n.t('Server certificate')}</InputLabel>
                        <Select
                            variant="standard"
                            disabled={this.state.requesting}
                            value={this.props.native.authType === 'cert' ? 'cert' : 'none'}
                            onChange={e => this.props.onChange('authType', e.target.value)}
                        >
                            <MenuItem value="none">{I18n.t('Self-signed (created automatically)')}</MenuItem>
                            <MenuItem value="cert">{I18n.t('Certificates of ioBroker')}</MenuItem>
                        </Select>
                    </FormControl>
                    {this.props.native.authType === 'cert' ? this.renderCert('public') : null}
                    {this.props.native.authType === 'cert' ? this.renderCert('private') : null}
                    {this.renderSelect(
                        'serverMinSecurity',
                        'Minimal security',
                        { none: 'None (all modes allowed)', sign: 'Sign', signAndEncrypt: 'SignAndEncrypt' },
                        'none',
                        240,
                    )}
                </Box>
                {this.renderCheckbox('serverAllowAnonymous', 'Allow anonymous access', 'hint_anonymous', true)}
                {this.renderCheckbox(
                    'serverIobUsers',
                    'Allow ioBroker users',
                    'Clients can log in with the user name and password of an ioBroker user',
                )}
                {this.renderBasicAuth(true)}
                {this.renderCheckbox('serverReadOnly', 'Read only', 'Clients cannot write any value')}
                {this.renderCheckbox(
                    'acceptUnknownCertificates',
                    'Trust unknown certificates automatically',
                    'hint_trust_certificates',
                    true,
                )}
            </Box>
        );
    }

    renderBehaviour(): React.JSX.Element {
        const client = this.props.native.type !== 'server';
        return (
            <Box sx={sxStyles.section}>
                <Typography sx={sxStyles.title}>{I18n.t('Behaviour')}</Typography>
                {client
                    ? this.renderCheckbox(
                          'setAckOnWrite',
                          'Confirm written values with ack=true',
                          'hint_ack_on_write',
                          true,
                      )
                    : null}
                {this.renderCheckbox('sendAckToo', 'Write values on update too (not only with ack=false)')}
                {this.renderCheckbox('onchange', 'Send values only on change')}
            </Box>
        );
    }

    renderMessage(): React.JSX.Element | null {
        if (!this.state.messageText) {
            return null;
        }
        return (
            <DialogMessage
                title={I18n.t('Success')}
                text={this.state.messageText}
                onClose={() => this.setState({ messageText: '' })}
            />
        );
    }

    renderEndpoints(): React.JSX.Element | null {
        if (!this.state.endpoints) {
            return null;
        }
        return (
            <Dialog
                open={true}
                maxWidth="lg"
                onClose={() => this.setState({ endpoints: null })}
            >
                <DialogTitle>{I18n.t('Endpoints of the server')}</DialogTitle>
                <DialogContent>
                    <Typography
                        variant="body2"
                        sx={{ mb: 1 }}
                    >
                        {I18n.t('Click on an endpoint to use its security settings')}
                    </Typography>
                    <Table size="small">
                        <TableHead>
                            <TableRow>
                                <TableCell>{I18n.t('Security mode')}</TableCell>
                                <TableCell>{I18n.t('Security policy')}</TableCell>
                                <TableCell>{I18n.t('Authentication')}</TableCell>
                                <TableCell>{I18n.t('Security level')}</TableCell>
                            </TableRow>
                        </TableHead>
                        <TableBody>
                            {this.state.endpoints.map((endpoint, i) => (
                                <TableRow
                                    key={i}
                                    hover
                                    sx={{ cursor: 'pointer' }}
                                    onClick={() => this.useEndpoint(endpoint)}
                                >
                                    <TableCell>
                                        {I18n.t(
                                            endpoint.securityMode === 'signAndEncrypt'
                                                ? 'SignAndEncrypt'
                                                : endpoint.securityMode === 'sign'
                                                  ? 'Sign'
                                                  : 'None',
                                        )}
                                    </TableCell>
                                    <TableCell>
                                        {SECURITY_POLICIES[endpoint.securityPolicy] || endpoint.securityPolicy}
                                    </TableCell>
                                    <TableCell>
                                        {endpoint.userTokens
                                            .map(token =>
                                                I18n.t(
                                                    token === 'none'
                                                        ? 'Anonymous'
                                                        : token === 'basic'
                                                          ? 'Password'
                                                          : token === 'cert'
                                                            ? 'Certificates'
                                                            : token,
                                                ),
                                            )
                                            .join(', ')}
                                    </TableCell>
                                    <TableCell>{endpoint.securityLevel}</TableCell>
                                </TableRow>
                            ))}
                        </TableBody>
                    </Table>
                </DialogContent>
                <DialogActions>
                    <Button
                        variant="outlined"
                        onClick={() => this.setState({ endpoints: null })}
                    >
                        {I18n.t('Close')}
                    </Button>
                </DialogActions>
            </Dialog>
        );
    }

    useEndpoint(endpoint: EndpointInfo): void {
        this.props.onChange('certSecurityMode', endpoint.securityMode, () =>
            this.props.onChange(
                'certSecurityPolicy',
                endpoint.securityMode === 'none' ? 'none' : endpoint.securityPolicy,
                () => this.setState({ endpoints: null }),
            ),
        );
    }

    findEndpoints(): void {
        this.setState({ requesting: true }, () =>
            this.props.socket
                .sendTo<{ error?: unknown; hint?: string; list?: EndpointInfo[] }>(
                    `${this.props.adapterName}.${this.props.instance}`,
                    'endpoints',
                    this.props.native,
                )
                .then(data => {
                    if (data?.error) {
                        this.setState({ requesting: false }, () =>
                            this.showError(errorWithHint(data.error, data.hint)),
                        );
                    } else {
                        this.setState({ requesting: false, endpoints: data?.list || [] });
                    }
                })
                .catch(e => this.setState({ requesting: false }, () => this.showError(e))),
        );
    }

    checkConnection(): void {
        this.setState({ requesting: true }, () =>
            this.props.socket
                .sendTo<{ error?: unknown; hint?: string; result?: string }>(
                    `${this.props.adapterName}.${this.props.instance}`,
                    'test',
                    this.props.native,
                )
                .then(data => {
                    if (data?.error) {
                        this.setState({ requesting: false }, () =>
                            this.showError(errorWithHint(data.error, data.hint)),
                        );
                    } else {
                        this.setState({ messageText: data?.result || I18n.t('Connected'), requesting: false });
                    }
                })
                .catch(e => this.setState({ requesting: false }, () => this.showError(e))),
        );
    }

    render(): React.JSX.Element {
        const client = this.props.native.type !== 'server';
        return (
            <div
                style={{
                    width: '100%',
                    height: '100%',
                    overflow: 'auto',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 15,
                }}
            >
                <Logo
                    instance={this.props.instance}
                    common={this.props.common}
                    native={this.props.native}
                    onError={text => this.setState({ errorText: text })}
                    onLoad={this.props.onLoad}
                />
                <FormControl
                    variant="standard"
                    style={{ width: 150 }}
                >
                    <InputLabel>{I18n.t('Type')}</InputLabel>
                    <Select
                        variant="standard"
                        disabled={this.state.requesting}
                        value={this.props.native.type || 'client'}
                        onChange={e => {
                            const value = e.target.value;
                            this.props.onChange('type', value, () =>
                                this.props.onChange('sendAckToo', value === 'server'),
                            );
                        }}
                    >
                        <MenuItem value="server">{I18n.t('Server')}</MenuItem>
                        <MenuItem value="client">{I18n.t('Client')}</MenuItem>
                    </Select>
                </FormControl>
                {client ? this.renderClientConnection() : this.renderServerSettings()}
                {client ? this.renderClientSecurity() : this.renderServerSecurity()}
                {client ? this.renderClientSubscription() : null}
                {this.renderBehaviour()}
                {this.renderToast()}
                {this.renderEndpoints()}
                {this.renderMessage()}
                {this.renderError()}
            </div>
        );
    }
}
