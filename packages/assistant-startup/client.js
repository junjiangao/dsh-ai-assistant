// DSH 的浏览器加载器接收惰性工厂，React 由宿主共享。
window.__ModuleLoader__.load({
  id: '@junjiangao/assistant-startup',
  factory(require) {
    const { cloneElement, createElement: h, useEffect, useId, useRef, useState } = require('react');
    const {
      Button, Input, IconPlusOutlineRegular, IconSearchOutlineRegular,
      IconChevronUpOutlineRegular, IconChevronDownOutlineRegular, IconTrashOutlineRegular
    } = require('@deepseek-ai/dsh-client-ui-primitives/client');
    const endpoint = '/assistant-settings/model-fallback';
    const agentEndpoint = '/assistant-settings/agent';
    const allTabs = ['Agent 角色', '后台任务', '备用模型', '入口绑定', '消息展示'];
    const durationUnits = [['分钟', 60000], ['秒', 1000], ['毫秒', 1]];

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

    async function requestAgentSettings(options) {
      const response = await fetch(agentEndpoint, options);
      const data = await response.json().catch(() => null);
      if (!response.ok || data === null) {
        throw Object.assign(new Error(data?.error ?? '暂时无法读取或保存个人助手配置'), { stale: response.status === 409 });
      }
      return data;
    }

    function useAgentDraft(initial, makeDraft, onSaved) {
      const [saved, setSaved] = useState(initial);
      const [draft, setDraft] = useState(() => makeDraft(initial));
      const [working, setWorking] = useState(false);
      const [status, setStatus] = useState(null);

      async function applyUpdate(update) {
        setWorking(true);
        setStatus(null);
        try {
          const data = update === undefined ? await requestAgentSettings() : await requestAgentSettings({
            method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(update)
          });
          const next = { ...saved, ...data };
          setSaved(next);
          setDraft(makeDraft(next));
          onSaved?.(next);
          if (update !== undefined) setStatus({ text: '已保存并生效' });
        } catch (error) {
          setStatus({ error: true, stale: error.stale === true, text: error.message });
        } finally {
          setWorking(false);
        }
      }

      function change(value) {
        setDraft(value);
        setStatus((previous) => previous?.stale ? previous : null);
      }

      return {
        saved, draft, working, status, change,
        reject: (text) => setStatus({ text, error: true }),
        reload: () => void applyUpdate(),
        save: (update) => void applyUpdate(update),
        reset() { setDraft(makeDraft(saved)); setStatus((previous) => previous?.stale ? previous : null); }
      };
    }

    function PolicyActions({ editor, dirty }) {
      const { status, working } = editor;
      return h('footer', { className: 'assistant-policy-actions' },
        status ? h('p', { role: status.error ? 'alert' : 'status',
          className: status.error ? 'assistant-policy-error' : 'assistant-policy-success' }, status.text)
          : h('p', { className: 'assistant-policy-note' }, dirty ? '有尚未保存的更改' : null),
        h('div', { className: 'assistant-policy-buttons' },
          status?.stale ? h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: editor.reload, disabled: working }, '重新载入') : null,
          dirty ? h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: editor.reset, disabled: working }, '取消更改') : null,
          h(Button, { type: 'submit', variant: 'primary', size: 'sm', disabled: !dirty || working || status?.stale },
            working ? '请稍候…' : '保存设置')
        )
      );
    }

    function SettingsField({ label, control, wide }) {
      const id = useId();
      return h('div', { className: wide ? 'assistant-field assistant-field-wide' : 'assistant-field' },
        h('label', { htmlFor: id }, label), cloneElement(control, { id }));
    }

    function field(label, control, wide = false) {
      return h(SettingsField, { label, control, wide });
    }

    function choice(value, label) {
      return h('option', { key: value, value }, label);
    }

    function RoleEditor({ role, presets, groups, onChange, idInvalid }) {
      const selected = role.model;
      const model = groups?.find((group) => group.id === selected?.provider)?.models.find((item) => item.id === selected?.model);
      const modelValue = selected ? routeId(selected) : '';
      const efforts = model?.efforts ?? [];
      const text = (key, options = {}) => h('input', { ...options, value: role[key] ?? '',
        onChange: (event) => onChange({ [key]: event.target.value }) });
      const preset = role.preset ?? '';
      return h('div', { className: 'assistant-role-fields' },
        field('角色 ID', text('id', { readOnly: role.locked, autoFocus: !role.locked, maxLength: 32,
          placeholder: 'researcher', 'aria-invalid': idInvalid || undefined })),
        field('显示名称', text('name', { maxLength: 60, placeholder: '例如：资料调研' })),
        field('职责说明', text('description', { maxLength: 240, placeholder: '概括这个角色负责的工作' }), true),
        field('人格指令', h('textarea', { rows: 5, maxLength: 12000, value: role.persona ?? '',
          placeholder: '描述角色的表达方式、工作步骤和交付格式',
          onChange: (event) => onChange({ persona: event.target.value }) }), true),
        field('工作目录', text('cwd', { placeholder: '自动分配角色工作区' })),
        field('DSH 预设', h('select', { value: preset, onChange: (event) => onChange({ preset: event.target.value }) },
          choice('', '沿用 DSH 预设'),
          preset && !presets?.some((item) => item.id === preset) ? choice(preset, preset + '（目录未列出）') : null,
          presets?.map(({ id, name }) => choice(id, name || id))
        )),
        field('预设策略', h('select', { value: preset && role.presetLocked ? 'locked' : 'default', disabled: !preset,
          onChange: (event) => onChange({ presetLocked: event.target.value === 'locked' }) },
          choice('default', '默认，允许会话指定'), choice('locked', '固定，不允许切换'))),
        ['chat', 'minimal'].includes(preset) ? h('p', { className: 'assistant-policy-note assistant-field-wide' },
          '该预设可能跳过 SOUL/SYSTEM、角色人格和自动记忆。需要这些能力时请选择 standard。') : null,
        field('初始模型', h('select', { value: modelValue, onChange(event) {
          const value = event.target.value;
          if (!value) return onChange({ model: undefined });
          const [provider, model] = JSON.parse(value);
          onChange({ model: { provider, model } });
        } },
        choice('', '沿用 DSH 模型'),
        selected && !model ? choice(modelValue, selected.provider + '/' + selected.model + '（目录未列出）') : null,
        groups?.map((group) => h('optgroup', { key: group.id, label: group.name || group.id },
          group.models.map((item) => choice(routeId({ provider: group.id, model: item.id }), item.name || item.id))))
        )),
        field('推理强度', h('select', { value: selected?.reasoningEffort ?? '', disabled: !selected,
          onChange(event) { onChange({ model: { ...selected, reasoningEffort: event.target.value || undefined } }); } },
          choice('', '使用模型默认值'),
          selected?.reasoningEffort && !efforts.some(({ id }) => id === selected.reasoningEffort)
            ? choice(selected.reasoningEffort, selected.reasoningEffort + '（目录未列出）') : null,
          efforts.map(({ id, name }) => choice(id, name || id))
        ))
      );
    }

    const roleDraft = (data) => data.roles.map((role) => ({ ...role, key: role.id, locked: true }));

    function normalizeRoles(roles) {
      return roles.map(({ id, name, description, persona, cwd, preset, presetLocked, model }) => ({
        id: id.trim(),
        ...Object.fromEntries(Object.entries({ name, description, persona, cwd, preset }).filter(([, value]) => value?.trim())),
        ...(preset && presetLocked ? { presetLocked: true } : {}),
        ...(model === undefined ? {} : { model })
      }));
    }

    function AgentRoleSettings({ initial, onSaved }) {
      const editor = useAgentDraft(initial, roleDraft, onSaved);
      const { saved, draft, working } = editor;
      const [expanded, setExpanded] = useState(null);
      const [invalid, setInvalid] = useState(null);
      const [creating, setCreating] = useState(null);
      const [sessionStatus, setSessionStatus] = useState(null);
      const editSequence = useRef(0);
      const prefix = useId();
      const dirty = JSON.stringify(normalizeRoles(draft)) !== JSON.stringify(normalizeRoles(saved.roles));

      async function createSession(roleId) {
        if (dirty || working || creating) return;
        setCreating(roleId);setSessionStatus(null);
        try {
          const response=await fetch(agentEndpoint+'/session',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({roleId})});
          const data=await response.json();
          if(!response.ok)throw new Error(data.error || '创建会话失败');
          setSessionStatus({text:'已创建角色会话 '+data.sessionId+'，可从会话列表打开。'});
        } catch(error) {setSessionStatus({error:true,text:error.message});}
        finally {setCreating(null);}
      }

      function addRole() {
        const key = 'new:' + ++editSequence.current;
        editor.change([...draft, { key, id: '', locked: false, preset: 'standard' }]);
        setExpanded(key);
        setInvalid(null);
      }

      function submit(event) {
        event.preventDefault();
        if (!dirty || working || editor.status?.stale) return;
        const roles = normalizeRoles(draft);
        const seen = new Set();
        const invalidIndex = roles.findIndex(({ id }) => {
          if (!/^[a-z][a-z0-9-]{0,31}$/u.test(id) || seen.has(id)) return true;
          seen.add(id);
          return false;
        });
        if (invalidIndex >= 0) {
          const key = draft[invalidIndex].key;
          setExpanded(key);
          setInvalid(key);
          editor.reject('角色 ID 须唯一，以小写字母开头，最多 32 个小写字母、数字或连字符。');
          return;
        }
        editor.save({ section: 'roles', revision: saved.roleRevision, roles });
      }

      return h('form', { className: 'assistant-policy', onSubmit: submit, noValidate: true },
        h('div', { className: 'assistant-policy-heading' },
          h('div', null, h('h3', null, '对话角色'),
            h('p', { className: 'assistant-policy-note' }, saved.enabled
              ? '角色设置用于新会话和新委派。'
              : '保存角色设置后可从聊天使用后台委派。')),
          h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: addRole, disabled: working,
            icon: h(IconPlusOutlineRegular, { size: 14 }) }, '新增角色')
        ),
        saved.presets === null || saved.groups === null
          ? h('p', { className: 'assistant-policy-note' }, '部分 DSH 目录暂不可用，仍可查看已配置的选项。') : null,
        h('fieldset', { className: 'assistant-role-list', disabled: working, 'aria-label': '角色列表' },
          draft.map((role, index) => {
            const open = expanded === role.key;
            const name = role.name || (role.id === 'default' ? '默认角色' : role.id) || '新角色';
            const detailId = prefix + '-role-' + index;
            const workspace = initial.workspaces?.[role.id];
            const linkStatus = initial.workspaceStatus?.[role.id];
            const linked = initial.capabilities?.channels === false ? null
              : (initial.bindings ?? []).filter(row => row.roleId === role.id);
            return h('article', { key: role.key, className: 'assistant-role-card' },
              h('div', { className: 'assistant-role-summary' },
                h('div', { className: 'assistant-role-title' },
                  h('h4', null, name),
                  role.id && role.locked ? h('code', null, role.id) : null,
                  role.description ? h('p', { className: 'assistant-policy-note' }, role.description) : null
                ),
                role.locked ? h(Button, {type:'button',variant:'outline',size:'sm',disabled:dirty || working || creating !== null,
                  onClick:()=>void createSession(role.id)}, creating===role.id ? '创建中…':'创建会话') : null,
                h(Button, { type: 'button', variant: 'ghost', size: 'sm', 'aria-label': (open ? '收起 ' : '编辑 ') + name,
                  'aria-expanded': open, 'aria-controls': detailId,
                  onClick: () => setExpanded(open ? null : role.key) }, open ? '收起' : '编辑')
              ),
              h('div', { id: detailId, hidden: !open, className: 'assistant-role-detail' }, open ? [
                h(RoleEditor, { role, presets: saved.presets, groups: saved.groups, idInvalid: invalid === role.key,
                  key: 'editor',
                  onChange(update) {
                    setInvalid(null);
                    editor.change(draft.map((item) => item.key === role.key ? { ...item, ...update } : item));
                  } }),
                workspace ? h('dl', { key: 'workspace', className: 'assistant-task-card assistant-task-details' },
                  h('dt', null, '生效工作区'), h('dd', null, workspace),
                  h('dt', null, '目录来源'), h('dd', null, saved.roles.find((item) => item.id === role.id)?.cwd
                    ? '角色设置' : '共享默认工作区'),
                  h('dt', null, '会话关联'), h('dd', null, linkStatus?.linked || linkStatus?.pending
                    ? '已关联 ' + linkStatus.linked + ' · 待关联 ' + linkStatus.pending : '暂无已登记会话'),
                  linked ? h('dt', null, '入口绑定') : null,
                  linked ? h('dd', null, linked.length ? linked.map(({channel,account,chatId,threadId,mode}) =>
                    [channel,account,chatId && '聊天 '+chatId,threadId && '话题 '+threadId,mode==='fixed' ? '固定角色' : '默认角色']
                      .filter(Boolean).join(' / ')).join('，') : '暂无绑定') : null) : null,
                role.key !== 'default' ? h(Button, { key: 'remove', type: 'button', variant: 'ghost', size: 'sm',
                  className: 'assistant-role-remove', onClick: () => editor.change(draft.filter((item) => item.key !== role.key)),
                  icon: h(IconTrashOutlineRegular, { size: 14 }) }, '移除角色') : null
              ] : null)
            );
          })
        ),
        sessionStatus ? h('p',{role:sessionStatus.error ? 'alert':'status',className:'assistant-policy-note'},sessionStatus.text) : null,
        h(PolicyActions, { editor, dirty })
      );
    }

    function taskDraft({ taskTimeoutMs }) {
      const duration = taskTimeoutMs || 1800000;
      const unit = durationUnits.find(([, value]) => duration % value === 0)[1];
      return { amount: String(duration / unit), unit, unlimited: taskTimeoutMs === 0 };
    }

    function AgentTaskSettings({ initial, onSaved }) {
      const editor = useAgentDraft(initial, taskDraft, onSaved);
      const { draft, saved, working } = editor;
      const value = draft.unlimited ? 0 : Number(draft.amount) * draft.unit;
      const dirty = value !== saved.taskTimeoutMs || (!draft.unlimited && !draft.amount);
      const valid = draft.unlimited || /^[0-9]+$/u.test(draft.amount) && value >= 1 && value <= 86400000;
      return h('form', { className: 'assistant-policy', onSubmit(event) {
        event.preventDefault();
        if (!dirty || working || editor.status?.stale) return;
        if (!valid) return editor.reject('请输入大于 0 且不超过 24 小时的执行期限。');
        editor.save({ section: 'tasks', revision: saved.taskRevision, taskTimeoutMs: value });
      }, noValidate: true },
      h('div', { className: 'assistant-policy-heading' },
        h('div', null, h('h3', null, '任务执行期限'),
          h('p', { className: 'assistant-policy-note' }, '从任务开始执行时计时。到期后向 DSH 请求停止。'))),
      h('fieldset', { className: 'assistant-task-card', disabled: working, 'aria-label': '任务执行期限' },
        h('label', { className: 'assistant-task-toggle' },
          h('input', { type: 'checkbox', checked: draft.unlimited,
            onChange: (event) => editor.change({ ...draft, unlimited: event.target.checked }) }),
          h('span', null, '不限制执行时间')),
        !draft.unlimited ? h('div', { className: 'assistant-task-duration' },
          field('时长', h('input', { type: 'number', inputMode: 'numeric', min: 1, step: 1, max: 86400000 / draft.unit,
            value: draft.amount, onChange: (event) => editor.change({ ...draft, amount: event.target.value }) })),
          field('单位', h('select', { value: draft.unit, onChange: (event) => editor.change({ ...draft, unit: Number(event.target.value) }) },
            durationUnits.map(([label, unit]) => choice(unit, label))))
        ) : null,
        h('p', { className: 'assistant-policy-note' }, '保存后，之后启动的任务使用新期限。')
      ),
      h(PolicyActions, { editor, dirty }),
      h('section', { className: 'assistant-policy' },
        h('div', { className: 'assistant-policy-heading' },
          h('h3', null, '最近任务'),
          h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: working || dirty, onClick: editor.reload }, '刷新状态')),
        (initial.taskRuns ?? []).length ? h('div', { className: 'assistant-role-list' },
          initial.taskRuns.map((task) => h('article', { className: 'assistant-task-card', key: task.id },
            h('h4', { className: 'assistant-task-heading' }, task.role, ' · ', h('code', null, task.id)),
            h('dl', { className: 'assistant-task-details' },
              h('dt', null, '发起入口'), h('dd', null, task.route),
              h('dt', null, '工作区'), h('dd', null, task.cwd ?? '沿用父会话目录'),
              h('dt', null, '执行'), h('dd', null, task.outcome?.execution ?? taskStates[task.state] ?? task.state),
              h('dt', null, '产物'), h('dd', null, task.outcome?.artifact ?? '待核对'),
              h('dt', null, '投递'), h('dd', null, task.outcome?.delivery ?? taskDelivery[task.delivery] ?? '待执行结果'),
              task.dependsOn?.length ? h('dt', null, '前置任务') : null,
              task.dependsOn?.length ? h('dd', null, task.dependsOn.join('、')) : null))))
          : h('p', { className: 'assistant-policy-note' }, '暂无后台任务。'))
      );
    }

    const taskStates = { queued: '排队', starting: '启动中', running: '执行中', cancelling: '取消中',
      completed: '正常结束', failed: '失败', cancelled: '已取消', 'timed-out': '超时', unknown: '待核对' };
    const taskDelivery = { readback: '原会话可回读', pending: '待投递', sending: '投递中', sent: '已投递', unknown: '待核对' };

    const bindingDraft = (data) => (data.bindings ?? []).map((row, index) => ({ ...row, key: String(index) }));
    const normalizeBindings = (rows) => rows.map(({ channel, account, chatId, threadId, roleId, mode }) => ({
      channel: channel.trim(), account: account.trim(), ...(chatId?.trim() ? { chatId: chatId.trim() } : {}),
      ...(threadId?.trim() ? { threadId: threadId.trim() } : {}), roleId, mode
    }));

    function RoleBindingSettings({ initial, onSaved }) {
      const editor = useAgentDraft(initial, bindingDraft, onSaved);
      const { saved, draft, working } = editor;
      const sequence = useRef(0);
      const bindings = normalizeBindings(draft);
      const roles = initial.roles ?? [];
      const dirty = JSON.stringify(bindings) !== JSON.stringify(normalizeBindings(saved.bindings ?? []));
      const save = (value) => editor.save({ section: 'bindings', revision: saved.bindingRevision, bindings: value });

      return h('form', { className: 'assistant-policy', onSubmit(event) {
        event.preventDefault();
        if (dirty && !working && !editor.status?.stale) save(bindings);
      } },
        h('div', { className: 'assistant-policy-heading' },
          h('div', null, h('h3', null, '角色入口绑定'),
            h('p', { className: 'assistant-policy-note' }, saved.bindingOverrides ? '当前使用 Web 设置。' : '当前使用 Profile 默认配置。')),
          h('div', { className: 'assistant-policy-buttons' },
            saved.bindingOverrides ? h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: working || dirty || editor.status?.stale,
              onClick: () => save(null) }, '恢复 Profile 配置') : null,
            h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: working, onClick: () =>
              editor.change([...draft, { key: 'new:' + ++sequence.current, channel: 'telegram', account: '', roleId: 'default', mode: 'fixed' }])
            }, '新增绑定'))),
        h('fieldset', { className: 'assistant-role-list', disabled: working, 'aria-label': '角色入口绑定' },
          draft.length === 0 ? h('p', { className: 'assistant-policy-note' }, '暂无绑定，使用默认角色。') : null,
          draft.map((row) => {
            const update = (key, value) => editor.change(draft.map((item) => item.key === row.key ? { ...item, [key]: value } : item));
            const input = (key, placeholder, required = false) => h('input', { value: row[key] ?? '', placeholder, required,
              onChange: (event) => update(key, event.target.value) });
            const select = (key, choices) => h('select', { value: row[key], onChange: (event) => update(key, event.target.value) }, choices);
            const missing = !roles.some((role) => role.id === row.roleId);
            return h('article', { className: 'assistant-role-card', key: row.key },
              h('div', { className: 'assistant-role-summary' },
                h('h4', { className: 'assistant-channel-heading' }, row.channel || '新入口', row.chatId ? ' · ' + row.chatId : ' · 实例'),
                h(Button, { type: 'button', variant: 'ghost', size: 'sm',
                  'aria-label': '移除入口 ' + row.channel + ' ' + (row.chatId ?? '实例'),
                  onClick: () => editor.change(draft.filter((item) => item.key !== row.key)) }, '移除')),
              h('div', { className: 'assistant-role-detail' }, h('div', { className: 'assistant-role-fields' },
                field('连接器平台', input('channel', 'telegram、wecom 等', true)),
                field('机器人 App ID', input('account', 'DSH IM 连接器的 App ID', true)),
                field('聊天 ID', input('chatId', '留空时匹配整个机器人')),
                field('话题 / 线程 ID', input('threadId', '留空时匹配整个聊天')),
                field('角色', select('roleId', [
                  missing ? choice(row.roleId, row.roleId + '（角色不存在）') : null,
                  ...roles.map((role) => choice(role.id, role.name ?? role.id))
                ])),
                field('模式', select('mode', [choice('fixed', '固定角色'), choice('default', '默认角色，允许切换')])))));
          })),
        h(PolicyActions, { editor, dirty }));
    }

    const entryNames = {reply:'正文回复',progress:'进度提示',typing:'正在输入',anchor:'引用原输入',
      steps:'步骤详略',replies:'保留的回复',usage:'本轮用量',input:'繁忙时发送'};
    const entryValues = {final:'仅终稿',status:'进度与终稿',stream:'流式正文',on:'开启',off:'关闭',
      first:'仅首段',compact:'简洁',standard:'标准',detailed:'详细',queue:'排队',steer:'插话',inject:'仅注入'};
    const entryLabel = (field,value) => value === 'all' ? (field === 'anchor' ? '每段引用' : '全部阶段回复')
      : entryValues[value] ?? value;

    function TelegramTopics() {
      const [entries,setEntries] = useState(null);
      const [selected,setSelected] = useState('');
      const [name,setName] = useState('');
      const [working,setWorking] = useState(false);
      const [status,setStatus] = useState(null);
      const requestId = useRef(null);
      const current = entries?.find(row=>row.id===selected);
      const endpoint = '/assistant-settings/telegram-topics';

      async function load() {
        setWorking(true);
        setStatus(null);
        try {
          const response = await fetch(endpoint);
          const data = await response.json().catch(()=>null);
          if (!response.ok || !Array.isArray(data?.entries)) {
            throw Error(data?.error ?? (response.status===404 ? '尚未加载 Telegram 连接器。' : '暂时无法读取话题。'));
          }
          setEntries(data.entries);
          if (!data.entries.some(row=>row.id===selected)) setSelected('');
        } catch (error) {
          setEntries(null);
          setStatus({error:true,text:error.message});
        } finally { setWorking(false); }
      }

      async function create() {
        setWorking(true);
        setStatus(null);
        try {
          requestId.current ??= crypto.randomUUID();
          const response = await fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json'},
            body:JSON.stringify({id:selected,name:name.trim(),requestId:requestId.current})});
          const data = await response.json().catch(()=>null);
          if (!response.ok || !Array.isArray(data?.topics)) {
            setEntries(null);
            setStatus({error:true,text:data?.error ?? '结果未确认，请先检查 Telegram 话题列表。'});
            return;
          }
          setEntries(entries.map(row=>row.id===selected ? {...row,topics:data.topics} : row));
          setStatus({error:!data.confirmed,text:data.message});
          if (data.confirmed) { requestId.current=null; setName(''); }
        } catch {
          setEntries(null);
          setStatus({error:true,text:'结果未确认，请核对 Telegram 话题列表并刷新。'});
        } finally { setWorking(false); }
      }

      return h('details',{className:'assistant-task-card',onToggle:event=>{
        if (event.currentTarget.open && !entries && !working) void load();
      }},
        h('summary',null,'Telegram 私聊话题'),
        h('div',{className:'assistant-policy-actions'},
          h('p',{className:'assistant-policy-note'},'仅列出当前可写的机器人私聊和本助手记录过的话题。'),
          h(Button,{type:'button',size:'sm',variant:'outline',disabled:working,onClick:()=>void load()},'刷新话题')),
        status ? h('p',{role:status.error?'alert':'status',className:status.error?'assistant-policy-error':'assistant-policy-success'},status.text) : null,
        entries?.length ? field('选择机器人和私聊',h('select',{value:selected,disabled:working,onChange:event=>{
          setSelected(event.target.value);setStatus(null);setName('');requestId.current=null;
        }},choice('','请选择私聊'),...entries.map(row=>choice(row.id,row.bot+' / '+row.chatId))))
          : entries ? h('p',{className:'assistant-policy-note'},'暂无入口。请先在已启用的 Telegram 机器人私聊中发送消息。') : null,
        current ? h('div',{className:'assistant-policy'},
          h('p',{className:'assistant-policy-note'},current.hasTopics===null ? '暂时无法确认话题能力，请刷新。'
            : current.hasTopics ? '已启用。创建后可在「入口绑定」中按机器人 App ID、聊天 ID 和话题 ID 指定角色。'
              : '请在 BotFather 的 Threads Settings 启用私聊话题后刷新。'),
          field('话题名称',h('input',{value:name,maxLength:80,disabled:working || !current.hasTopics,onChange:event=>{
            setName(event.target.value);setStatus(null);requestId.current=null;
          }})),
          h(Button,{type:'button',size:'sm',disabled:working || !current.hasTopics || !name.trim(),
            onClick:()=>void create()},'创建话题'),
          ...current.topics.map(({id,name},i)=>h('p',{className:'assistant-policy-note',key:i},
            name+' · '+(id==='pending' ? '待核对' : '话题 ID '+id)))) : null);
    }

    function AdoptRoot({entry}) {
      const [lanes,setLanes]=useState(null);
      const [lane,setLane]=useState('');
      const [target,setTarget]=useState('');
      const [confirmed,setConfirmed]=useState(false);
      const [working,setWorking]=useState(false);
      const [status,setStatus]=useState(null);
      const selected=lanes?.find(row=>row.id===lane);
      const address=[entry.bot,entry.chatId,entry.threadId ? '话题 '+entry.threadId : '主聊天'].join(' / ');

      async function submit(save) {
        setWorking(true);
        setStatus(null);
        setConfirmed(false);
        try {
          const response=await fetch('/assistant-settings/entries',{method:'POST',headers:{'Content-Type':'application/json'},
            body:JSON.stringify({id:entry.id,revision:entry.revision,...(save ? {lane,target:target.trim(),confirmed:selected.group?'group':true} : {})})});
          const data=await response.json().catch(()=>null);
          if (!response.ok || (save ? data?.sessionId!==target.trim() : !Array.isArray(data?.lanes)))
            throw Error(data?.error ?? '未确认接入，请刷新并核对会话。');
          setLane('');
          setLanes(save ? null : data.lanes);
          if (save) {
            setTarget('');
            setStatus({text:'已接入原会话 '+data.sessionId+'。下一条消息将在此会话继续。'});
          }
        } catch (error) {
          setLanes(null);
          setStatus({error:true,text:error.message});
        } finally { setWorking(false); }
      }
      return h('details',{className:'assistant-task-card',onToggle:event=>{
        if (event.currentTarget.open && !working) void submit(false);
      }},
        h('summary',null,'接入已有 Harness 根会话'),
        h('p',{className:'assistant-policy-note'},'目标入口：'+address+'。选择同一工作区、角色和预设的空闲 Web 会话。原会话的历史、DSH 权限及已记住的审批会继续生效，请先核对。'),
        status ? h('p',{role:status.error?'alert':'status',className:status.error?'assistant-policy-error':'assistant-policy-success'},status.text) : null,
        lanes?.length ? field('选择发送者、角色和当前会话',h('select',{value:lane,disabled:working,onChange:event=>{
          setLane(event.target.value);setTarget('');setConfirmed(false);
        }},choice('','请选择'),...lanes.map(row=>choice(row.id,[row.sender,row.role,row.previous].join(' / ')))))
          : lanes ? h('p',{className:'assistant-policy-note'},'暂无可接入的空闲入口。请检查连接和未完成工作。') : null,
        selected ? field('Web 根会话 ID',h('input',{value:target,disabled:working,maxLength:128,onChange:event=>{
          setTarget(event.target.value);setConfirmed(false);
        }})) : null,
        selected && target.trim() ? h('label',{className:'assistant-task-toggle'},
          h('input',{type:'checkbox',checked:confirmed,disabled:working,onChange:event=>setConfirmed(event.target.checked)}),
          '确认让 '+selected.sender+' 在 '+address+' 使用该会话上下文。'+(selected.group ? '回复对群内成员可见。' : '')) : null,
        h('div',{className:'assistant-policy-actions'},
          h(Button,{type:'button',size:'sm',variant:'outline',disabled:working,onClick:()=>void submit(false)},'刷新会话入口'),
          h(Button,{type:'button',size:'sm',disabled:working || !selected || !target.trim() || !confirmed,
            onClick:()=>void submit(true)},'接入原会话')));
    }

    function EntrySettings() {
      const [data,setData] = useState(null);
      const [selected,setSelected] = useState('');
      const [working,setWorking] = useState(false);
      const [status,setStatus] = useState(null);
      const current = data?.entries.find(entry => entry.id === selected) ?? data?.entries[0];

      async function request(changes,signal) {
        setWorking(true);
        setStatus(null);
        try {
          const response = await fetch('/assistant-settings/entries', changes === undefined ? {signal} : {
            method:'PUT', headers:{'Content-Type':'application/json'},
            body:JSON.stringify({id:current.id,revision:current.revision,changes})
          });
          const result = await response.json().catch(() => null);
          if (!response.ok || !Array.isArray(result?.entries)) throw new Error(result?.error ?? '暂时无法确认消息展示设置。');
          if (signal?.aborted) return;
          setData(result);
          if (changes !== undefined) setStatus({text:'已保存，从下一条消息起生效。'});
        } catch (error) {
          if (!signal?.aborted) setStatus({error:true,text:error.message});
        } finally {
          if (!signal?.aborted) setWorking(false);
        }
      }

      useEffect(() => {
        const controller = new AbortController();
        void request(undefined,controller.signal);
        return () => controller.abort();
      }, []);

      const disabled = working || !!status?.error;
      return h('section',{className:'assistant-policy'},
        h('div',{className:'assistant-policy-heading'},
          h('h3',null,'聊天与话题设置'),
          h(Button,{type:'button',size:'sm',variant:'outline',disabled:working,onClick:()=>void request()},'重新载入')),
        h('p',{className:'assistant-policy-note'},'修改后立即保存，与 /display 和 /input 共用。设置作用于此机器人、聊天和话题内的所有角色与成员。'),
        status ? h('p',{className:status.error ? 'assistant-policy-error' : 'assistant-policy-success',
          role:status.error ? 'alert' : 'status'},status.text) : null,
        current ? h('div',{className:'assistant-task-card'},
          field('选择消息入口',h('select',{value:current.id,disabled,onChange:event=>{
            setSelected(event.target.value);setStatus(null);
          }},...data.entries.map(row=>choice(row.id,[row.bot,row.chatId,row.threadId ? '话题 '+row.threadId : '主聊天'].join(' / '))))),
          h('div',{className:'assistant-role-fields'},...current.controls.map(({field:name,values,fallback,override})=>
            h(SettingsField,{key:name,label:entryNames[name],control:h('select',{value:override ?? '',disabled,
              onChange:event=>void request({[name]:event.target.value || null})},
              choice('','使用默认（'+entryLabel(name,fallback)+'）'),
              override && !values.includes(override) ? h('option',{disabled:true,value:override},'当前不可用：'+entryLabel(name,override)) : null,
              ...values.map(value=>choice(value,entryLabel(name,value))))}))),
          h('div',{className:'assistant-policy-actions'},
            h('p',{className:'assistant-policy-note'},current.controls.length===1 ? '此入口未启用可写的助手终稿，仅可设置输入方式。'
              : current.preview ? '进度和流式正文取决于平台及本次回复能力。仅保留终稿时，正文等待回合完成。' : '此入口不支持流式正文或步骤预览。'),
            current.controls.some(item=>item.override!==null) ? h(Button,{type:'button',variant:'outline',size:'sm',
              disabled,onClick:()=>void request(null)},'恢复本页默认值') : null))
          : !status ? h('p',{className:'assistant-policy-note',role:'status'},data ? '暂无可用入口。请先在已配置的机器人中发送消息。' : '正在读取入口…') : null,
        data?.canAdopt && current && !disabled ? h(AdoptRoot,{key:current.id+current.revision,entry:current}) : null,
        h(TelegramTopics));
    }

    function PersonalAssistantSettings() {
      const [active, setActive] = useState(0);
      const [data, setData] = useState(null);
      const [error, setError] = useState(null);
      const [attempt, setAttempt] = useState(0);
      const prefix = useId();
      const buttons = useRef([]);

      useEffect(() => {
        const controller = new AbortController();
        requestAgentSettings({ signal: controller.signal }).then(setData, (failure) => {
          if (!controller.signal.aborted) setError(failure.message);
        });
        return () => controller.abort();
      }, [attempt]);

      function navigate(event, index) {
        let next;
        if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
        else if (event.key === 'ArrowLeft') next = (index + tabs.length - 1) % tabs.length;
        else if (event.key === 'Home') next = 0;
        else if (event.key === 'End') next = tabs.length - 1;
        if (next === undefined) return;
        event.preventDefault();
        setActive(next);
        buttons.current[next]?.focus();
      }

      const placeholder = data ? null : error
        ? h('div', { className: 'assistant-policy-placeholder', role: 'alert' },
          h('p', null, error),
          h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick() { setError(null); setAttempt(attempt + 1); } }, '重新载入'))
        : h('p', { className: 'assistant-policy-placeholder', role: 'status' }, '正在读取配置…');
      const panels = [
        data ? h(AgentRoleSettings, { initial: data, onSaved: setData }) : placeholder,
        data ? h(AgentTaskSettings, { initial: data, onSaved: setData }) : placeholder,
        h(ModelFallbackSettings),
        data ? h(RoleBindingSettings, { initial: data, onSaved: setData }) : placeholder,
        data ? h(EntrySettings) : placeholder
      ];

      const visible=panels.map((content,index)=>({content,label:allTabs[index],index})).filter(({index})=>
        (index !== 1 || data?.capabilities?.tasks !== false) && (index < 3 || data?.capabilities?.channels !== false));
      const tabs=visible.map(({label})=>label);
      const selected=Math.min(active,tabs.length-1);
      return h('section', { className: 'assistant-settings', 'aria-labelledby': prefix + '-title' },
        h('header', { className: 'assistant-settings-heading' },
          h('h2', { id: prefix + '-title' }, '个人助手'),
          h('p', { className: 'assistant-policy-note' }, '管理角色、任务、模型与消息入口。机器人账号和准入规则请在 DSH 的 IM 连接器中设置。')
        ),
        h('div', { className: 'assistant-settings-tabs', role: 'tablist', 'aria-label': '个人助手设置' },
          tabs.map((label, index) => h('button', { key: label, type: 'button', role: 'tab',
            id: prefix + '-tab-' + index, 'aria-controls': prefix + '-panel-' + index,
            'aria-selected': selected === index, tabIndex: selected === index ? 0 : -1,
            ref: (element) => { buttons.current[index] = element; },
            onClick: () => setActive(index), onKeyDown: (event) => navigate(event, index) }, label))),
        visible.map(({content}, index) => h('section', { key: tabs[index], role: 'tabpanel',
          id: prefix + '-panel-' + index, 'aria-labelledby': prefix + '-tab-' + index,
          hidden: selected !== index, tabIndex: 0 }, content))
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: 'personal-assistant', order: 35, label: () => '个人助手'
        }, PersonalAssistantSettings));
      }
    };
  },
  meta: () => ({ stylesheets: { 'assistant-settings.css': { text: () => `
    .assistant-settings { display: grid; gap: 20px; min-width: 0; color: var(--dsw-alias-label-primary);
      container: assistant-settings / inline-size; }
    .assistant-settings [hidden] { display: none !important; }
    .assistant-settings-heading { display: grid; gap: 5px; }
    .assistant-settings-heading h2 { margin: 0; font-size: 24px; line-height: 32px; font-weight: 650; letter-spacing: -.025em; }
    .assistant-policy-note { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 20px; overflow-wrap: anywhere; }
    .assistant-settings-tabs { display: flex; flex-wrap: wrap; align-items: stretch; gap: 4px; padding: 4px; width: fit-content; max-width: 100%;
      border: 1px solid var(--dsw-alias-settings-card-stroke); border-radius: 12px; background: var(--dsw-alias-bg-module-platform); }
    .assistant-settings-tabs button { padding: 0 15px; min-height: 36px; flex: 1 0 auto; border: 1px solid transparent;
      border-radius: 8px; background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer;
      font: inherit; font-size: 13px; line-height: 18px; white-space: nowrap; }
    .assistant-settings-tabs button:hover { background: var(--dsw-alias-interactive-bg-hover); }
    .assistant-settings-tabs button[aria-selected=true] { border-color: var(--dsw-alias-settings-card-stroke);
      background: var(--dsw-alias-settings-card-fill); color: var(--dsw-alias-label-primary); font-weight: 650;
      box-shadow: 0 1px 2px rgb(0 0 0 / 10%); }
    .assistant-settings :is([role=tab], [role=tabpanel], input, select):focus-visible {
      outline: 2px solid var(--dsw-alias-state-business-primary, var(--dsw-alias-brand-primary)); outline-offset: 2px; }
    .assistant-settings [role=tabpanel] { min-width: 0; border-radius: 8px; }
    .assistant-policy { display: grid; gap: 14px; margin: 0; min-width: 0; }
    .assistant-policy-heading { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; }
    .assistant-policy-heading h3 { margin: 0 0 4px; font-size: 16px; line-height: 24px; font-weight: 600; }
    .assistant-role-list, .assistant-task-card { min-width: 0; margin: 0; padding: 0; border: 0; display: grid; gap: 10px; }
    .assistant-role-card, .assistant-task-card { border: 1px solid var(--dsw-alias-settings-card-stroke);
      border-radius: var(--dsw-radius-xl, 14px); background: var(--dsw-alias-settings-card-fill); }
    .assistant-role-summary { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 12px 14px; }
    .assistant-role-title { min-width: 0; display: flex; align-items: baseline; flex-wrap: wrap; gap: 3px 8px; overflow-wrap: anywhere; }
    .assistant-role-title h4 { font-size: 14px; line-height: 22px; font-weight: 600; margin: 0; }
    .assistant-role-title p { flex-basis: 100%; }
    .assistant-role-title code { font-size: 11px; color: var(--dsw-alias-label-secondary);
      background: var(--dsw-alias-bg-module-platform); border-radius: 4px; padding: 0 5px; }
    .assistant-role-detail { border-top: 1px solid var(--dsw-alias-settings-card-stroke); padding: 14px; display: grid; gap: 12px; }
    .assistant-role-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
    .assistant-field { display: grid; gap: 5px; min-width: 0; color: var(--dsw-alias-label-secondary);
      font-size: 12px; line-height: 18px; font-weight: 500; }
    .assistant-field-wide { grid-column: 1 / -1; }
    .assistant-field :is(input, select, textarea) { box-sizing: border-box; min-width: 0; width: 100%; min-height: 36px; padding: 6px 9px;
      border: 1px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-md, 8px);
      background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; }
    .assistant-field textarea { font: inherit; line-height: 1.55; resize: vertical; }
    .assistant-field select { text-overflow: ellipsis; }
    .assistant-field input::placeholder { color: var(--dsw-alias-label-tertiary); }
    .assistant-field :is(input[readonly], select:disabled) { color: var(--dsw-alias-label-secondary); }
    .assistant-field input[aria-invalid=true] { border-color: var(--dsw-alias-state-error-primary); }
    .assistant-settings .assistant-role-remove { justify-self: start; color: var(--dsw-alias-state-error-primary); }
    .assistant-task-card { padding: 14px; gap: 14px; }
    .assistant-task-details { grid-template-columns: max-content minmax(0, 1fr); gap: 8px 14px; font-size: 13px; }
    .assistant-task-details dt { color: var(--dsw-alias-label-secondary); }
    .assistant-task-details dd, .assistant-task-heading { margin: 0; overflow-wrap: anywhere; }
    .assistant-task-heading { font-size: 14px; font-weight: 600; }
    .assistant-task-toggle { display: flex; align-items: center; gap: 8px; font-size: 14px; width: fit-content; }
    .assistant-task-toggle input { margin: 0; inline-size: 16px; block-size: 16px; accent-color: var(--dsw-alias-brand-primary); }
    .assistant-task-duration { display: grid; grid-template-columns: minmax(70px, 120px) minmax(90px, 120px); gap: 10px; }
    .assistant-policy-actions { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px 12px; }
    .assistant-policy-buttons { display: flex; flex-wrap: wrap; gap: 8px; margin-inline-start: auto; }
    .assistant-policy-error, .assistant-policy-success { margin: 0; line-height: 20px; font-size: 13px; max-width: 100%; overflow-wrap: anywhere; }
    .assistant-policy-error { color: var(--dsw-alias-state-error-primary); }
    .assistant-policy-success { color: var(--dsw-alias-state-success-primary); }
    .assistant-policy-placeholder { display: grid; gap: 8px; justify-items: start; margin: 0;
      padding: 14px 0; color: var(--dsw-alias-label-secondary); font-size: 13px; }
    .assistant-policy-placeholder p { margin: 0; }
    @container assistant-settings (max-width: 420px) {
      .assistant-settings-tabs { width: 100%; box-sizing: border-box; }
      .assistant-settings-tabs button { min-width: 0; padding-inline: 4px; flex: 1 1 0; font-size: 12px; }
      .assistant-role-fields { grid-template-columns: minmax(0, 1fr); }
      .assistant-policy-buttons { max-width: 100%; }
    }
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
