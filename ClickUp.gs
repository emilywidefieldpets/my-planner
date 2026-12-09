/**
 * ClickUp as the planner's task store.
 * Tasks live in ClickUp; routines, calendars and plan suggestions stay in the "My Planner data" Sheet.
 * Your ClickUp key is kept in Project Settings → Script Properties → CLICKUP_TOKEN (never in this code).
 *
 * How planner fields map onto ClickUp:
 *   stream  → folder (NHS/Career, PowerThru, Home/life); blank stream = the "Task Inbox" list
 *   project → list in that folder
 *   group   → parent task (e.g. a REFRESH home); subtasks are the real tasks
 *   due + time + mins → start/due dates and time estimate
 *   deadline, hard, notbefore → the "Deadline", "Deadline type" and "Not before" fields
 *   status todo / doing / done → the list's own open / "in progress" / closed statuses
 */

const CU_BASE = 'https://api.clickup.com/api/v2';
const CU_BASE3 = 'https://api.clickup.com/api/v3';
const CU_SPACE = 'Life and Goals';
const CU_INBOX = 'Task Inbox';
const CU_SKIP_FOLDERS = ['Knowledge Base'];
const CU_SKIP_LISTS = ['Out of office'];
const CU_SKIP_STATUSES = ['scheduled'];          // meeting placeholders: the calendar shows meetings
const CU_GROUP_LISTS = ['REFRESH Homes'];        // top-level tasks here are groups (care homes) with a stage
const CU_STREAMS = { 'nhs/career': 'NHS/Career', 'powerthru': 'PowerThru', 'home/life': 'Home/Life' };
const CU_DEFAULT_LIST = { 'NHS/Career': 'NHS Tasks', 'PowerThru': 'Other', 'Home/Life': 'Other' };
const CU_FIELDS = { deadline: 'Deadline', hard: 'Deadline type', notbefore: 'Not before' };
const CU_DONE_DAYS = 14;                          // ticked-off tasks stay visible for two weeks
const RT_COLS = ['task', 'routine', 'due'];       // "RoutineTasks" tab: which ClickUp task each routine made

/* ------------------------------------------------------------------ */
/* Talking to ClickUp                                                  */
/* ------------------------------------------------------------------ */

function cuToken_() {
  const t = PropertiesService.getScriptProperties().getProperty('CLICKUP_TOKEN');
  if (!t) throw new Error('No ClickUp key yet: add CLICKUP_TOKEN in Project Settings → Script Properties.');
  return t.trim();
}

function cuFetch_(path, method, body, v3) {
  const opts = { method: method || 'get', headers: { Authorization: cuToken_() }, muteHttpExceptions: true };
  if (body !== undefined) { opts.contentType = 'application/json'; opts.payload = JSON.stringify(body); }
  let res;
  for (let i = 0; i < 3; i++) {
    res = UrlFetchApp.fetch((v3 ? CU_BASE3 : CU_BASE) + path, opts);
    if (res.getResponseCode() !== 429) break;
    Utilities.sleep(1500 * (i + 1)); // ClickUp rate limit: wait and try again
  }
  const code = res.getResponseCode();
  if (code === 401) throw new Error('ClickUp didn\'t accept the key. Check CLICKUP_TOKEN in Script Properties.');
  if (code >= 300) throw new Error('ClickUp said ' + code + ': ' + res.getContentText().slice(0, 200));
  const txt = res.getContentText();
  return txt ? JSON.parse(txt) : {};
}

function cuTeam_() {
  const props = PropertiesService.getScriptProperties();
  let id = props.getProperty('CLICKUP_TEAM');
  if (!id) {
    const teams = cuFetch_('/team').teams || [];
    if (!teams.length) throw new Error('No ClickUp workspace found for this key.');
    id = String(teams[0].id);
    props.setProperty('CLICKUP_TEAM', id);
  }
  return id;
}

