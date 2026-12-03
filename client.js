// Client half: a "手机中转" section inside DSH's own Settings dialog.
//
// It talks to the Host half's `/__relay/config` route, so editing here has the same effect as the
// standalone page: values persist to ~/.dsh/mobile-relay.json and the tunnel reconnects live.
window.__ModuleLoader__.load({
    id: '@local/dsh-mobile-relay',
    factory(require) {
        const React = require('react');
        const h = React.createElement;

        const styles = {
            root: { display: 'flex', flexDirection: 'column', gap: 14, maxWidth: 560 },
            title: { fontSize: 16, fontWeight: 600, margin: 0 },
            intro: { fontSize: 12, opacity: 0.72, margin: 0, lineHeight: 1.6 },
            label: { display: 'flex', flexDirection: 'column', gap: 6, fontSize: 13 },
            hint: { fontSize: 11, opacity: 0.6 },
            input: {
                padding: '8px 10px', borderRadius: 8, font: 'inherit',
                border: '1px solid rgba(128,128,128,.45)', background: 'transparent', color: 'inherit',
            },
            row: { display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', marginTop: 4 },
            primary: {
                padding: '8px 16px', borderRadius: 8, border: 0, cursor: 'pointer', font: 'inherit',
                background: '#4c8dff', color: '#fff',
            },
            secondary: {
                padding: '8px 16px', borderRadius: 8, cursor: 'pointer', font: 'inherit',
                border: '1px solid rgba(128,128,128,.45)', background: 'transparent', color: 'inherit',
            },
            status: { fontSize: 12, opacity: 0.78 },
        };

        function RelaySettings() {
            const [form, setForm] = React.useState({ relayUrl: '', relayToken: '', accessKey: '', relayHost: '' });
            const [connected, setConnected] = React.useState(null);
            const [status, setStatus] = React.useState('正在读取…');
            const [busy, setBusy] = React.useState(false);

            const load = React.useCallback(async () => {
                try {
                    const response = await fetch('/__relay/config', { headers: { accept: 'application/json' } });
                    if (!response.ok) throw new Error(`HTTP ${response.status}`);
                    const data = await response.json();
                    setForm({
                        relayUrl: data.relayUrl || '',
                        relayToken: data.relayToken || '',
                        accessKey: data.accessKey || '',
                        relayHost: data.relayHost || '',
                    });
                    setConnected(Boolean(data.connected));
                    setStatus('已读取当前设置');
                } catch (error) {
                    setStatus(`读取失败：${error.message}（插件是否启用？）`);
                }
            }, []);

            React.useEffect(() => { void load(); }, [load]);

            const save = async () => {
                setBusy(true);
                setStatus('保存中…');
                try {
                    const response = await fetch('/__relay/config', {
                        method: 'POST',
                        headers: { 'content-type': 'application/json' },
                        body: JSON.stringify(form),
                    });
                    const data = await response.json().catch(() => ({}));
                    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
                    setStatus('已保存，隧道正在用新地址重连');
                    window.setTimeout(() => { void load(); }, 2500);
                } catch (error) {
                    setStatus(`保存失败：${error.message}`);
                } finally {
                    setBusy(false);
                }
            };

            const field = (key, label, hint) => h('label', { style: styles.label }, label,
                h('input', {
                    style: styles.input,
                    value: form[key],
                    spellCheck: false,
                    autoComplete: 'off',
                    onChange: (event) => {
                        const next = { ...form };
                        next[key] = event.target.value;
                        setForm(next);
                    },
                }),
                h('span', { style: styles.hint }, hint));

            return h('div', { style: styles.root },
                h('h2', { style: styles.title }, '手机中转'),
                h('p', { style: styles.intro },
                    '手机 App 通过公网 WebSocket 中转访问这台电脑，电脑主动外连，无需开放入站端口。保存后立即生效，不用重启 DSH。'),
                field('relayUrl', '中转地址 relayUrl', '必须以 wss:// 开头，指向中转域名的 /tunnel'),
                field('relayToken', '共享令牌 relayToken', '与服务器容器 RELAY_TOKEN 一致，至少 16 个字符'),
                field('accessKey', '手机访问口令 accessKey', '手机地址里的 ?k=，留空则不校验'),
                field('relayHost', '主机标识 relayHost', '同一中转下唯一，如 pc1 / pc2'),
                h('div', { style: styles.row },
                    h('button', { style: styles.primary, disabled: busy, onClick: () => { void save(); } },
                        busy ? '保存中…' : '保存并重连'),
                    h('button', { style: styles.secondary, disabled: busy, onClick: () => { void load(); } }, '刷新状态'),
                    h('span', { style: styles.status },
                        connected === null ? '' : (connected ? '● 已连接中转' : '○ 未连接中转'),
                        status ? ` · ${status}` : '')));
        }

        return {
            inject: ['slots'],
            apply(ctx) {
                ctx.slots.inject('settings.section', () => ctx.slots.register({
                    name: 'settings.section',
                    id: 'mobile-relay',
                    order: 40,
                    label: () => '手机中转',
                }, RelaySettings));
            },
        };
    },
});
