// DSH 主界面：输入框下方常驻一行设备状态，点一下展开详情。
window.__ModuleLoader__.load({
  id: 'dsh-vox',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const NAMES = {
      idle: ['待命', 'Idle'], listening: ['在听', 'Listening'], thinking: ['思考中', 'Thinking'],
      speaking: ['说话中', 'Speaking'], error: ['错误', 'Error'],
    };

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
      // /device/state 带着网关的语言配置：language 非 zh 时整条状态行切英文。
      const en = !!(state && state.language && !/^zh/i.test(String(state.language)));
      const t = (zh, enText) => (en ? enText : zh);
      const dev = state && state.devices && state.devices[0];
      const on = !!(state && state.online);
      const att = (state && state.attached) || {};
      const cur = (state && state.current) || {};
      const voice = (state && state.voice) || {};
      const sttReady = !!(voice.stt && voice.stt.ready);
      const ttsReady = !!(voice.tts && voice.tts.ready);
      const chip = (dev && dev.chip) || (state && state.chip) || t('芯片', 'chip');
      const stateName = dev && NAMES[dev.state] ? NAMES[dev.state][en ? 1 : 0] : ((dev && dev.state) || t('在线', 'online'));

      const label = err
        ? t('语音网关未响应', 'Voice gateway not responding')
        : !state
          ? t('读取芯片状态…', 'Reading device…')
          : on
            ? chip + ' · ' + stateName
            : chip + ' ' + t('未连接', 'disconnected');

      const line = h(
        'div',
        {
          onClick: () => setOpen((v) => !v),
          title: t('点开看设备详情', 'Show device details'),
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
          ? h('span', { style: { opacity: 0.55 } }, '· ' + Math.round((dev.ageMs || 0) / 1000) + t(' 秒前', 's ago'))
          : null,
        h('span', { style: { opacity: 0.45 } }, open ? t('收起', 'Hide') : t('详情', 'Details')),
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
            dev ? row(t('芯片', 'Chip'), chip + t('（', ' (') + dev.id + t('）', ')')) : null,
            row(t('工作区', 'Workspace'), (att.workspace && att.workspace.title) || (cur.workspace && cur.workspace.title)),
            row(t('会话', 'Chat'), att.title || cur.title || att.sessionId || cur.sessionId),
            row(t('语音', 'Voice'), (sttReady ? t('识别就绪', 'STT ready') : t('识别未就绪', 'STT off')) + ' / ' + (ttsReady ? t('播报就绪', 'TTS ready') : t('播报未就绪', 'TTS off'))),
            row(t('免提', 'Handsfree'), state && state.handsFree ? t('开', 'on') : t('关', 'off')),
            row(
              t('最近回执', 'Last ack'),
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