/** Folders and lists in the space, kept for 6 hours: { space, lists: [{ id, name, stream }] } */
function cuMap_(fresh) {
  const cache = CacheService.getScriptCache();
  if (!fresh) { const hit = cache.get('cumap'); if (hit) return JSON.parse(hit); }
  const spaces = cuFetch_('/team/' + cuTeam_() + '/space?archived=false').spaces || [];
  const space = spaces.find(s => s.name === CU_SPACE) || spaces[0];
  if (!space) throw new Error('No ClickUp space found.');
  const lists = [];
  (cuFetch_('/space/' + space.id + '/folder?archived=false').folders || []).forEach(f => {
    if (CU_SKIP_FOLDERS.indexOf(f.name) >= 0) return;
    const stream = CU_STREAMS[String(f.name).toLowerCase()] || '';
    (f.lists || []).forEach(l => { if (CU_SKIP_LISTS.indexOf(l.name) < 0) lists.push({ id: String(l.id), name: l.name, stream: stream }); });
  });
  (cuFetch_('/space/' + space.id + '/list?archived=false').lists || []).forEach(l => {
    if (l.name === CU_INBOX) lists.push({ id: String(l.id), name: l.name, stream: '', inbox: true });
  });
  const map = { space: String(space.id), lists: lists };
  cache.put('cumap', JSON.stringify(map), 21600);
  return map;
}

/** The list a task belongs in, from its stream and project. */
function cuListFor_(stream, project) {
  const find = (m) => {
    if (!stream) return m.lists.find(l => l.inbox);
    return m.lists.find(l => l.stream === stream && l.name === project) ||
      (!project ? m.lists.find(l => l.stream === stream && l.name === CU_DEFAULT_LIST[stream]) : null);
  };
  const l = find(cuMap_()) || find(cuMap_(true));
  if (!l) {
    if (!stream) throw new Error('Can\'t find the "' + CU_INBOX + '" list in ClickUp.');
    throw new Error('There\'s no "' + project + '" list in ' + stream + ' in ClickUp. Make the list in ClickUp first, or pick an existing one.');
  }
  return l;
}

/** A list's statuses and custom field ids, kept for 6 hours. */
function cuListInfo_(listId) {
  const cache = CacheService.getScriptCache(), key = 'culist:' + listId;
  const hit = cache.get(key);
  if (hit) return JSON.parse(hit);
  const list = cuFetch_('/list/' + listId);
  const fields = {};
  (cuFetch_('/list/' + listId + '/field').fields || []).forEach(f => {
    fields[f.name] = { id: f.id, options: ((f.type_config || {}).options || []).map(o => ({ id: o.id, name: o.name, orderindex: o.orderindex })) };
  });
  const info = { statuses: (list.statuses || []).map(s => ({ status: s.status, type: s.type })), fields: fields };
  cache.put(key, JSON.stringify(info), 21600);
  return info;
}

/* ------------------------------------------------------------------ */
/* Dates                                                               */
/* ------------------------------------------------------------------ */

/** Day and time (London) of a ClickUp timestamp. ClickUp keeps date-only dates at 04:00. */
function cuWhen_(ms) {
  if (!ms) return { day: '', time: '' };
  const d = new Date(Number(ms));
  const time = Utilities.formatDate(d, TZ, 'HH:mm');
  return { day: Utilities.formatDate(d, TZ, 'yyyy-MM-dd'), time: time === '04:00' ? '' : time };
}
function cuMs_(day, time) { return Utilities.parseDate(day + ' ' + (time || '04:00'), TZ, 'yyyy-MM-dd HH:mm').getTime(); }

/* ------------------------------------------------------------------ */
/* Reading tasks                                                       */
/* ------------------------------------------------------------------ */

function cuTeamTasks_(query) {
  const map = cuMap_();
  let out = [];
  for (let page = 0; page < 30; page++) {
    const res = cuFetch_('/team/' + cuTeam_() + '/task?subtasks=true&space_ids[]=' + map.space + '&' + query + '&page=' + page);
    out = out.concat(res.tasks || []);
    if (res.last_page || !(res.tasks || []).length) break;
  }
  return out;
}

