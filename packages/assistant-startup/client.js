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
    const allTabs = ['Agent 角色', '后台任务', '备用模型', '消息通道'];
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
            const linked = (initial.bindings ?? []).filter((row) => row.roleId === role.id);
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
                workspace ? h('dl', { key: 'workspace', className: 'assistant-task-card assistant-channel-details' },
                  h('dt', null, '生效工作区'), h('dd', null, workspace),
                  h('dt', null, '目录来源'), h('dd', null, saved.roles.find((item) => item.id === role.id)?.cwd
                    ? '角色设置' : '共享默认工作区'),
                  h('dt', null, '会话关联'), h('dd', null, linkStatus?.linked || linkStatus?.pending
                    ? '已关联 ' + linkStatus.linked + ' · 待关联 ' + linkStatus.pending : '暂无已登记会话'),
                  h('dt', null, '入口绑定'), h('dd', null, linked.length
                    ? linked.map(({ channel, account, chatId, threadId }) => [channel, account, chatId, threadId].filter(Boolean).join(' / ')).join('，')
                    : '暂无统一绑定')) : null,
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
            h('h4', { className: 'assistant-channel-heading' }, task.role, ' · ', h('code', null, task.id)),
            h('dl', { className: 'assistant-channel-details' },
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

    // 通道卡片只在真的配置了对应变量时出现：404 表示后端根本没有注册这个接口
    // （Telegram 缺 TELEGRAM_BOT_TOKEN、企业微信一个实例都没启用），此时整张卡片隐藏。
    function TelegramSettingsOverview({ onAbsent }) {
      const [data, setData] = useState(null);
      const [error, setError] = useState(null);
      const [absent, setAbsent] = useState(false);
      const [attempt, setAttempt] = useState(0);
      const [saving, setSaving] = useState(false);
      const [topicChat, setTopicChat] = useState('');
      const [topicName, setTopicName] = useState('');
      const topicRequest = useRef(crypto.randomUUID());
      const [feedback, setFeedback] = useState(null);
      const report = useRef(onAbsent);
      report.current = onAbsent;
      useEffect(() => {
        const controller = new AbortController();
        (async () => {
          const response = await fetch('/assistant-settings/telegram', { signal: controller.signal });
          if (response.status === 404) {
            if (!controller.signal.aborted) { setAbsent(true); report.current?.(true); }
            return;
          }
          if (!response.ok) throw new Error('暂时无法读取 Telegram 配置。');
          const overview = await response.json();
          if (!controller.signal.aborted) { setAbsent(false); report.current?.(false); setData(overview); }
        })().catch((failure) => { if (!controller.signal.aborted) setError(failure.message); });
        return () => controller.abort();
      }, [attempt]);
      if (absent) return null;

      /** @param {boolean|null} showThinking */
      async function changeThinking(showThinking) {
        setSaving(true);
        setFeedback(null);
        try {
          const response = await fetch('/assistant-settings/telegram', {
            method: 'PUT', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ revision: data.replyDisplay.revision, showThinking })
          });
          const updated = await response.json();
          if (!response.ok) {
            if (response.status === 409) setAttempt((value) => value + 1);
            throw new Error(updated.error ?? '无法保存回复展示');
          }
          setData(updated);
          setFeedback({ text: '已保存，从下一回合起生效。', error: false });
        } catch (failure) {
          setFeedback({ text: failure.message, error: true });
        } finally {
          setSaving(false);
        }
      }

      async function createTopic() {
        setSaving(true);
        setFeedback(null);
        try {
          const response = await fetch('/assistant-settings/telegram', { method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chatId: topicChat.trim(), name: topicName.trim(), requestId: topicRequest.current }) });
          const result = await response.json();
          if (!response.ok) throw new Error(result.error ?? '话题创建失败');
          const confirmed = result.message.startsWith('已创建话题');
          setFeedback({ text: result.message, error: !confirmed });
          if (confirmed) topicRequest.current = crypto.randomUUID();
          setAttempt((value) => value + 1);
        } catch (failure) { setFeedback({ text: failure.message, error: true }); }
        finally { setSaving(false); }
      }

      const streaming = { auto: '私聊原生草稿，群聊编辑消息', edit: '编辑消息', off: '关闭，仅发送终稿' };
      return h('div', { className: 'assistant-policy' },
        h('div', { className: 'assistant-policy-heading' },
          h('div', null, h('h3', null, 'Telegram'),
            h('p', { className: 'assistant-policy-note' }, '查看流式模式和话题路由，调整回复提示。'))),
        !data ? error
          ? h('div', { className: 'assistant-policy-placeholder', role: 'alert' },
            h('p', null, error),
            h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick() { setError(null); setAttempt(attempt + 1); } }, '重新载入'))
          : h('p', { className: 'assistant-policy-placeholder', role: 'status' }, '正在读取通道配置…')
          : h('div', { className: 'assistant-policy' },
            h('dl', { className: 'assistant-task-card assistant-channel-details' },
              h('dt', null, '传输'), h('dd', null, data.transport === 'http' ? 'Telegram Bot API' : '本地模拟'),
              h('dt', null, '流式输出'), h('dd', null, streaming[data.streaming])),
            h('div', { className: 'assistant-task-card' },
              h('div', { className: 'assistant-policy-actions' },
                h('label', { className: 'assistant-task-toggle' },
                  h('input', { type: 'checkbox', checked: data.replyDisplay.showThinking, disabled: saving,
                    onChange: (event) => void changeThinking(event.target.checked) }),
                  h('span', null, '显示思考与进度提示')),
                data.replyDisplay.override ? h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: saving,
                  onClick: () => void changeThinking(null) }, '恢复部署默认') : null),
              h('p', { className: 'assistant-policy-note' }, '关闭后只隐藏思考与工具进度提示，「正在输入」仍会显示。正文按上方的流式模式发送。'),
              feedback ? h('p', { role: feedback.error ? 'alert' : 'status',
                className: feedback.error ? 'assistant-policy-error' : 'assistant-policy-success' }, feedback.text) : null),
            data.topicManager ? h('details', { className: 'assistant-task-card' },
              h('summary', null, '私聊角色话题'),
              h('p', { className: 'assistant-policy-note' }, data.topicManager.hasTopics ? '已启用私聊话题。创建后可在下方的角色入口绑定中选择角色。' : '请在 BotFather 的 Threads Settings 启用私聊话题。'),
              field('已授权的私聊用户 ID', h('input', { value: topicChat, onChange: (event) => { setTopicChat(event.target.value); topicRequest.current = crypto.randomUUID(); } })),
              field('话题名称', h('input', { value: topicName, maxLength: 80, onChange: (event) => { setTopicName(event.target.value); topicRequest.current = crypto.randomUUID(); } })),
              h(Button, { disabled: saving || !data.topicManager.hasTopics || !topicChat.trim() || !topicName.trim(), onClick: () => void createTopic() }, '创建话题'),
              ...data.topicManager.created.map((topic) => h('p', { key: topic.chatId + '/' + topic.id, className: 'assistant-policy-note' }, topic.name + ' · ' + topic.chatId + ' / ' + topic.id))) : null,
            h('h4', { className: 'assistant-channel-heading' }, '话题路由'),
            data.topics.length === 0
              ? h('p', { className: 'assistant-policy-note' }, '未配置话题路由。')
              : h('ul', { className: 'assistant-role-list assistant-channel-topics' }, data.topics.map((topic) =>
                h('li', { key: topic.chatId + '/' + (topic.threadId ?? '1'), className: 'assistant-role-card' },
                  h('div', { className: 'assistant-role-summary' },
                    h('div', { className: 'assistant-role-title' },
                      h('h4', null, topic.name ?? (topic.threadId && topic.threadId !== '1' ? '话题 ' + topic.threadId : 'General')),
                      h('code', null, topic.chatId + ' / ' + (topic.threadId ?? '1')),
                      h('p', { className: 'assistant-policy-note' },
                        topic.role ? '角色 ' + topic.role : topic.preset ? '预设 ' + topic.preset : '使用默认角色')))))),
            h('p', { className: 'assistant-policy-note' }, '修改 DSH_TELEGRAM_STREAMING 或 Telegram settings.json 后重启服务。'))
      );
    }

    function WecomSettingsOverview({ onAbsent }) {
      const [data, setData] = useState(null);
      const [error, setError] = useState(null);
      const [absent, setAbsent] = useState(false);
      const [attempt, setAttempt] = useState(0);
      const [saving, setSaving] = useState('');
      const [feedback, setFeedback] = useState(null);
      const report = useRef(onAbsent);
      report.current = onAbsent;
      useEffect(() => {
        const controller = new AbortController();
        (async () => {
          const response = await fetch('/assistant-settings/wecom', { signal: controller.signal });
          if (response.status === 404) {
            // 一个企业微信实例都没启用：后端不注册路由，卡片整体隐藏。
            if (!controller.signal.aborted) { setAbsent(true); report.current?.(true); }
            return;
          }
          if (!response.ok) throw new Error('暂时无法读取企业微信状态。');
          const overview = await response.json();
          if (!controller.signal.aborted) { setAbsent(false); report.current?.(false); setData(overview); }
        })().catch((failure) => { if (!controller.signal.aborted) setError(failure.message); });
        return () => controller.abort();
      }, [attempt]);
      if (absent) return null;

      async function changeReply(entry, change) {
        setSaving(entry.instance);
        setFeedback(null);
        try {
          const response = await fetch('/assistant-settings/wecom', {
            method: 'PUT', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ instance: entry.instance, revision: entry.streaming.revision, ...change })
          });
          const updated = await response.json();
          if (!response.ok) {
            if (response.status === 409) setAttempt((value) => value + 1);
            throw new Error(updated.error ?? '无法保存回复展示');
          }
          setData(updated);
          setFeedback({ text: '已保存，从下一条消息起生效。', error: false });
        } catch (failure) {
          setFeedback({ text: failure.message, error: true });
        } finally {
          setSaving('');
        }
      }

      async function changeFormat(entry, msgFormat) {
        setSaving(entry.instance);
        setFeedback(null);
        try {
          const response = await fetch('/assistant-settings/wecom', {
            method: 'PUT', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ instance: entry.instance, revision: entry.msgFormat.revision, msgFormat })
          });
          const updated = await response.json();
          if (!response.ok) {
            if (response.status === 409) setAttempt((value) => value + 1);
            throw new Error(updated.error ?? '无法保存消息格式');
          }
          setData(updated);
          setFeedback({ text: '已保存，从下一条消息起生效。', error: false });
        } catch (failure) {
          setFeedback({ text: failure.message, error: true });
        } finally {
          setSaving('');
        }
      }

      const replyModes = { off: '仅终稿', status: '显示进度', stream: '流式正文' };
      const formatLabels = { text: '纯文本', markdown: 'Markdown 子集' };
      const modes = { simulated: '本地模拟', wecom: '企业微信应用回调', bot: '智能机器人长连接', bridge: '桥接进程' };
      const states = {
        starting: '正在启动', connected: '长连接已连接', disconnected: '长连接已断开',
        listening: '入站回调监听中', ready: '已就绪', error: '配置或启动失败', disabled: '已停用'
      };
      // 同进程可能有多个实例（wecom 回调 + bot-chat 长连接）：一次全列出来，
      // 只显示默认实例会让另一个实例的断线/失败在控制台里完全隐形。
      const list = Array.isArray(data?.instances) && data.instances.length > 0 ? data.instances : data ? [data] : [];
      const stateOf = (/** @type {any} */ entry) => {
        const health = entry?.health ?? {};
        return {
          ok: health.ok === true,
          label: (health.state === 'disabled' ? '' : health.ok ? '正常 · ' : '异常 · ') + (states[health.state] ?? health.state ?? '未知'),
          detail: typeof health.detail === 'string' ? health.detail : ''
        };
      };
      return h('div', { className: 'assistant-policy' },
        h('div', { className: 'assistant-policy-heading' },
          h('div', null, h('h3', null, '企业微信'),
            h('p', { className: 'assistant-policy-note' }, '查看各实例的连接，调整智能机器人的回复展示与自建应用的消息格式。')),
          data ? h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: saving !== '',
            onClick: () => setAttempt((value) => value + 1) }, '刷新状态') : null),
        feedback ? h('p', { role: feedback.error ? 'alert' : 'status',
          className: feedback.error ? 'assistant-policy-error' : 'assistant-policy-note' }, feedback.text) : null,
        !data ? error
          ? h('div', { className: 'assistant-policy-placeholder', role: 'alert' },
            h('p', null, error),
            h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick() { setError(null); setAttempt(attempt + 1); } }, '重新载入'))
          : h('p', { className: 'assistant-policy-placeholder', role: 'status' }, '正在读取通道状态…')
          : h('div', { className: 'assistant-policy' },
            ...list.map((/** @type {any} */ entry) => {
              const status = stateOf(entry);
              return h('div', { key: entry.instance, className: 'assistant-policy' },
                h('h4', { className: 'assistant-channel-heading' }, '实例 ' + entry.instance),
                h('dl', { className: 'assistant-task-card assistant-channel-details' },
                  h('dt', null, '模式'), h('dd', null, modes[entry.mode] ?? '未启用'),
                  entry.modeSource ? h('dt', null, '模式来源') : null,
                  entry.modeSource ? h('dd', null, h('code', null, entry.modeSource)) : null,
                  h('dt', null, '账号'), h('dd', null, entry.account),
                  h('dt', null, '白名单成员'), h('dd', null, String(entry.allowedUserCount) + ' 人'),
                  h('dt', null, '连接状态'), h('dd', null, status.label),
                  h('dt', null, '回复展示'), h('dd', null, replyModes[entry.streaming?.mode] ?? '仅终稿'),
                  entry.streaming?.source ? h('dt', null, '展示来源') : null,
                  entry.streaming?.source ? h('dd', null, entry.streaming.source) : null,
                  entry.msgFormat ? h('dt', null, '消息格式') : null,
                  entry.msgFormat ? h('dd', null, (formatLabels[entry.msgFormat.value] ?? entry.msgFormat.value)
                    + (entry.msgFormat.source ? ' · ' + entry.msgFormat.source : '')) : null),
                status.detail ? h('p', { className: 'assistant-policy-note' }, status.detail) : null,
                ...((entry.notes ?? []).map((note) => h('p', { key: note, className: 'assistant-policy-note' }, note))),
                entry.streaming?.supported ? h('div', { className: 'assistant-task-card' },
                  h('div', { className: 'assistant-policy-actions' },
                    field('调整回复展示 · ' + entry.instance, h('select', {
                      value: entry.streaming.mode, disabled: saving !== '',
                      onChange: (event) => void changeReply(entry, { mode: event.target.value })
                    }, ...Object.entries(replyModes).map(([key, label]) => h('option', { key, value: key }, label)))),
                    entry.streaming.override || entry.streaming.thinkingOverride
                      ? h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: saving !== '',
                        onClick: () => void changeReply(entry, { mode: null, showThinking: null }) }, '恢复部署默认') : null),
                  h('label', { className: 'assistant-task-toggle' },
                    h('input', { type: 'checkbox', checked: entry.streaming.showThinking, disabled: saving !== '',
                      onChange: (event) => void changeReply(entry, { showThinking: event.target.checked }) }),
                    h('span', null, '显示思考与进度提示')),
                  h('p', { className: 'assistant-policy-note' }, '关闭后等待正文。模型推理强度在 DeepSeek Harness 中设置。')) : null,
                entry.msgFormat?.supported ? h('div', { className: 'assistant-task-card' },
                  h('div', { className: 'assistant-policy-actions' },
                    field('出站消息格式 · ' + entry.instance, h('select', {
                      value: entry.msgFormat.value, disabled: saving !== '',
                      onChange: (event) => void changeFormat(entry, event.target.value)
                    }, ...Object.entries(formatLabels).map(([key, label]) => h('option', { key, value: key }, label)))),
                    entry.msgFormat.override
                      ? h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: saving !== '',
                        onClick: () => void changeFormat(entry, null) }, '恢复部署默认') : null),
                  h('p', { className: 'assistant-policy-note' },
                    'markdown 只支持企业微信的子集语法（标题、加粗、链接、列表），微信插件里看不到；默认 text 兼容插件。')) : null);
            }),
            h('p', { className: 'assistant-policy-note' }, '连接模式、凭据和端口通过部署配置重启生效。'))
      );
    }

    const entryFieldNames = { anchor: '引用原输入', typing: '正在输入', trigger: '群聊触发', reply: '正文回复', progress: '思考与进度提示', steps: '工作步骤详略',
      replies: '保留哪些回复', usage: '回合用量', input: '繁忙时发送' };
    const entryValueNames = { final: '仅最终', stream: '流式正文', status: '进度与终稿',
      first: '仅首段', legacy: '兼容原有触发', mention: '点名或回复机器人', on: '开启', off: '关闭', compact: '简洁', standard: '标准', detailed: '详细',
      all: '全部阶段回复', queue: '排队', steer: '插话' };

    function EntrySettings() {
      const [data, setData] = useState(null);
      const [selected, setSelected] = useState('');
      const [bindingKey, setBindingKey] = useState('');
      const [sessionId, setSessionId] = useState('');
      const [saving, setSaving] = useState(false);
      const [feedback, setFeedback] = useState(null);
      const path = '/assistant-settings/entries';
      useEffect(() => {
        const controller = new AbortController();
        fetch(path, { signal: controller.signal }).then(async (response) => {
          if (!response.ok) throw new Error('暂时无法读取入口设置。');
          const next = await response.json();
          if (!controller.signal.aborted) setData(next);
        }).catch((error) => {
          if (!controller.signal.aborted) setFeedback({ error: true, text: error.message });
        });
        return () => controller.abort();
      }, []);
      const current = data?.entries.find((entry) => entry.key === selected) ?? data?.entries[0];

      const binding = current?.bindings.find((item) => item.key === bindingKey) ?? current?.bindings[0];

      async function save(changes, attach = false) {
        setSaving(true);
        setFeedback(null);
        try {
          const body = attach ? { key: binding.key, previous: binding.sessionId, sessionId: sessionId.trim() } :
            { revision: current.revision, changes };
          const response = await fetch(path, { method: attach ? 'POST' : 'PUT', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ route: current.route, ...body }) });
          const next = await response.json();
          if (response.status === 409) {
            const fresh = await fetch(path);
            if (fresh.ok) setData(await fresh.json());
          }
          if (!response.ok) throw new Error(next.error ?? '保存入口设置失败。');
          setData(next);
          if (attach) setSessionId('');
          setFeedback({ error: false, text: attach ? '已接入该会话。' : '已保存，从下一条消息起生效。' });
        } catch (error) {
          setFeedback({ error: true, text: error.message });
        } finally {
          setSaving(false);
        }
      }

      return h('section', { className: 'assistant-policy' },
        h('div', { className: 'assistant-policy-heading' }, h('h3', null, '聊天与话题设置')),
        feedback ? h('p', { className: feedback.error ? 'assistant-policy-error' : 'assistant-policy-success',
          role: feedback.error ? 'alert' : 'status' }, feedback.text) : null,
        current === undefined ? h('p', { className: 'assistant-policy-note' }, data ? '暂无会话入口。' : '正在读取会话入口…') :
          h('div', { className: 'assistant-task-card' },
            field('当前入口', h('select', { value: current.key, disabled: saving, onChange: (event) => {
              setSelected(event.target.value);
              setBindingKey('');
              setSessionId('');
              setFeedback(null);
            } }, ...data.entries.map(({ key, route }) => h('option', { value: key, key },
              [route.channel, route.account, route.chatId, route.threadId && 'Topic ' + route.threadId].filter(Boolean).join(' / '))))),
            h('div', { className: 'assistant-role-fields' }, ...Object.entries(data.fields).filter(([name]) => current.route.channel === 'telegram' || !['typing', 'trigger', 'anchor'].includes(name)).map(([name, choices]) =>
              field(entryFieldNames[name] + ' · ' + current.source[name], h('select', {
                value: current.source[name] === '入口覆盖' ? current.policy[name] : '',
                disabled: saving || !data.writable, onChange: (event) => void save({ [name]: event.target.value || null })
              }, h('option', { value: '' }, '使用默认（' + (entryValueNames[current.policy[name]] ?? current.policy[name]) + '）'),
              ...(name === 'reply' ? current.supported : choices).map((value) =>
                h('option', { key: value, value }, name === 'trigger' && value === 'all' ? '授权成员直接对话' : name === 'anchor' && value === 'all' ? '每段引用' : entryValueNames[value] ?? value)))))),
            h('div', { className: 'assistant-policy-actions' },
              h('p', { className: 'assistant-policy-note' }, '实际正文模式 · ' + entryValueNames[current.effectiveReply]),
              Object.values(current.source).includes('入口覆盖') ? h(Button, { type: 'button', variant: 'outline', size: 'sm',
                disabled: saving || !data.writable, onClick: () => void save(null) }, '清除入口覆盖') : null),
            binding === undefined ? null : h('details', { className: 'assistant-role-card' },
              h('summary', { className: 'assistant-role-summary' }, '接入已有 Harness 会话'),
              h('div', { className: 'assistant-role-detail' },
                field('当前会话绑定', h('select', { value: binding.key, disabled: saving,
                  onChange: (event) => setBindingKey(event.target.value) },
                ...current.bindings.map((item) => h('option', { key: item.key, value: item.key },
                  [item.userId, item.sessionId].filter(Boolean).join(' / '))))),
                binding.memoryLabel ? h('p', { className: 'assistant-policy-note assistant-field-wide' }, '当前记忆范围 · ' + binding.memoryLabel) : null,
                field('目标会话 ID', h('input', { value: sessionId, disabled: saving,
                  onChange: (event) => setSessionId(event.target.value) })),
                h('p', { className: 'assistant-policy-note' }, '接入同一工作区内尚未绑定的空闲根会话。'),
                h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: saving || !sessionId.trim(),
                  onClick: () => void save(null, true) }, '接入会话')))));

    }

    // 消息通道页签：按"有没有配置"决定显示哪几张卡片，都不存在时给一句说明而不是留白。
    function ChannelSettingsPanel({ data, onSaved, placeholder }) {
      const [present, setPresent] = useState({ telegram: true, wecom: true });
      const mark = (/** @type {'telegram'|'wecom'} */ key) => (/** @type {boolean} */ absent) => {
        setPresent((current) => (current[key] === !absent ? current : { ...current, [key]: !absent }));
      };
      const anyPresent = present.telegram || present.wecom;
      return h('div', { className: 'assistant-policy' },
        h(TelegramSettingsOverview, { onAbsent: mark('telegram') }),
        h(WecomSettingsOverview, { onAbsent: mark('wecom') }),
        anyPresent ? h(EntrySettings) : null,
        data ? h(RoleBindingSettings, { initial: data, onSaved }) : placeholder,
        anyPresent
          ? null
          : h('p', { className: 'assistant-policy-note' },
            '尚未配置任何消息通道。在实例环境文件里设置 TELEGRAM_BOT_TOKEN 或 DSH_WECOM_MODE 后重启服务。'));
    }

    const bindingDraft = (data) => (data.bindings ?? []).map((row, index) => ({ ...row, key: String(index) }));
    const normalizeBindings = (rows) => rows.map(({ channel, account, chatId, threadId, roleId, mode }) => ({
      channel: channel.trim(), account: account.trim(), ...(chatId?.trim() ? { chatId: chatId.trim() } : {}),
      ...(channel.trim() === 'telegram' && threadId?.trim() ? { threadId: threadId.trim() } : {}), roleId, mode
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
              editor.change([...draft, { key: 'new:' + ++sequence.current, channel: 'telegram', account: 'default', roleId: 'default', mode: 'fixed' }])
            }, '新增绑定'))),
        h('fieldset', { className: 'assistant-role-list', disabled: working, 'aria-label': '角色入口绑定' },
          draft.length === 0 ? h('p', { className: 'assistant-policy-note' }, '暂无统一绑定，使用通道原有规则。') : null,
          draft.map((row) => {
            const update = (key, value) => editor.change(draft.map((item) => item.key === row.key ? { ...item, [key]: value } : item));
            const input = (key, placeholder, required = false) => h('input', { value: row[key] ?? '', placeholder, required,
              onChange: (event) => update(key, event.target.value) });
            const select = (key, choices) => h('select', { value: row[key], onChange: (event) => update(key, event.target.value) }, choices);
            const telegram = row.channel.trim() === 'telegram';
            const missing = !roles.some((role) => role.id === row.roleId);
            return h('article', { className: 'assistant-role-card', key: row.key },
              h('div', { className: 'assistant-role-summary' },
                h('h4', { className: 'assistant-channel-heading' }, row.channel || '新入口', row.chatId ? ' · ' + row.chatId : ' · 实例'),
                h(Button, { type: 'button', variant: 'ghost', size: 'sm',
                  'aria-label': '移除入口 ' + row.channel + ' ' + (row.chatId ?? '实例'),
                  onClick: () => editor.change(draft.filter((item) => item.key !== row.key)) }, '移除')),
              h('div', { className: 'assistant-role-detail' }, h('div', { className: 'assistant-role-fields' },
                field('通道实例', input('channel', 'telegram 或企微实例名', true)),
                field('账号', input('account', 'default', true)),
                field('聊天 ID', input('chatId', telegram ? '-1001234567890' : '留空时匹配整个实例', telegram)),
                telegram ? field('Topic ID', input('threadId', 'General 为 1', true)) : null,
                field('角色', select('roleId', [
                  missing ? choice(row.roleId, row.roleId + '（角色不存在）') : null,
                  ...roles.map((role) => choice(role.id, role.name ?? role.id))
                ])),
                field('模式', select('mode', [choice('fixed', '固定角色'), choice('default', '默认角色，允许切换')])))));
          })),
        h(PolicyActions, { editor, dirty }));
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
        h(ChannelSettingsPanel, { data, onSaved: setData, placeholder })
      ];

      const visible=panels.map((content,index)=>({content,label:allTabs[index],index})).filter(({index})=>
        (index!==1 || data?.capabilities?.tasks!==false) && (index!==3 || data?.capabilities?.channels!==false));
      const tabs=visible.map(({label})=>label);
      const selected=Math.min(active,tabs.length-1);
      return h('section', { className: 'assistant-settings', 'aria-labelledby': prefix + '-title' },
        h('header', { className: 'assistant-settings-heading' },
          h('h2', { id: prefix + '-title' }, '个人助手'),
          h('p', { className: 'assistant-policy-note' }, '管理当前 DSH Profile 的角色、任务、模型和通道。')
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
    .assistant-settings-tabs { display: flex; align-items: stretch; gap: 4px; padding: 4px; width: fit-content; max-width: 100%;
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
    .assistant-channel-details { grid-template-columns: max-content minmax(0, 1fr); gap: 8px 14px; font-size: 13px; }
    .assistant-channel-details dt { color: var(--dsw-alias-label-secondary); }
    .assistant-channel-details dd, .assistant-channel-heading { margin: 0; overflow-wrap: anywhere; }
    .assistant-channel-heading { font-size: 14px; font-weight: 600; }
    .assistant-channel-topics { list-style: none; }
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
