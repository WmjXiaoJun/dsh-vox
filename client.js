// DSH 主界面：输入框下方常驻一行设备状态，点一下展开详情。
window.__ModuleLoader__.load({
  id: 'dsh-vox',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const NAMES = { idle: '待命', listening: '在听', thinking: '思考中', speaking: '说话中', error: '错误' };

    function useDevice() {
      const [state, setState] = React.useState(null);
      const [err, setErr] = React.useState(null);
      React.useEffect(() => {
        let alive = true;
        const tick = async () => {
          // 插件自带的 :8098 端口最稳；插件热重载后 webServer 的挂载可能丢失，
          // 同源 /device/state 会 404，状态条就误报"语音网关未响应"。
          const plugin = 'http://' + (location.hostname || '127.0.0.1') + ':8098';
          for (const base of [plugin, '']) {
            try {
              const r = await fetch(base + '/device/state', { cache: 'no-store' });
              if (!r.ok) throw new Error('HTTP ' + r.status);
              const j = await r.json();
              if (alive) {
                setState(j);
                setErr(null);
              }
              return;
            } catch (e) {
              if (base === '') {
                if (alive) setErr(e && e.message ? e.message : String(e));
              }
            }
          }
        };
        tick();
        const timer = setInterval(tick, 2000);
        return () => {
          alive = false;
          clearInterval(timer);
        };
      }, []);
      return { state, err };
    }

    function DeviceStatus() {
      const { state, err } = useDevice();
      const [open, setOpen] = React.useState(false);
      const dev = state && state.devices && state.devices[0];
      const on = !!(state && state.online);
      const att = (state && state.attached) || {};
      const cur = (state && state.current) || {};
      const voice = (state && state.voice) || {};
      const sttReady = !!(voice.stt && voice.stt.ready);
      const ttsReady = !!(voice.tts && voice.tts.ready);
      const chip = (dev && dev.chip) || (state && state.chip) || '芯片';

      const label = err
        ? '语音网关未响应'
        : !state
          ? '读取芯片状态…'
          : on
            ? chip + ' · ' + (NAMES[dev.state] || (dev && dev.state) || '在线')
            : chip + ' 未连接';

      const line = h(
        'div',
        {
          onClick: () => setOpen((v) => !v),
          title: '点开看设备详情',
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            cursor: 'pointer',
            fontSize: 12,
            lineHeight: '18px',
            opacity: 0.85,
            userSelect: 'none',
          },
        },
        h('span', {
          style: {
            width: 8,
            height: 8,
            borderRadius: '50%',
            flex: 'none',
            background: on ? '#4ade80' : '#9aa0a6',
            boxShadow: on ? '0 0 8px #4ade8088' : 'none',
          },
        }),
        h('span', { style: { fontWeight: 500 } }, label),
        on && dev
          ? h('span', { style: { opacity: 0.55 } }, '· ' + Math.round((dev.ageMs || 0) / 1000) + ' 秒前')
          : null,
        h('span', { style: { opacity: 0.45 } }, open ? '收起' : '详情'),
      );

      const row = (k, v) =>
        h(
          'div',
          { style: { display: 'flex', justifyContent: 'space-between', gap: 12, padding: '2px 0' } },
          h('span', { style: { opacity: 0.55 } }, k),
          h('span', { style: { textAlign: 'right', wordBreak: 'break-all' } }, v || '—'),
        );

      const details = open
        ? h(
            'div',
            {
              style: {
                marginTop: 6,
                padding: '8px 10px',
                borderRadius: 10,
                border: '1px solid rgba(128,128,128,.28)',
                fontSize: 12,
                lineHeight: '18px',
              },
            },
            dev ? row('芯片', chip + '（' + dev.id + '）') : null,
            row('工作区', (att.workspace && att.workspace.title) || (cur.workspace && cur.workspace.title)),
            row('会话', att.title || cur.title || att.sessionId || cur.sessionId),
            row('语音', (sttReady ? '识别就绪' : '识别未就绪') + ' / ' + (ttsReady ? '播报就绪' : '播报未就绪')),
            row('免提', state && state.handsFree ? '开' : '关'),
            row(
              '最近回执',
              state && state.lastAck
                ? state.lastAck.what + ' · ' + new Date(state.lastAck.at).toLocaleTimeString()
                : '—',
            ),
          )
        : null;

      return h('div', { style: { display: 'flex', flexDirection: 'column' } }, line, details);
    }

    return {
      inject: ['slots', 'uiSession'],
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register(
            { name: 'conversation.composer.dock', id: 'vox-device-status', order: 5 },
            DeviceStatus,
          ),
        );
        // 把网页端"当前打开的会话"同步给语音插件：之后对着设备说话，
        // 直接进入网页里正在看的那个对话，而不是另开一个语音会话。
        try {
          const cur = ctx.uiSession && ctx.uiSession.current;
          if (cur) {
            const base = 'http://' + (location.hostname || '127.0.0.1') + ':8098';
            let last = null;
            const push = (force) => {
              const id = cur.value && cur.value.key;
              const sid = id ? String(id) : '';
              if (!force && sid === last) return;
              last = sid;
              fetch(base + '/device/active', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionId: sid }),
              }).catch(() => {});
            };
            push(true);
            const off = cur.subscribe(() => push(false));
            // 插件热重载/重装后它的"当前会话"会丢，这里每 15 秒补报一次，免去刷新页面。
            const timer = setInterval(() => push(true), 15000);
            if (typeof ctx.effect === 'function') ctx.effect(() => () => { off(); clearInterval(timer); });
          }
        } catch (e) {
          // 客户端服务不可用（旧版 DSH）时静默降级，不影响状态条。
        }
      },
    };
  },
});