/** Custom field value by name, from a ClickUp task. */
function cuField_(t, name) {
  const f = (t.custom_fields || []).find(x => x.name === name);
  if (!f || f.value == null || f.value === '') return null;
  if (f.type === 'drop_down') {
    const o = ((f.type_config || {}).options || []).find(x => x.orderindex === Number(f.value) || x.id === f.value);
    return o ? o.name : null;
  }
  return f.value;
}

/** A ClickUp task in the planner's shape. names = id → task name (for group names). */
function cuToPlanner_(t, names, routineOf) {
  const map = cuMap_();
  const list = map.lists.find(l => l.id === String(t.list && t.list.id)) || { name: t.list ? t.list.name : '', stream: '' };
  const type = t.status && t.status.type, st = String(t.status && t.status.status || '');
  const due = cuWhen_(t.due_date), start = cuWhen_(t.start_date);
  const time = start.day && start.day === due.day && start.time ? start.time : due.time;
  let mins = t.time_estimate ? Math.round(t.time_estimate / 60000) : 0;
  if (!mins && time && t.start_date && t.due_date && start.day === due.day) mins = Math.round((t.due_date - t.start_date) / 60000);
  const dl = cuField_(t, CU_FIELDS.deadline), nb = cuField_(t, CU_FIELDS.notbefore);
  const pr = t.priority && t.priority.priority;
  return {
    id: String(t.id), title: t.name, stream: list.stream, project: list.inbox ? '' : list.name,
    group: t.parent ? (names[t.parent] || '') : '',
    due: due.day, status: type === 'closed' || type === 'done' ? 'done' : /progress|doing/i.test(st) ? 'doing' : 'todo',
    notes: t.text_content || '', created: t.date_created ? new Date(Number(t.date_created)).toISOString() : '',
    completed: t.date_done ? new Date(Number(t.date_done)).toISOString() : '',
    routine: (routineOf || {})[String(t.id)] || '',
    notbefore: nb ? cuWhen_(nb).day : (start.day && start.day < due.day ? start.day : ''),
    deadline: dl ? cuWhen_(dl).day : '', hard: cuField_(t, CU_FIELDS.hard) === 'Hard' ? 'yes' : '',
    time: due.day ? time : '', mins: time && mins ? String(mins) : '',
    priority: pr === 'urgent' ? 1 : pr === 'high' ? 2 : pr === 'normal' ? 3 : pr === 'low' ? 4 : 5,
    cuStatus: st, url: t.url || ''
  };
}

/** Open tasks plus recently finished ones, and the stage of each REFRESH home. */
function cuLoad_() {
  const since = Date.now() - CU_DONE_DAYS * 864e5;
  const open = cuTeamTasks_('include_closed=false');
  const done = cuTeamTasks_('include_closed=true&date_done_gt=' + since)
    .filter(t => t.status && (t.status.type === 'closed' || t.status.type === 'done') && Number(t.date_done || 0) > since);
  const seen = {}, all = [];
  open.concat(done).forEach(t => { if (!seen[t.id]) { seen[t.id] = 1; all.push(t); } });
  const map = cuMap_(), listOk = {};
  map.lists.forEach(l => { listOk[l.id] = l; });
  const names = {}, parents = {};
  all.forEach(t => { names[t.id] = t.name; if (t.parent) parents[t.parent] = 1; });
  const routineOf = {};
  rtRows_().forEach(r => { routineOf[r.task] = r.routine; });
  const tasks = [], groups = [];
  all.forEach(t => {
    const l = listOk[String(t.list && t.list.id)];
    if (!l) return;                                                     // Knowledge Base, Out of office, other spaces
    if (CU_GROUP_LISTS.indexOf(l.name) >= 0 && !t.parent) {             // a care home: a group with a stage
      groups.push({ stream: l.stream, project: l.name, group: t.name, status: String(t.status.status || ''), notes: '' });
      return;
    }
    if (CU_SKIP_STATUSES.indexOf(String(t.status && t.status.status).toLowerCase()) >= 0) return;
    if (parents[t.id] && !t.parent) return;                             // parent tasks are groups, not tasks
    tasks.push(cuToPlanner_(t, names, routineOf));
  });
  return { tasks: tasks, groups: groups, lists: map.lists.filter(l => !l.inbox).map(l => ({ stream: l.stream, name: l.name })) };
}

