// DSH 的浏览器加载器接收惰性工厂，React 由宿主共享。
window.__ModuleLoader__.load({
  id: '@junjiangao/assistant-startup',
  factory(require) {
    const { createElement: h, useEffect, useState } = require('react');
    const {
      Button, Input, IconPlusOutlineRegular, IconSearchOutlineRegular,
      IconChevronUpOutlineRegular, IconChevronDownOutlineRegular, IconTrashOutlineRegular
    } = require('@deepseek-ai/dsh-client-ui-primitives/client');
    const endpoint = '/assistant-settings/model-fallback';

    function routeId({ provider, model }) {
      return JSON.stringify([provider, model]);
    }

    function ModelFallbackSettings() {
      const [current, setCurrent] = useState(null);
      const [routes, setRoutes] = useState([]);
      const [picker, setPicker] = useState(false);
      const [filter, setFilter] = useState('');
      const [loading, setLoading] = useState(true);
      const [saving, setSaving] = useState(false);
      const [status, setStatus] = useState(null);

      async function load(signal) {
        setLoading(true);
        setStatus(null);
        try {
          const response = await fetch(endpoint, { signal });
          if (signal.aborted) return;
          if (!response.ok) throw new Error('暂时无法读取备用模型配置');
          const data = await response.json();
          if (signal.aborted) return;
          setCurrent(data);
          setRoutes(data.routes);
          setPicker(false);
          setFilter('');
        } catch (error) {
          if (!signal.aborted) setStatus({ error: true, text: error.message });
        } finally {
          if (!signal.aborted) setLoading(false);
        }
      }

      useEffect(() => {
        const controller = new AbortController();
        void load(controller.signal);
        return () => controller.abort();
      }, []);

      async function save() {
        setSaving(true);
        setStatus(null);
        try {
          const response = await fetch(endpoint, {
            method: 'PUT', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ revision: current.revision, routes })
          });
          const data = await response.json().catch(() => null);
          if (!response.ok) throw Object.assign(new Error(data?.error ?? '备用顺序保存失败'), { stale: response.status === 409 });
          setCurrent({ ...current, revision: data.revision, routes: data.routes });
          setRoutes(data.routes);
          setStatus({ error: false, text: '备用顺序已保存' });
        } catch (error) {
          setStatus({ error: true, stale: error.stale === true, text: error.message });
        } finally {
          setSaving(false);
        }
      }

      function move(index, offset) {
        const copy = [...routes];
        const target = index + offset;
        [copy[index], copy[target]] = [copy[target], copy[index]];
        setRoutes(copy);
        setStatus(null);
      }

      function remove(index) {
        setRoutes(routes.filter((_, i) => i !== index));
        setStatus(null);
      }

      function hidePicker() {
        setPicker(false);
        setFilter('');
      }

      function add(provider, model) {
        setRoutes([...routes, { provider, model }]);
        hidePicker();
        setStatus(null);
      }

      const used = new Set(routes.map(routeId));
      const available = current?.groups ?? [];
      const query = filter.trim().toLocaleLowerCase();
      const groups = available.map((group) => ({
        ...group,
        models: group.models.filter((model) => !used.has(routeId({ provider: group.id, model: model.id })))
      })).filter((group) => group.models.length > 0);
      const filtered = groups.map((group) => ({
        ...group,
        models: group.models.filter((model) =>
          [group.name, group.id, model.name, model.id].filter(Boolean).join(' ').toLocaleLowerCase().includes(query))
      })).filter((group) => group.models.length > 0);
      const working = loading || saving;
      const dirty = current !== null && JSON.stringify(current.routes) !== JSON.stringify(routes);
      const providerName = (id) => available.find((group) => group.id === id)?.name || id;
      const modelName = (route) => available.find((group) => group.id === route.provider)
        ?.models.find((model) => model.id === route.model)?.name || route.model;
      const reload = () => void load(new AbortController().signal);
      const iconButton = (label, icon, onClick, disabled, danger = false) => h(Button, {
        variant: 'ghost', size: 'sm', className: danger ? 'dsh-fallback-remove' : 'dsh-fallback-icon',
        'aria-label': label, title: label, icon: h(icon, { size: 14 }), disabled, onClick
      });

      return h('section', { className: 'dsh-fallback', 'aria-label': '备用模型' },
        h('header', null,
          h('h3', null, '备用模型'),
          h('p', { className: 'dsh-fallback-muted' }, '主模型在输出前失败时，按列表顺序尝试备用模型。')
        ),
        current?.primary?.provider && current.primary.model ? h('div', { className: 'dsh-fallback-primary' },
          h('span', null, '默认模型'),
          h('span', null, providerName(current.primary.provider) + ' · ' + modelName(current.primary))
        ) : null,
        loading ? h('p', { role: 'status', className: 'dsh-fallback-muted' }, '正在读取备用模型…') : null,
        routes.length > 0 ? h('ol', { className: 'dsh-fallback-rows' }, routes.map((route, i) => {
          const model = modelName(route);
          const detail = [providerName(route.provider), ...(model === route.model ? [] : [route.model]),
            ...(route.reasoning_effort ? [route.reasoning_effort] : [])].join(' · ');
          return h('li', { key: routeId(route), className: 'dsh-fallback-row' },
            h('div', { className: 'dsh-fallback-identity' },
              h('span', { className: 'dsh-fallback-name' }, model),
              h('span', { className: 'dsh-fallback-meta' }, detail)
            ),
            h('div', { className: 'dsh-fallback-actions' },
              routes.length > 1 ? iconButton('上移备用模型 ' + (i + 1), IconChevronUpOutlineRegular, () => move(i, -1), working || i === 0) : null,
              routes.length > 1 ? iconButton('下移备用模型 ' + (i + 1), IconChevronDownOutlineRegular, () => move(i, 1), working || i === routes.length - 1) : null,
              iconButton('移除备用模型 ' + (i + 1), IconTrashOutlineRegular, () => remove(i), working, true)
            )
          );
        })) : null,
        current && !picker ? h(Button, { className: 'dsh-fallback-add', variant: 'ghost',
          icon: h(IconPlusOutlineRegular, { size: 14 }), onClick: () => setPicker(true),
          disabled: working || groups.length === 0 || routes.length >= 32
        }, '添加备用模型') : null,
        picker ? h('div', { className: 'dsh-fallback-picker' },
          h('div', { className: 'dsh-fallback-picker-head' },
            h(Input, { type: 'search', placeholder: '搜索模型或提供商', 'aria-label': '搜索备用模型',
              value: filter, onChange: (event) => setFilter(event.target.value), autoFocus: true,
              icon: h(IconSearchOutlineRegular, { size: 16 })
            }),
            h(Button, { variant: 'outline', size: 'sm', onClick: hidePicker }, '关闭')
          ),
          h('div', { className: 'dsh-fallback-picker-list' }, filtered.length === 0
            ? h('p', { className: 'dsh-fallback-muted' }, '没有匹配的模型')
            : filtered.map((group) => h('div', { key: group.id },
              h('div', { className: 'dsh-fallback-meta dsh-fallback-group' }, group.name || group.id),
              group.models.map((model) => h(Button, { key: model.id, className: 'dsh-fallback-option',
                title: model.id, 'aria-label': (group.name || group.id) + ' · ' + (model.name || model.id),
                disabled: working, onClick: () => add(group.id, model.id)
              }, model.name || model.id))
            ))
          )
        ) : null,
        (dirty || status) ? h('div', { className: 'dsh-fallback-footer' },
          status ? h('p', { role: status.error ? 'alert' : 'status',
            className: status.error ? 'dsh-fallback-error' : 'dsh-fallback-success' }, status.text) : null,
          dirty || status?.error ? h('div', { className: 'dsh-fallback-save' },
            status?.stale || !current ? h(Button, { variant: 'outline', size: 'sm', onClick: reload, disabled: working }, '重新载入') : null,
            dirty ? h(Button, { variant: 'outline', size: 'sm', disabled: working, onClick() {
              setRoutes(current.routes);
              hidePicker();
              setStatus(null);
            } }, '取消') : null,
            dirty ? h(Button, { variant: 'primary', size: 'sm', onClick: save, disabled: working || status?.stale },
              saving ? '保存中…' : '保存备用顺序') : null
          ) : null
        ) : null
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.models.footer', () => ctx.slots.register({
          name: 'settings.models.footer', id: 'assistant-model-fallback', order: 100
        }, ModelFallbackSettings));
      }
    };
  },
  meta: () => ({ stylesheets: { 'fallback-settings.css': { text: () => `
    .dsh-fallback { display: grid; gap: 12px; padding-top: 10px; color: var(--dsw-alias-label-primary); }
    .dsh-fallback h3 { margin: 0; font-size: 16px; line-height: 24px; font-weight: 500; }
    .dsh-fallback-muted { margin: 0; font-size: 14px; line-height: 22px; color: var(--dsw-alias-label-tertiary); }
    .dsh-fallback-primary { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 8px;
      color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
    .dsh-fallback-primary > :first-child { color: var(--dsw-alias-label-tertiary); }
    .dsh-fallback-rows { display: grid; gap: 10px; list-style: none; margin: 0; padding: 0; }
    .dsh-fallback-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 10px;
      border: 0.5px solid var(--dsw-alias-settings-card-stroke); border-radius: var(--dsw-radius-xl);
      background: var(--dsw-alias-settings-card-fill); padding: 10px 14px; }
    .dsh-fallback-identity { display: grid; gap: 2px; min-width: 0; overflow-wrap: anywhere; }
    .dsh-fallback-name { font-size: 14px; line-height: 22px; font-weight: 500; }
    .dsh-fallback-meta { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
    .dsh-fallback-actions, .dsh-fallback-save { display: flex; gap: 4px; align-items: center; }
    .dsh-fallback .dsh-fallback-icon, .dsh-fallback .dsh-fallback-remove { padding-inline: 6px; min-width: 28px; }
    .dsh-fallback .dsh-fallback-remove:hover { color: var(--dsw-alias-state-error-primary); background: var(--dsw-alias-interactive-bg-hover-danger); }
    .dsh-fallback .dsh-fallback-add { justify-self: stretch; min-height: 44px;
      border: 1px dashed var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-xl); }
    .dsh-fallback-picker { display: grid; gap: 10px; padding: 14px 16px; min-width: 0;
      border-radius: var(--dsw-radius-xl); background: var(--dsw-alias-bg-module-platform); }
    .dsh-fallback-picker-head { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 8px; }
    .dsh-fallback-picker-list { max-height: 250px; overflow: auto; }
    .dsh-fallback-group { padding: 6px 8px 2px; }
    .dsh-fallback .dsh-fallback-option { display: block; width: 100%; height: auto; min-height: 32px;
      padding: 6px 8px; text-align: start; white-space: normal; overflow-wrap: anywhere; }
    .dsh-fallback-footer { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
    .dsh-fallback-save { gap: 8px; margin-inline-start: auto; }
    .dsh-fallback-error, .dsh-fallback-success { margin: 0; font-size: 12px; line-height: 18px; }
    .dsh-fallback-error { color: var(--dsw-alias-state-error-primary); }
    .dsh-fallback-success { color: var(--dsw-alias-state-success-primary); }
  ` } } })
});
