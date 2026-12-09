/**
 * ClickUp link for the Today screen.
 * Reads your open ClickUp tasks (due up to a week ahead) and lets the Today screen
 * tick them off or move them to another day. Your ClickUp key is kept in
 * Project Settings → Script Properties → CLICKUP_TOKEN (never in this code).
 */

const CU_BASE = 'https://api.clickup.com/api/v2';
const CU_SKIP_STATUSES = ['scheduled'];          // meetings: these come from your calendar instead
const CU_GROUP_LISTS = ['REFRESH Homes'];        // top-level tasks in these lists are groups (care homes), not tasks
const CU_STREAMS = { 'nhs/career': 'NHS/Career', 'powerthru': 'PowerThru', 'home/life': 'Home/Life' };

// Make these reachable from the page (through the PIN check in api()).
API.getClickUp = getClickUp_;
API.clickupDone = clickupDone_;
API.clickupMove = clickupMove_;

function cuToken_() {
  const t = PropertiesService.getScriptProperties().getProperty('CLICKUP_TOKEN');
  if (!t) throw new Error('No ClickUp key yet: add CLICKUP_TOKEN in Project Settings → Script Properties.');
  return t.trim();
}

function cuFetch_(path, method, body) {
  const opts = { method: method || 'get', headers: { Authorization: cuToken_() }, muteHttpExceptions: true };
  if (body) { opts.contentType = 'application/json'; opts.payload = JSON.stringify(body); }
  const res = UrlFetchApp.fetch(CU_BASE + path, opts);
  const code = res.getResponseCode();
  if (code === 401) throw new Error('ClickUp didn\'t accept the key. Check CLICKUP_TOKEN in Script Properties.');
  if (code >= 300) throw new Error('ClickUp said ' + code + ': ' + res.getContentText().slice(0, 200));
  return JSON.parse(res.getContentText() || '{}');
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

/** Day and time (London) of a ClickUp timestamp. ClickUp keeps date-only dates at 04:00. */
function cuWhen_(ms) {
  if (!ms) return { day: '', time: '' };
  const d = new Date(Number(ms));
  const time = Utilities.formatDate(d, TZ, 'HH:mm');
  return { day: Utilities.formatDate(d, TZ, 'yyyy-MM-dd'), time: time === '04:00' ? '' : time };
}

/** Open tasks due up to 8 days ahead (overdue ones included), shaped like planner tasks. */
function getClickUp_() {
  const team = cuTeam_();
  const until = Utilities.parseDate(addDays_(today_(), 9), TZ, 'yyyy-MM-dd').getTime();
  let raw = [];
  for (let page = 0; page < 10; page++) {
    const res = cuFetch_('/team/' + team + '/task?subtasks=true&include_closed=false&order_by=due_date&due_date_lt=' + until + '&page=' + page);
    raw = raw.concat(res.tasks || []);
    if (res.last_page || !(res.tasks || []).length) break;
  }
  const names = {};
  raw.forEach(t => { names[t.id] = t.name; });
  return raw.filter(t => {
    const st = String(t.status && t.status.status || '').toLowerCase();
    if (CU_SKIP_STATUSES.indexOf(st) >= 0) return false;
    if (!t.parent && CU_GROUP_LISTS.indexOf(t.list && t.list.name) >= 0) return false;
    return true;
  }).map(t => {
    const due = cuWhen_(t.due_date), start = cuWhen_(t.start_date);
    const time = start.day && start.day === due.day && start.time ? start.time : due.time;
    const folder = String(t.folder && t.folder.name || '').toLowerCase();
    const pr = t.priority && t.priority.priority;
    return {
      id: t.id, cu: true, url: t.url, title: t.name,
      stream: CU_STREAMS[folder] || '',
      project: t.list ? t.list.name : '', group: t.parent ? (names[t.parent] || '') : '',
      due: due.day, time: time, mins: t.time_estimate ? String(Math.round(t.time_estimate / 60000)) : '',
      notbefore: start.day && start.day < due.day ? start.day : '',
      priority: pr === 'urgent' ? 1 : pr === 'high' ? 2 : pr === 'normal' ? 3 : pr === 'low' ? 4 : 5,
      status: 'todo'
    };
  });
}

/** Ticks a task off, using its list's own "closed" status. */
function clickupDone_(id) {
  const t = cuFetch_('/task/' + encodeURIComponent(id));
  const cache = CacheService.getScriptCache(), key = 'cuclosed:' + t.list.id;
  let closed = cache.get(key);
  if (!closed) {
    const list = cuFetch_('/list/' + t.list.id);
    const s = (list.statuses || []).find(x => x.type === 'closed');
    if (!s) throw new Error('The ClickUp list "' + t.list.name + '" has no closed status.');
    closed = s.status;
    cache.put(key, closed, 21600);
  }
  cuFetch_('/task/' + encodeURIComponent(id), 'put', { status: closed });
  return { ok: true };
}

/** Moves a task to another day (date only), clearing its start date so it doesn't span days. */
function clickupMove_(id, day) {
  if (!isDay_(day)) throw new Error('Bad date: ' + day);
  const at = Utilities.parseDate(day + ' 04:00', TZ, 'yyyy-MM-dd HH:mm').getTime(); // ClickUp's date-only time
  cuFetch_('/task/' + encodeURIComponent(id), 'put', { due_date: at, due_date_time: false, start_date: null, start_date_time: false });
  return { ok: true };
}

/** Run once from the editor to check the ClickUp key works. */
function testClickUp() {
  const list = getClickUp_();
  Logger.log('ClickUp OK: ' + list.length + ' open tasks due in the next week or overdue.');
}