/* ------------------------------------------------------------------ */
/* Saving tasks                                                        */
/* ------------------------------------------------------------------ */

/** The ClickUp status name for a planner status, keeping custom statuses (e.g. "waiting") where they still fit. */
function cuStatusFor_(info, want, current) {
  const sts = info.statuses, cur = sts.find(s => s.status === current);
  const isClosed = (s) => s && (s.type === 'closed' || s.type === 'done');
  if (want === 'done') return isClosed(cur) ? current : ((sts.find(isClosed) || {}).status || current);
  if (want === 'doing') {
    if (cur && !isClosed(cur) && /progress|doing/i.test(current)) return current;
    return (sts.find(s => /progress|doing/i.test(s.status)) || sts.find(s => s.type === 'open') || {}).status;
  }
  if (cur && !isClosed(cur) && !/progress|doing/i.test(current)) return current;
  return (sts.find(s => s.type === 'open') || sts[0] || {}).status;
}

/** Finds (or makes) the parent task for a group in a list. */
function cuParentFor_(listId, group) {
  const res = cuFetch_('/list/' + listId + '/task?include_closed=true&subtasks=false&archived=false');
  const hit = (res.tasks || []).find(x => x.name === group && !x.parent);
  if (hit) return String(hit.id);
  return String(cuFetch_('/list/' + listId + '/task', 'post', { name: group }).id);
}

/**
 * Creates or updates a ClickUp task from a planner task (same checks as the Sheet version).
 * Returns the saved task in the planner's shape.
 */
function cuSave_(t) {
  t = Object.assign({}, t);
  t.title = String(t.title || '').trim();
  if (!t.title) throw new Error('A task needs a name.');
  if (t.stream && STREAMS.indexOf(t.stream) < 0) throw new Error('Unknown stream: ' + t.stream);
  ['due', 'notbefore', 'deadline'].forEach(k => { if (t[k] && !isDay_(t[k])) throw new Error('Bad date: ' + t[k]); });
  if (t.time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(String(t.time))) throw new Error('Bad time: ' + t.time);
  if (!t.due) t.time = '';
  const mins = Math.min(Math.max(parseInt(t.mins, 10) || 30, 5), 720);
  if (!t.project) t.group = '';

  const list = cuListFor_(t.stream, t.project), info = cuListInfo_(list.id);
  const old = t.id ? cuFetch_('/task/' + encodeURIComponent(t.id) + '?include_subtasks=false') : null;

  const body = { name: t.title };
  if (t.due && t.time) {
    const s = cuMs_(t.due, t.time);
    Object.assign(body, { start_date: s, start_date_time: true, due_date: s + mins * 60000, due_date_time: true, time_estimate: mins * 60000 });
  } else if (t.due) {
    Object.assign(body, { start_date: null, due_date: cuMs_(t.due), due_date_time: false });
    if (t.mins) body.time_estimate = (parseInt(t.mins, 10) || 30) * 60000;
  } else Object.assign(body, { start_date: null, due_date: null });
  body.status = cuStatusFor_(info, t.status || 'todo', old ? old.status.status : '');
  if (!old || String(t.notes || '') !== String(old.text_content || '')) body.description = String(t.notes || '');

  // custom fields that this list has
  const want = {};
  if (info.fields[CU_FIELDS.deadline]) want[CU_FIELDS.deadline] = t.deadline ? cuMs_(t.deadline) : null;
  if (info.fields[CU_FIELDS.notbefore]) want[CU_FIELDS.notbefore] = t.notbefore ? cuMs_(t.notbefore) : null;
  if (info.fields[CU_FIELDS.hard]) {
    const opt = info.fields[CU_FIELDS.hard].options.find(o => o.name === (t.hard === 'yes' ? 'Hard' : 'Soft'));
    want[CU_FIELDS.hard] = t.deadline && opt ? opt.id : null;
  }

  let id;
  if (!old) {
    if (t.group) body.parent = cuParentFor_(list.id, t.group);
    body.custom_fields = Object.keys(want).filter(k => want[k] != null).map(k => ({ id: info.fields[k].id, value: want[k] }));
    id = String(cuFetch_('/list/' + list.id + '/task', 'post', body).id);
  } else {
    id = String(old.id);
    if (String(old.list.id) !== list.id) cuFetch_('/workspaces/' + cuTeam_() + '/tasks/' + id + '/home_list/' + list.id, 'put', {}, true);
    if (t.group && old.parent) {
      const pid = cuParentFor_(list.id, t.group);
      if (String(old.parent) !== pid) body.parent = pid; // ClickUp can move a subtask, but not turn a task into one
    }
    cuFetch_('/task/' + id, 'put', body);
    Object.keys(want).forEach(k => {
      const f = info.fields[k], cur = cuField_(old, k);
      const curVal = k === CU_FIELDS.hard ? ((f.options.find(o => o.name === cur) || {}).id || null) : (cur ? cuMs_(cuWhen_(cur).day) : null);
      if (String(curVal) === String(want[k])) return;
      if (want[k] == null) { if (cur != null) cuFetch_('/task/' + id + '/field/' + f.id, 'delete'); }
      else cuFetch_('/task/' + id + '/field/' + f.id, 'post', { value: want[k] });
    });
  }
  const saved = cuFetch_('/task/' + id + '?include_subtasks=false');
  const names = {};
  if (saved.parent) names[saved.parent] = t.group;
  const routineOf = {};
  if (t.routine) routineOf[id] = t.routine;
  return cuToPlanner_(saved, names, routineOf);
}

/* ------------------------------------------------------------------ */
/* What the app calls (see API in Code.gs)                             */
/* ------------------------------------------------------------------ */

/** Everything the app needs on load. Also creates any routine tasks now due. */
function cuGetData_() {
  const horizon = addDays_(today_(), ROUTINE_HORIZON_DAYS);
  if (readRows_('Routines', ROUTINE_COLS).some(r => r.active !== 'no' && isDay_(r.next) && r.next <= horizon)) withLock_(cuMaterialiseRoutines_);
  const cu = cuLoad_();
  const cals = readRows_('Calendars', CAL_COLS)
    .filter(c => c.id && c['show as'] !== 'Hide')
    .map(c => ({ name: c.name, id: c.id, mode: MODES.indexOf(c['show as']) >= 0 ? c['show as'] : 'Life', colour: c.colour || '#1F8A5B' }));
  return {
    today: today_(),
    tasks: cu.tasks,
    lists: cu.lists,
    routines: readRows_('Routines', ROUTINE_COLS),
    groups: cu.groups,
    suggestions: ss_().getSheetByName('Suggestions') ? readRows_('Suggestions', SUG_COLS).filter(x => x.status === 'pending') : [],
    calendars: cals
  };
}

function cuSaveTask_api_(t) { return cuSave_(t); }
function cuSaveTasks_(list) { return (list || []).map(cuSave_); }
function cuDeleteTask_(id) { cuFetch_('/task/' + encodeURIComponent(id), 'delete'); return id; }

/** Stage of a REFRESH home = the status of its parent task in ClickUp. */
function cuSaveGroup_(g) {
  const list = cuListFor_(g.stream || 'NHS/Career', g.project);
  const pid = cuParentFor_(list.id, String(g.group).trim());
  if (g.status) cuFetch_('/task/' + pid, 'put', { status: g.status });
  return cuLoad_().groups;
}

/** Applies the approved changes from one planning run and closes the rest. */
function cuApplySuggestions_(run, approvedIds) {
  withLock_(() => {
    const ssh = tab_('Suggestions');
    const n = ssh.getLastRow();
    if (n < 2) return;
    const rows = ssh.getRange(2, 1, n - 1, SUG_COLS.length).getDisplayValues();
    const col = (c) => SUG_COLS.indexOf(c);
    const tasks = cuLoad_().tasks;
    rows.forEach((r, i) => {
      if (r[col('run')] !== run || r[col('status')] !== 'pending') return;
      let status = 'rejected';
      if (r[col('kind')] === 'summary') status = 'seen';
      else if (approvedIds.indexOf(r[col('id')]) >= 0) {
        const t = tasks.find(x => x.id === r[col('task')]);
        const due = r[col('due')], time = r[col('time')];
        if (t && t.status !== 'done' && isDay_(due) && (!time || /^([01]\d|2[0-3]):[0-5]\d$/.test(time))) {
          cuSave_(Object.assign({}, t, { due: due, time: time, mins: r[col('mins')] || t.mins || (time ? '30' : '') }));
          status = 'approved';
        } else status = 'skipped';
      }
      ssh.getRange(i + 2, col('status') + 1).setNumberFormat('@').setValue(status);
    });
  });
  return cuGetData_();
}

/* ------------------------------------------------------------------ */
/* Routines: the planner keeps the schedule, ClickUp gets the tasks    */
/* ------------------------------------------------------------------ */

function rtTab_() {
  return ss_().getSheetByName('RoutineTasks') || ensureTab_(ss_(), 'RoutineTasks', RT_COLS);
}
function rtRows_() {
  const sh = rtTab_(), n = sh.getLastRow();
  if (n < 2) return [];
  return sh.getRange(2, 1, n - 1, RT_COLS.length).getDisplayValues().filter(r => r[0]).map(r => ({ task: r[0], routine: r[1], due: r[2] }));
}

/** Creates a ClickUp task for every routine occurrence within the horizon, then moves the routine on. */
function cuMaterialiseRoutines_() {
  const rsh = tab_('Routines'), msh = rtTab_();
  const horizon = addDays_(today_(), ROUTINE_HORIZON_DAYS);
  readRows_('Routines', ROUTINE_COLS).forEach(r => {
    if (r.active === 'no' || !isDay_(r.next)) return;
    let next = r.next, guard = 0;
    while (isDay_(next) && next <= horizon && guard++ < 60) {
      if (occursOn_(r, next)) {
        const saved = cuSave_({ title: r.title, stream: r.stream, project: r.project, group: r.group, due: next, status: 'todo',
          routine: r.id, time: r.time || '', mins: r.time ? (r.mins || '30') : '' });
        writeRow_(msh, RT_COLS, { task: saved.id, routine: r.id, due: next });
      }
      next = nextOccurrence_(r, addDays_(next, 1));
    }
    if (next !== r.next) { r.next = next; writeRow_(rsh, ROUTINE_COLS, r, findRow_(rsh, r.id)); }
  });
}

/** Deletes not-done ClickUp tasks a routine made, optionally only those due on/after fromDay. */
function cuRemoveRoutineTasks_(id, fromDay) {
  const sh = rtTab_(), n = sh.getLastRow();
  if (n < 2) return;
  const rows = sh.getRange(2, 1, n - 1, RT_COLS.length).getDisplayValues();
  for (let i = rows.length - 1; i >= 0; i--) {
    const task = rows[i][0], routine = rows[i][1], due = rows[i][2];
    if (String(routine) !== String(id) || (fromDay && due && due < fromDay)) continue;
    try {
      const t = cuFetch_('/task/' + encodeURIComponent(task) + '?include_subtasks=false');
      if (t.status && t.status.type !== 'closed' && t.status.type !== 'done') cuFetch_('/task/' + encodeURIComponent(task), 'delete');
    } catch (e) { /* already gone */ }
    sh.deleteRow(i + 2);
  }
}

/** Run once from the editor to check the ClickUp key works. */
function testClickUp() {
  const d = cuLoad_();
  Logger.log('ClickUp OK: ' + d.tasks.length + ' tasks and ' + d.groups.length + ' care homes, in ' + d.lists.length + ' lists.');
}
