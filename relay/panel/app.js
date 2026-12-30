// WhiteDragon · Family Gateway × New API Unified Portal Entry Point.
// Parallel A2 dragon particle intro, dual theme sync, unified path+hash router,
// canonical /family preservation + prominent two-way API Console <-> Family Gateway linkage.

import { icon, brandLogo } from './icons.js';
import * as stateMod from './state.js';
import {
  state,
  THEME_KEY,
  NEWAPI_THEME_KEY,
  VPS_REMIND_KEY,
  AUTH_EVENT_KEY,
  INTRO_DISABLED_KEY,
  HIDE_GRACE_MS,
  readStoredTheme,
  applyTheme,
  toggleTheme,
  readIntroDisabled,
  writeIntroDisabled,
  broadcastAuthEvent,
  checkHideGrace,
  clearAll,
  clearSensitiveDOM,
  isDualGroup,
} from './state.js';
import * as apiMod from './api.js';
import {
  refreshAuthSession,
  logoutNewApi,
  fetchUsage,
  backoffSecondsRemaining,
  fetchRegistry,
  fetchMaintenanceStatus,
  saveMaintenanceStatus,
} from './api.js';
import {
  el,
  button,
  badge,
  toast,
  copyText,
  describeHealth,
  congestionBanner,
  formatTokens,
  formatApprox,
  formatDateCST,
  groupName,
  groupShortName,
  renderMaintenanceBanner,
} from './components.js';
import { mountDragonIntro, setIntroDisabled } from './dragon-intro.js';
import { renderWorkbench } from './workbench.js';
import {
  renderOverview,
  renderMembers,
  renderAccounts,
  renderVps,
  renderAnalytics,
  renderNewApi,
  renderSystem,
  loadAdminExtras,
  maybeOpenExpiryReminderModal,
} from './views-admin.js';
import { renderMemberPortal, loadMemberPrefs } from './views-member.js';
import { renderKaringMenu } from './views-karing.js';
import { renderPoolView } from './views-pool.js';
import { renderLoginView } from './views-login.js';
import { renderTokensView } from './views-tokens.js';
import { renderModelsView } from './views-models.js';
import { renderPlaygroundView, cancelPlaygroundRun } from './views-playground.js';
import { renderLogsView } from './views-logs.js';

const API_ADMIN_ROUTE_IDS = new Set(['dashboard', 'tokens', 'models', 'playground', 'logs']);

const ADMIN_GROUPS = [
  {
    id: 'api',
    title: 'API 控制台',
    items: [
      { id: 'dashboard', label: 'API 总览', icon: 'sparkles', path: '/dashboard' },
      { id: 'tokens', label: 'API 令牌', icon: 'key', path: '/keys' },
      { id: 'models', label: '模型广场', icon: 'models', path: '/models' },
      { id: 'playground', label: '演练场', icon: 'playground', path: '/playground' },
      { id: 'logs', label: '调用日志', icon: 'logs', path: '/usage-logs' },
    ],
  },
  {
    id: 'family',
    title: '家庭组管理台 (/family)',
    items: [
      { id: 'overview', label: '全局总览', icon: 'overview', path: '/family#overview' },
      { id: 'workbench', label: '架构工作台', icon: 'workbench', path: '/family#workbench' },
      { id: 'members', label: '成员与线路', icon: 'members', path: '/family#members' },
      { id: 'accounts', label: '上游账号池', icon: 'accounts', path: '/family#accounts' },
      { id: 'vps', label: 'VPS 与节点', icon: 'vps', path: '/family#vps' },
      { id: 'karing', label: '节点导入', icon: 'qr', path: '/family#karing' },
      { id: 'pool', label: '鼠粮收集器', icon: 'share', path: '/family#pool' },
      { id: 'analytics', label: '用量与诊断', icon: 'analytics', path: '/family#analytics' },
      { id: 'newapi', label: 'New API 联动', icon: 'newapi', path: '/family#newapi' },
      { id: 'system', label: '系统与运维', icon: 'system', path: '/family#system' },
    ],
  },
];

const ADMIN_ROUTES = ADMIN_GROUPS.flatMap((g) => g.items);
const ADMIN_ROUTE_IDS = new Set(ADMIN_ROUTES.map((r) => r.id));

const MEMBER_API_SECTIONS = [
  { id: 'dashboard', label: 'API 总览', shortLabel: '总览', icon: 'sparkles', path: '/dashboard' },
  { id: 'tokens', label: 'API 令牌', shortLabel: '令牌', icon: 'key', path: '/keys' },
  { id: 'models', label: '模型广场', shortLabel: '模型', icon: 'models', path: '/models' },
  { id: 'playground', label: '演练场', shortLabel: '对话', icon: 'playground', path: '/playground' },
  { id: 'pool', label: '鼠粮收集器', shortLabel: '鼠粮', icon: 'share', path: '/pool' },
  { id: 'logs', label: '调用日志', shortLabel: '日志', icon: 'logs', path: '/usage-logs' },
];
const MEMBER_ALL_SECTIONS = [
  ...MEMBER_API_SECTIONS,
  { id: 'family', label: '家庭组', shortLabel: '家庭组', icon: 'members', path: '/family' },
];
const MEMBER_SECTION_IDS = new Set(MEMBER_ALL_SECTIONS.map((s) => s.id));

const NATIVE_ADMIN_LINKS = [
  { label: '渠道配置', href: '/channels/' },
  { label: '用户管理', href: '/users/' },
  { label: '系统设置', href: '/system-settings' },
];

let stageEl = null;
let memberStageEl = null;
let activeIntro = null;
let activeViewCleanup = null;
let currentScreen = 'boot'; // 'boot' | 'login' | 'admin' | 'member' | 'notice'
let manualAuthHold = false; // memory-only guard: blocks auto-relogin after logout/SESSION_CHANGED until user acts or reloads page
let memberUsageError = '';
let pendingPlaygroundModel = '';

export function isSessionChangedError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.identityChanged === true || err.sessionChanged === true) return true;
  const candidates = [
    err.code,
    err.reason,
    err.data?.code,
    err.data?.reason,
    err.data?.error?.code,
    err.data?.data?.code,
  ];
  return candidates.some((c) => {
    const s = String(c || '').trim().toUpperCase();
    return (
      s === 'SESSION_CHANGED' ||
      s === 'IDENTITY_CHANGED' ||
      s === 'AUTH_IDENTITY_CHANGED' ||
      s === 'SESSION_USER_CHANGED'
    );
  });
}

export function classifyLogoutOutcome(result, thrownError = null) {
  if (thrownError) {
    if (Number(thrownError?.status) === 401) return 'already_expired';
    return 'unconfirmed';
  }
  if (!result || typeof result !== 'object') {
    // Unknown/empty result from legacy or incomplete wrapper must NOT be reported as confirmed logout
    return 'unconfirmed';
  }
  const st = String(result.status || '').trim().toLowerCase();
  const httpStatus = Number(result.httpStatus ?? result.http_status ?? 0);
  if (
    st === 'already_expired' ||
    st === 'expired' ||
    result.alreadyExpired === true ||
    httpStatus === 401
  ) {
    return 'already_expired';
  }
  if (
    result.ok === false ||
    result.confirmed === false ||
    st === 'unconfirmed' ||
    st === 'failed' ||
    st === 'timeout' ||
    st === 'network_error' ||
    st === 'error' ||
    (httpStatus >= 500 || httpStatus === 0 && 'httpStatus' in result)
  ) {
    return 'unconfirmed';
  }
  if (
    st === 'logged_out' ||
    st === 'confirmed' ||
    st === 'ok' ||
    (result.ok === true && result.confirmed !== false)
  ) {
    return 'logged_out';
  }
  return 'unconfirmed';
}

export function parseAuthEventKind(rawValue) {
  const s = String(rawValue || '').trim().toLowerCase();
  const kind = s.split(':', 1)[0];
  if (kind === 'logout' || kind === 'signout') return 'logout';
  if (kind === 'session_changed' || kind === 'identity_changed') return 'session_changed';
  if (kind === 'login' || kind === 'signin') return 'login';
  return 'changed';
}

function detachActiveView() {
  if (typeof activeViewCleanup === 'function') {
    const fn = activeViewCleanup;
    activeViewCleanup = null;
    try {
      fn();
    } catch {
      // ignore view cleanup error
    }
  }
}

function setActiveViewCleanup(fn) {
  activeViewCleanup = typeof fn === 'function' ? fn : null;
}

function invokeBackendSensitiveClear() {
  if (typeof stateMod.clearRevealedKeys === 'function') {
    try { stateMod.clearRevealedKeys(); } catch { /* ignore */ }
  } else {
    state.revealedKeys.clear();
  }
  try { stateMod.clearSensitiveCache?.(); } catch { /* ignore */ }
  try { stateMod.clearSensitiveCaches?.(); } catch { /* ignore */ }
  try { stateMod.clearPlaygroundSensitive?.(); } catch { /* ignore */ }
  try { apiMod.clearSensitiveCache?.(); } catch { /* ignore */ }
}

function wipeSensitiveStateAndUi({ abortPlayground = true } = {}) {
  detachActiveView();
  stopMaintenanceTimers();
  if (abortPlayground) {
    cancelPlaygroundRun({ clearMessages: true });
  }
  pendingPlaygroundModel = '';
  memberUsageError = '';
  stageEl = null;
  memberStageEl = null;
  clearAll();
  invokeBackendSensitiveClear();
}

function handleUserReconfirmSession() {
  manualAuthHold = false;
  load();
}

function readCurrentSessionSnapshot() {
  const s = state.session;
  const rawId = s?.user?.id;
  const numId = Number(rawId);
  const userId = Number.isSafeInteger(numId) && numId > 0 ? numId : null;
  const sid = String(
    state.authSessionId ||
    s?.session?.sid ||
    s?.session_id ||
    s?.sid ||
    ''
  ).trim();
  return {
    generation: state.generation,
    authEpoch: Number(state.authEpoch) || 0,
    userId,
    sid,
  };
}

export function handleIdentityChanged(_err, customMessage = '', sourceSession = null) {
  if (sourceSession && typeof sourceSession === 'object') {
    const cur = readCurrentSessionSnapshot();
    if (cur.userId !== null) {
      // A newer valid session is already active; never wipe it due to a stale callback
      if (
        cur.generation !== sourceSession.generation ||
        cur.authEpoch !== (Number(sourceSession.authEpoch) || 0) ||
        cur.userId !== sourceSession.userId ||
        cur.sid !== String(sourceSession.sid || '').trim()
      ) {
        return false;
      }
    } else if (cur.generation !== sourceSession.generation) {
      // Stale callback from a previously cleared/unmounted view generation
      return false;
    }
  }
  wipeSensitiveStateAndUi({ abortPlayground: true });
  manualAuthHold = true;
  syncBrowserUrl('/sign-in', true);
  const msg = customMessage || '检测到登录身份已发生变化（SESSION_CHANGED），已中断原操作并清理页面敏感数据，请重新登录或重新确认身份。';
  toast('登录身份已变化，请重新确认身份', 'warn', 3600);
  showLoginScreen(msg, {
    noticeTone: 'warn',
    allowReconfirm: true,
  });
  return true;
}

function appRoot() {
  return document.getElementById('app');
}

function introRoot() {
  return document.getElementById('intro-root');
}

function normalizePath(rawPath = '') {
  const clean = String(rawPath || '/').split('?', 1)[0];
  return clean.length > 1 ? clean.replace(/\/+$/, '') : clean;
}

export function resolveLocationTarget(pathname, hash = '') {
  const p = normalizePath(pathname);
  const h = String(hash || '').replace(/^#\/?/, '').trim();

  if (p === '/sign-in' || p === '/login') {
    return { isLoginPath: true, adminRoute: 'dashboard', memberSection: 'dashboard' };
  }
  if (p === '/keys' || p === '/console/token') {
    return { isLoginPath: false, adminRoute: 'tokens', memberSection: 'tokens' };
  }
  if (p === '/models' || p === '/console/models') {
    return { isLoginPath: false, adminRoute: 'models', memberSection: 'models' };
  }
  if (p === '/playground' || p === '/console/playground') {
    return { isLoginPath: false, adminRoute: 'playground', memberSection: 'playground' };
  }
  if (p === '/pool') {
    return { isLoginPath: false, adminRoute: 'pool', memberSection: 'pool' };
  }
  if (p === '/usage-logs' || p === '/console/log') {
    return { isLoginPath: false, adminRoute: 'logs', memberSection: 'logs' };
  }
  if (p === '/family') {
    return {
      isLoginPath: false,
      adminRoute: ADMIN_ROUTE_IDS.has(h) && !API_ADMIN_ROUTE_IDS.has(h) ? h : 'overview',
      memberSection: 'family',
    };
  }
  // /, /dashboard, /console -> unified WhiteDragon API Console Home
  return {
    isLoginPath: false,
    adminRoute: ADMIN_ROUTE_IDS.has(h) ? h : 'dashboard',
    memberSection: MEMBER_SECTION_IDS.has(h) ? h : 'dashboard',
  };
}

function spaLink(href, onNav, props = {}, ...children) {
  return el('a', {
    ...props,
    href,
    onclick: (ev) => {
      if (
        !ev ||
        ev.defaultPrevented ||
        ev.button !== 0 ||
        ev.metaKey ||
        ev.ctrlKey ||
        ev.shiftKey ||
        ev.altKey
      ) {
        return;
      }
      ev.preventDefault();
      if (typeof onNav === 'function') onNav();
    },
  }, ...children);
}

function syncBrowserUrl(targetUrl, replace = false) {
  if (typeof window === 'undefined' || !window.history) return;
  const current = (window.location.pathname || '') + (window.location.hash || '');
  if (current === targetUrl) return;
  try {
    if (replace && typeof window.history.replaceState === 'function') {
      window.history.replaceState(null, '', targetUrl);
    } else if (typeof window.history.pushState === 'function') {
      window.history.pushState(null, '', targetUrl);
    }
  } catch {
    // ignore history errors in restricted environments
  }
}

function replayDragonIntro() {
  const root = introRoot();
  if (!root) return;
  activeIntro?.destroy?.();
  activeIntro = mountDragonIntro({
    root,
    theme: state.theme,
    forceReplay: true,
    onDone: () => {
      activeIntro = null;
    },
  });
}

function handleThemeToggle(rerender) {
  const next = toggleTheme();
  activeIntro?.setTheme?.(next);
  toast(next === 'dark' ? '已切换至深空柔夜' : '已切换至浅色柔光', 'info', 1800);
  if (typeof rerender === 'function') rerender(next);
}

async function handleLogout() {
  // Always clear local sensitive display/caches BEFORE awaiting server logout
  detachActiveView();
  stopMaintenanceTimers();
  cancelPlaygroundRun({ clearMessages: true });
  pendingPlaygroundModel = '';
  memberUsageError = '';
  stageEl = null;
  memberStageEl = null;
  state.playgroundKey = '';
  state.playgroundMessages = [];
  state.revealedKeys.clear();
  state.tokensData = null;
  state.modelsData = null;
  state.logsData = null;
  state.logsStatData = null;
  state.usageData = null;
  state.overview = null;
  clearSensitiveDOM();
  manualAuthHold = true;
  renderNotice('正在退出登录并清理本地敏感数据…', false, false);

  let logoutRes = null;
  let caughtErr = null;
  try {
    logoutRes = await logoutNewApi();
  } catch (err) {
    caughtErr = err;
  } finally {
    clearAll();
    invokeBackendSensitiveClear();
  }

  broadcastAuthEvent('logout');
  syncBrowserUrl('/sign-in', true);

  const outcome = classifyLogoutOutcome(logoutRes, caughtErr);
  if (outcome === 'logged_out') {
    toast('已安全退出登录', 'info', 2200);
    showLoginScreen('您已成功退出登录，请重新登录。', { noticeTone: 'info', allowReconfirm: false });
  } else if (outcome === 'already_expired') {
    toast('当前会话此前已失效，已清理本地数据', 'info', 2600);
    showLoginScreen('当前会话此前已失效，本地敏感数据已清理，请重新登录。', { noticeTone: 'info', allowReconfirm: false });
  } else {
    // NEVER claim "已安全退出" when logout failed/timed out/503/unconfirmed
    toast('本地数据已清理，但服务器退出状态未确认', 'warn', 4200);
    showLoginScreen(
      '本地敏感数据已清理，但服务器退出状态未确认（网络断开、超时或服务繁忙）。已暂停自动恢复登录，请重新登录、点击“重新确认身份”或前往原生页面重试退出。',
      { noticeTone: 'warn', allowReconfirm: true }
    );
  }
}

function renderNotice(message, withLogin = false, withRefresh = true) {
  const root = appRoot();
  if (!root) return;
  detachActiveView();
  currentScreen = 'notice';
  root.replaceChildren(
    el('main', { className: 'boot-shell' },
      el('div', { className: 'boot-card glass-card stack-md' },
        el('div', { className: 'boot-brand' },
          el('span', { className: 'brand-orb', 'aria-hidden': 'true' },
            brandLogo({ size: 22, variant: 'light-on-dark', decorative: true })
          ),
          el('span', { text: 'WhiteDragon · 白龙' })
        ),
        el('p', { id: 'notice', className: 'boot-text', role: 'status', text: message }),
        el('div', { className: 'flex-row', style: { justifyContent: 'center' } },
          withLogin
            ? button('前往登录', {
                variant: 'primary',
                size: 'sm',
                icon: 'lock',
                onclick: () => showLoginScreen(),
              })
            : null,
          withRefresh
            ? button('刷新状态', {
                id: 'refresh',
                size: 'sm',
                icon: 'refresh',
                onclick: () => {
                  manualAuthHold = false;
                  load();
                },
              })
            : null
        )
      )
    )
  );
}

function showLoginScreen(notice = '', { noticeTone = 'info', allowReconfirm = false } = {}) {
  const root = appRoot();
  if (!root) return;
  detachActiveView();
  stopMaintenanceTimers();
  currentScreen = 'login';
  const cleanup = renderLoginView(root, {
    siteStatus: state.siteStatus,
    notice,
    noticeTone,
    onToggleTheme: () => handleThemeToggle(),
    onReplayIntro: replayDragonIntro,
    onIdentityChanged: handleIdentityChanged,
    onReconfirmSession: allowReconfirm ? handleUserReconfirmSession : undefined,
    onLoginSuccess: async () => {
      // Login broadcast is owned solely by views-login.js to prevent duplicates
      manualAuthHold = false;
      const target = resolveLocationTarget(
        typeof window !== 'undefined' ? window.location.pathname : '/dashboard',
        typeof window !== 'undefined' ? window.location.hash : ''
      );
      if (target.isLoginPath) {
        state.route = 'dashboard';
        state.portalSection = 'dashboard';
        syncBrowserUrl('/dashboard', true);
      }
      await load();
    },
  });
  setActiveViewCleanup(cleanup);
}

function showBackoffIfNeeded() {
  const sec = backoffSecondsRemaining();
  if (sec <= 0) return false;
  renderNotice(`登录刷新过于频繁，请在 ${formatDateCST(state.refreshAfter)}（北京时间，约 ${sec} 秒后）再试。`, false, true);
  return true;
}

function alertCountForSidebar() {
  if (!state.overview) return 0;
  const views = isDualGroup(state.overview) ? state.overview.groups : [state.overview];
  let cnt = 0;
  for (const v of views) {
    if (!v || v.offline) continue;
    cnt += (v.accounts || []).filter((a) => a.health?.state === 'expired' || a.health?.state === 'missing').length;
  }
  return cnt;
}

function memberHealthTone() {
  if (!state.usageData?.health) return 'muted';
  return describeHealth(state.usageData.health).tone;
}

async function reloadRegistryAndRender() {
  const gen = state.generation;
  try {
    state.registryData = await fetchRegistry(state.selectedGroup);
  } catch (err) {
    if (isSessionChangedError(err)) {
      handleIdentityChanged(err);
      return;
    }
    // keep prior cache if offline
  }
  if (gen !== state.generation) return;
  if (state.overview?.admin) renderCurrentAdminRoute();
}

function navigateAdmin(routeId, pushUrl = true) {
  if (!ADMIN_ROUTE_IDS.has(routeId)) routeId = 'overview';
  state.route = routeId;
  state.mobileMenuOpen = false;
  const meta = ADMIN_ROUTES.find((r) => r.id === routeId) || ADMIN_ROUTES[0];
  if (pushUrl && meta?.path) {
    // Preserve clean /family URL when clicking the Family Gateway root
    const targetPath = routeId === 'overview' ? '/family' : meta.path;
    syncBrowserUrl(targetPath, false);
  }
  renderAdminShell();
  loadAndRenderRouteExtras(routeId);
}

function navigateMember(sectionId, pushUrl = true) {
  if (!MEMBER_SECTION_IDS.has(sectionId)) sectionId = 'dashboard';
  state.portalSection = sectionId;
  const meta = MEMBER_ALL_SECTIONS.find((s) => s.id === sectionId) || MEMBER_ALL_SECTIONS[0];
  if (pushUrl && meta?.path) {
    syncBrowserUrl(meta.path, false);
  }
  renderUnifiedMemberShell();
}

async function loadAndRenderRouteExtras(routeId) {
  const gen = state.generation;
  try {
    await loadAdminExtras(routeId);
  } catch (err) {
    if (isSessionChangedError(err)) {
      handleIdentityChanged(err);
      return;
    }
    throw err;
  }
  if (gen !== state.generation || !state.overview?.admin) return;
  if (state.route === routeId) {
    renderCurrentAdminRoute();
  }
}

// ---------- Dedicated WhiteDragon API Dashboard Home (/ & /dashboard) ----------
function renderApiDashboard(container, { admin = false }) {
  const user = state.session?.user || {};
  const origin = typeof window !== 'undefined' && window.location?.origin ? window.location.origin : '';
  const baseUrl = origin ? origin + '/v1' : '/v1';
  const navTo = (id) => (admin ? navigateAdmin(id) : navigateMember(id));
  const congestion = admin ? state.overview?.congestion : state.usageData?.congestion;

  const hero = el('section', { className: 'hero-banner wd-dash-hero' },
    el('div', { className: 'hero-row' },
      el('div', { className: 'stack-xs' },
        el('div', { className: 'hero-kicker', text: 'WhiteDragon · 白龙柔光 API 门户' }),
        el('div', {
          className: 'hero-title',
          text: `欢迎回来，${user.display_name || user.username || (admin ? '管理员' : '成员')}`,
        }),
        el('div', {
          className: 'hero-sub',
          text: admin
            ? '统一管理 API 令牌、模型目录、调用日志，并与 /family 多组家庭网关实时联动。'
            : '统一管理你的 API 令牌、模型目录、在线演练场与调用日志，一键直达 /family 家庭组额度中心。',
        })
      ),
      el('div', { className: 'wd-endpoint-pill glass-card' },
        el('span', { className: 'muted-text', text: 'API 接入地址' }),
        el('code', { className: 'mono wd-endpoint-code', text: baseUrl }),
        button('复制', {
          size: 'sm',
          variant: 'primary',
          icon: 'copy',
          onclick: () => copyText(baseUrl, '已复制 API 接入地址'),
        })
      )
    )
  );

  // Live Family Gateway Bridge Card (zero extra requests: reuses already-fetched usage/overview!)
  let familyBridgeCard = null;
  if (admin && state.overview) {
    const groups = isDualGroup(state.overview) ? state.overview.groups : [state.overview];
    let totalBound = 0;
    let totalCap = 0;
    let totalActive = 0;
    const alertCnt = alertCountForSidebar();

    const groupPills = groups.map((g) => {
      if (!g || g.offline) {
        return badge(`${groupShortName(g?.group || 'family01')} · 离线`, 'err', true);
      }
      const bound = g.lines?.length || 0;
      const cap = g.capacity || 0;
      const active = (g.lines || []).reduce((s, l) => s + (l.active || 0), 0);
      const expired = (g.accounts || []).filter((a) => a.health?.state === 'expired' || a.health?.state === 'missing').length;
      totalBound += bound;
      totalCap += cap;
      totalActive += active;
      const tone = expired > 0 ? 'warn' : 'ok';
      return badge(`${groupShortName(g.group || 'family01')} ${bound}/${cap}`, tone, true);
    });

    familyBridgeCard = el('section', { className: 'glass-card card-pad wd-family-bridge stack-md' },
      el('div', { className: 'wd-bridge-head' },
        el('div', { className: 'stack-xs' },
          el('div', { className: 'flex-row' },
            badge('家庭组联动 · /family', alertCnt > 0 ? 'warn' : 'ok', true),
            alertCnt > 0 ? badge(`${alertCnt} 项待处理`, 'err') : badge('全部线路在线', 'info')
          ),
          el('h2', { className: 'card-title', text: 'Family Gateway 多组运维与独占线路' }),
          el('p', {
            className: 'subtle-text',
            text: `当前共绑定 ${totalBound} / ${totalCap} 个独占槽位 · ${totalActive} 个实时在途请求 · 原 /family 网址与所有书签保持完整兼容。`,
          })
        ),
        spaLink(
          '/family',
          () => navigateAdmin('overview'),
          { className: 'btn btn-primary wd-bridge-cta' },
          el('span', { text: '进入家庭组管理台 (/family)' }),
          icon('arrowRight', 'sm')
        )
      ),
      el('div', { className: 'flex-row wd-bridge-pills' }, ...groupPills),
      el('div', { className: 'flex-row wd-bridge-shortcuts' },
        spaLink('/family#members', () => navigateAdmin('members'), { className: 'btn btn-sm' }, icon('members', 'sm'), '成员与槽位'),
        spaLink('/family#workbench', () => navigateAdmin('workbench'), { className: 'btn btn-sm' }, icon('workbench', 'sm'), '架构工作台'),
        spaLink('/family#karing', () => navigateAdmin('karing'), { className: 'btn btn-sm' }, icon('qr', 'sm'), 'Karing 节点导入'),
        spaLink('/family#system', () => navigateAdmin('system'), { className: 'btn btn-sm' }, icon('system', 'sm'), '系统与运维')
      )
    );
  } else {
    const data = state.usageData;
    if (data) {
      const healthInfo = describeHealth(data.health);
      const pools = Object.values(data.quota?.pools || {});
      const confirmedTokens = pools.reduce((s, p) => s + (p.personal?.total_tokens || 0), 0);
      const totalAttempts = pools.reduce((s, p) => s + (p.personal?.attempts || 0), 0);
      const resetText = data.quota?.window?.reset_ms ? formatDateCST(data.quota.window.reset_ms) : '—';
      const needsRenew = data.health?.state === 'expired' || data.health?.state === 'missing';

      familyBridgeCard = el('section', { className: 'glass-card card-pad wd-family-bridge stack-md' },
        el('div', { className: 'wd-bridge-head' },
          el('div', { className: 'stack-xs' },
            el('div', { className: 'flex-row' },
              badge(data.group ? groupName(data.group) : '家庭组', 'info'),
              badge(healthInfo.label, healthInfo.tone, true),
              badge(data.shared ? '共享预估' : '独享线路', data.shared ? 'info' : 'ok')
            ),
            el('h2', { className: 'card-title', text: '家庭组联动 · 我的额度与凭据状态' }),
            el('p', {
              className: 'subtle-text',
              text: `本周期已确认 ${formatTokens(confirmedTokens)} Token（${formatTokens(totalAttempts)} 次派发） · 预计 ${resetText}（北京时间）重置`,
            })
          ),
          spaLink(
            '/family',
            () => {
              state.memberTab = needsRenew ? 'account' : 'quota';
              navigateMember('family');
            },
            { className: 'btn btn-primary wd-bridge-cta' },
            el('span', { text: needsRenew ? '去家庭组续期 (/family)' : '进入家庭组中心 (/family)' }),
            icon('arrowRight', 'sm')
          )
        ),
        el('div', { className: 'flex-row wd-bridge-shortcuts' },
          spaLink('/family', () => { state.memberTab = 'quota'; navigateMember('family'); }, { className: 'btn btn-sm' }, icon('activity', 'sm'), '额度进度'),
          spaLink('/family', () => { state.memberTab = 'history'; navigateMember('family'); }, { className: 'btn btn-sm' }, icon('clock', 'sm'), '历史统计'),
          spaLink('/family', () => { state.memberTab = 'account'; navigateMember('family'); }, { className: 'btn btn-sm' }, icon('key', 'sm'), '更新 Cookies'),
          spaLink('/family', () => { state.memberTab = 'account'; navigateMember('family'); }, { className: 'btn btn-sm' }, icon('sliders', 'sm'), '请求偏好')
        )
      );
    } else {
      familyBridgeCard = el('section', { className: 'glass-card card-pad wd-family-bridge stack-sm' },
        el('div', { className: 'wd-bridge-head' },
          el('div', { className: 'stack-xs' },
            badge('家庭组联动 · /family', 'muted'),
            el('h2', { className: 'card-title', text: '家庭组额度中心' }),
            el('p', { className: 'subtle-text', text: memberUsageError || '前往 /family 查看个人家庭组线路、额度与偏好设置。' })
          ),
          spaLink('/family', () => navigateMember('family'), { className: 'btn btn-primary btn-sm' }, '进入 /family', icon('arrowRight', 'sm'))
        )
      );
    }
  }

  // Quick Workspace Launcher Grid
  const quickCards = [
    {
      id: 'tokens',
      href: '/keys',
      icon: 'key',
      title: 'API 令牌管理',
      desc: '新建、启停、按需查看明文 sk- Key，一键复制客户端接入配置。',
    },
    {
      id: 'models',
      href: '/models',
      icon: 'models',
      title: '模型广场',
      desc: '浏览全部可用模型与别名，融合家庭组实时 503 拥挤状态提示。',
    },
    {
      id: 'playground',
      href: '/playground',
      icon: 'playground',
      title: '柔光演练场',
      desc: admin ? '查看生产管理员边界说明，或切入测试调试。' : '轻量 SSE 流式对话验证，支持思考块折叠与即用即清。',
    },
    {
      id: 'pool',
      href: admin ? '/family#pool' : '/pool',
      icon: 'share',
      title: '鼠粮收集器',
      desc: admin ? '管理 Helium / Hydrogen 跨组鼠粮收集器、授权创作者与调度事件。' : '一键投喂富余 Helium / 4 Hydrogen 额度，自动屏蔽个人注入词。',
    },
    {
      id: 'logs',
      href: '/usage-logs',
      icon: 'logs',
      title: '调用日志',
      desc: '按模型与时间检索脱敏 Token 与耗时记录，绝不留存对话内容。',
    },
  ];

  const launcherGrid = el('section', { className: 'wd-launcher-grid' },
    ...quickCards.map((item) =>
      spaLink(
        item.href,
        () => navTo(item.id),
        { className: 'glass-card interactive card-pad wd-launcher-card' },
        el('div', { className: 'wd-launcher-head' },
          el('span', { className: 'wd-launcher-icon' }, icon(item.icon)),
          icon('chevronRight', 'sm')
        ),
        el('div', { className: 'wd-launcher-title', text: item.title }),
        el('p', { className: 'subtle-text', text: item.desc })
      )
    )
  );

  container.replaceChildren(
    el('div', { className: 'stack-lg' },
      hero,
      congestionBanner(congestion, 'congestion'),
      familyBridgeCard,
      launcherGrid
    )
  );
}

function openPlaygroundFromToken(tokOrModel = '', sk = '', navFn) {
  let modelId = '';
  if (typeof tokOrModel === 'string') {
    modelId = tokOrModel.trim();
  } else if (tokOrModel && typeof tokOrModel === 'object') {
    if (tokOrModel.model_limits_enabled && typeof tokOrModel.model_limits === 'string') {
      const first = tokOrModel.model_limits
        .split(/[,，\s]+/)
        .map((s) => s.trim())
        .filter(Boolean)[0];
      if (first) modelId = first;
    }
  }
  if (typeof sk === 'string' && sk.trim()) {
    state.playgroundKey = sk.trim();
  }
  pendingPlaygroundModel = modelId;
  if (typeof navFn === 'function') navFn();
}

function renderCurrentAdminRoute() {
  if (!stageEl) return;
  detachActiveView();
  const ctx = {
    onRefresh: load,
    reloadRegistry: reloadRegistryAndRender,
    navigate: navigateAdmin,
  };
  switch (state.route) {
    case 'dashboard':
      renderApiDashboard(stageEl, { admin: true });
      break;
    case 'workbench':
      renderWorkbench(stageEl, ctx);
      break;
    case 'members':
      renderMembers(stageEl, ctx);
      break;
    case 'accounts':
      renderAccounts(stageEl, ctx);
      break;
    case 'vps':
      renderVps(stageEl, ctx);
      break;
    case 'karing':
      renderKaringMenu(stageEl, { onRefresh: () => loadAndRenderRouteExtras('karing') });
      break;
    case 'pool':
      setActiveViewCleanup(
        renderPoolView(stageEl, {
          admin: true,
          user: state.session?.user,
          navigate: navigateAdmin,
          onIdentityChanged: handleIdentityChanged,
        })
      );
      break;
    case 'analytics':
      renderAnalytics(stageEl, ctx);
      break;
    case 'newapi':
      renderNewApi(stageEl, ctx);
      break;
    case 'system':
      renderSystem(stageEl, ctx);
      break;
    case 'tokens':
      setActiveViewCleanup(
        renderTokensView(stageEl, {
          admin: true,
          user: state.session?.user,
          onOpenPlayground: (tokOrModel = '', sk = '') =>
            openPlaygroundFromToken(tokOrModel, sk, () => navigateAdmin('playground')),
          onRefresh: load,
          onIdentityChanged: handleIdentityChanged,
        })
      );
      break;
    case 'models':
      setActiveViewCleanup(
        renderModelsView(stageEl, {
          admin: true,
          congestion: state.overview?.congestion || null,
          quotaPools: null,
          onTryModel: (modelId) => {
            pendingPlaygroundModel = modelId;
            navigateAdmin('playground');
          },
          onRefresh: load,
          onIdentityChanged: handleIdentityChanged,
        })
      );
      break;
    case 'playground': {
      const initModel = pendingPlaygroundModel;
      pendingPlaygroundModel = '';
      setActiveViewCleanup(
        renderPlaygroundView(stageEl, {
          admin: true,
          user: state.session?.user,
          initialModel: initModel,
          onGoTokens: () => navigateAdmin('tokens'),
          onIdentityChanged: handleIdentityChanged,
        })
      );
      break;
    }
    case 'logs':
      setActiveViewCleanup(
        renderLogsView(stageEl, {
          admin: true,
          user: state.session?.user,
          onIdentityChanged: handleIdentityChanged,
        })
      );
      break;
    case 'overview':
    default:
      renderOverview(stageEl, ctx);
      break;
  }
}

function stopMaintenanceTimers() {
  if (state.maintenancePollTimer) {
    clearTimeout(state.maintenancePollTimer);
    state.maintenancePollTimer = null;
  }
  if (state.maintenanceTickTimer) {
    clearInterval(state.maintenanceTickTimer);
    state.maintenanceTickTimer = null;
  }
}

function paintMaintenanceBanner() {
  if (typeof document === 'undefined') return;
  const adminSlot = document.getElementById('adminMaintSlot');
  const memberSlot = document.getElementById('maintBanner');
  const isAdmin = Boolean(state.overview?.admin);
  const opts = {
    admin: isAdmin,
    dismissedFinishedMs: state.maintenanceDismissedFinishedMs,
    onRefresh: load,
    onCheckNow: () => pollMaintenanceOnce(),
    onDismiss: (finishedMs) => {
      state.maintenanceDismissedFinishedMs = finishedMs;
      paintMaintenanceBanner();
    },
    onEndMaintenance: isAdmin
      ? async () => {
          try {
            const res = await saveMaintenanceStatus({ active: false, message: '' });
            state.adminMaintenanceData = res;
            state.maintenanceStatus = res;
            toast('已结束更新并恢复新请求接入', 'ok');
            paintMaintenanceBanner();
            if (state.route === 'system') renderCurrentAdminRoute();
          } catch (e) {
            if (isSessionChangedError(e)) {
              handleIdentityChanged(e);
              return;
            }
            toast(e.message || '操作失败', 'err');
          }
        }
      : undefined,
  };
  if (adminSlot) renderMaintenanceBanner(adminSlot, state.maintenanceStatus, opts);
  if (memberSlot) renderMaintenanceBanner(memberSlot, state.maintenanceStatus, opts);
}

function syncMaintenanceTick() {
  const needsTick = Boolean(state.maintenanceStatus?.active || state.maintenanceStatus?.reconnecting);
  if (!needsTick || (typeof document !== 'undefined' && document.hidden)) {
    if (state.maintenanceTickTimer) {
      clearInterval(state.maintenanceTickTimer);
      state.maintenanceTickTimer = null;
    }
    return;
  }
  if (!state.maintenanceTickTimer) {
    state.maintenanceTickTimer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return syncMaintenanceTick();
      paintMaintenanceBanner();
    }, 1000);
  }
}

function scheduleNextMaintenancePoll() {
  if (state.maintenancePollTimer) {
    clearTimeout(state.maintenancePollTimer);
    state.maintenancePollTimer = null;
  }
  if (typeof document !== 'undefined' && document.hidden) return;
  const activeOrReconn = Boolean(state.maintenanceStatus?.active || state.maintenanceStatus?.reconnecting);
  const delay = activeOrReconn ? 5000 : 30000;
  state.maintenancePollTimer = setTimeout(() => {
    state.maintenancePollTimer = null;
    pollMaintenanceOnce();
  }, delay);
}

async function pollMaintenanceOnce() {
  if (typeof document !== 'undefined' && document.hidden) return;
  const prev = state.maintenanceStatus;
  try {
    const fresh = await fetchMaintenanceStatus();
    const wasActive = Boolean(prev?.active || prev?.reconnecting);
    state.maintenanceStatus = fresh;
    if (wasActive && !fresh.active && fresh.finished_ms > 0) {
      toast('网关更新已完成，现在可以正常对话了', 'ok', 4200);
      if (state.overview?.admin && state.route === 'system') {
        state.adminMaintenanceData = { ...(state.adminMaintenanceData || {}), ...fresh };
        renderCurrentAdminRoute();
      }
    }
  } catch (err) {
    if (prev?.active || prev?.reconnecting || err?.status === 502 || err?.status === 503) {
      state.maintenanceStatus = {
        active: true,
        phase: 'updating',
        reconnecting: true,
        message: prev?.message || '',
        started_ms: prev?.started_ms || Date.now(),
        updated_ms: Date.now(),
        finished_ms: 0,
      };
    }
  }
  paintMaintenanceBanner();
  syncMaintenanceTick();
  scheduleNextMaintenancePoll();
}

function renderAdminShell() {
  const root = appRoot();
  if (!root || !state.overview) return;
  detachActiveView();
  currentScreen = 'admin';
  const alertCnt = alertCountForSidebar();
  const activeRoute = ADMIN_ROUTES.find((r) => r.id === state.route) || ADMIN_ROUTES[0];
  const inApiSpace = API_ADMIN_ROUTE_IDS.has(state.route);

  const backdrop = el('div', {
    className: 'mobile-backdrop' + (state.mobileMenuOpen ? ' open' : ''),
    onclick: () => {
      state.mobileMenuOpen = false;
      sidebar.classList.remove('open');
      backdrop.classList.remove('open');
    },
  });

  // Prominent top-level two-way space switcher (real <a href> + pushState!)
  const spaceSwitcher = el('div', { className: 'wd-space-switch', role: 'navigation', 'aria-label': '空间切换' },
    spaLink(
      '/dashboard',
      () => navigateAdmin('dashboard'),
      { className: 'wd-space-pill' + (inApiSpace ? ' active' : '') },
      icon('sparkles', 'sm'),
      el('span', { text: 'API 控制台' })
    ),
    spaLink(
      '/family',
      () => navigateAdmin('overview'),
      { className: 'wd-space-pill' + (!inApiSpace ? ' active' : '') },
      icon('members', 'sm'),
      el('span', { text: '家庭组' }),
      alertCnt > 0 ? el('span', { className: 'nav-badge', text: String(alertCnt) }) : null
    )
  );

  const navSections = ADMIN_GROUPS.map((grp) =>
    el('div', { className: 'sidebar-section' },
      el('div', { className: 'sidebar-section-label', text: grp.title }),
      ...grp.items.map((item) => {
        const isActive = item.id === state.route;
        const href = item.id === 'overview' ? '/family' : item.path;
        return spaLink(
          href,
          () => navigateAdmin(item.id),
          { className: 'nav-item' + (isActive ? ' active' : '') },
          icon(item.icon, 'sm'),
          el('span', { className: 'nav-label', text: item.label }),
          item.id === 'members' && alertCnt > 0 ? el('span', { className: 'nav-badge', text: String(alertCnt) }) : null
        );
      })
    )
  );

  const brandBtn = el('button', {
    type: 'button',
    className: 'sidebar-brand sidebar-brand-btn',
    title: '点击重播白龙粒子入场动画',
    onclick: replayDragonIntro,
  },
    el('span', { className: 'brand-orb brand-orb-wd', 'aria-hidden': 'true' },
      brandLogo({ size: 22, variant: 'light-on-dark', decorative: true })
    ),
    el('div', { className: 'sidebar-brand-copy' },
      el('div', { className: 'sidebar-brand-title', text: 'WhiteDragon · 白龙' }),
      el('span', { className: 'sidebar-brand-sub', text: '柔光科技统一控制台' })
    )
  );

  const introToggleBtn = button(state.introDisabled ? '入场动画：已静默' : '入场动画：开启', {
    size: 'sm',
    variant: 'ghost',
    icon: 'sparkles',
    onclick: () => {
      const next = writeIntroDisabled(!state.introDisabled);
      setIntroDisabled(next);
      toast(next ? '已关闭自动入场动画（点击白龙图标仍可重播）' : '已开启首次进入白龙入场动画', 'info', 2200);
      renderAdminShell();
    },
  });

  const sidebar = el('aside', { className: 'sidebar' + (state.mobileMenuOpen ? ' open' : '') },
    brandBtn,
    spaceSwitcher,
    el('nav', { className: 'sidebar-nav', 'aria-label': '主导航' }, ...navSections),
    el('div', { className: 'sidebar-foot' },
      el('div', { className: 'sidebar-foot-row' },
        button(state.theme === 'dark' ? '浅色柔光' : '深空柔夜', {
          size: 'sm',
          variant: 'ghost',
          icon: state.theme === 'dark' ? 'sun' : 'moon',
          onclick: () => handleThemeToggle(() => renderAdminShell()),
        }),
        button('退出', {
          size: 'sm',
          variant: 'ghost',
          icon: 'logout',
          onclick: handleLogout,
        })
      ),
      introToggleBtn,
      el('div', { className: 'sidebar-native-box' },
        el('div', { className: 'sidebar-native-title', text: '高级原生 New API 控制台' }),
        el('div', { className: 'sidebar-native-links' },
          ...NATIVE_ADMIN_LINKS.map((lk) =>
            el('a', { className: 'sidebar-native-pill', href: lk.href },
              el('span', { text: lk.label }),
              icon('external', 'sm')
            )
          ),
          el('a', { className: 'sidebar-native-pill', href: '/dashboard?ui=native' },
            el('span', { text: '原生界面' }),
            icon('external', 'sm')
          )
        )
      )
    )
  );

  // Dual-group switcher (shown when inside Family Gateway routes)
  let groupSwitch = null;
  if (!inApiSpace && isDualGroup(state.overview)) {
    groupSwitch = el('div', { className: 'group-switch', role: 'group', 'aria-label': '切换家庭组' },
      ...state.overview.groups.map((g) => {
        const isSel = g.group === state.selectedGroup;
        const dotCls = g.offline ? 'err' : (g.accounts || []).some((a) => a.health?.state === 'expired') ? 'warn' : 'ok';
        return el('button', {
          type: 'button',
          className: 'group-pill' + (isSel ? ' active' : ''),
          'aria-pressed': String(isSel),
          onclick: () => {
            if (state.selectedGroup === g.group) return;
            state.selectedGroup = g.group;
            state.accountsData = null;
            renderAdminShell();
            loadAndRenderRouteExtras(state.route);
          },
        },
          el('span', { className: 'status-dot ' + dotCls }),
          groupShortName(g.group)
        );
      })
    );
  }

  // Prominent quick cross-space button in topbar too
  const crossSpaceBtn = inApiSpace
    ? spaLink('/family', () => navigateAdmin('overview'), { className: 'btn btn-sm wd-family-entry-btn hide-sm' }, icon('members', 'sm'), '进入家庭组')
    : spaLink('/dashboard', () => navigateAdmin('dashboard'), { className: 'btn btn-sm btn-ghost hide-sm' }, icon('sparkles', 'sm'), 'API 控制台');

  const themeBtn = button(state.theme === 'dark' ? '浅色' : '深色', {
    size: 'sm',
    variant: 'ghost',
    icon: state.theme === 'dark' ? 'sun' : 'moon',
    className: 'topbar-theme-btn',
    title: '切换柔光浅色 / 深空柔夜主题',
    onclick: () => handleThemeToggle(() => renderAdminShell()),
  });

  const autoBtn = button(state.autoRefresh ? '自动刷新: 开' : '自动刷新', {
    size: 'sm',
    variant: state.autoRefresh ? 'primary' : 'ghost',
    icon: 'clock',
    className: 'hide-sm',
    onclick: () => {
      state.autoRefresh = !state.autoRefresh;
      if (state.autoRefreshTimer) {
        clearInterval(state.autoRefreshTimer);
        state.autoRefreshTimer = null;
      }
      if (state.autoRefresh) {
        state.autoRefreshTimer = setInterval(() => {
          if (!document.hidden && state.session && !state.loading) load();
        }, 45000);
      }
      renderAdminShell();
    },
  });

  const topbar = el('header', { className: 'topbar' },
    el('div', { className: 'topbar-left' },
      button('菜单', {
        icon: 'menu',
        iconOnly: true,
        variant: 'ghost',
        size: 'sm',
        className: 'menu-btn',
        onclick: () => {
          state.mobileMenuOpen = !state.mobileMenuOpen;
          sidebar.classList.toggle('open', state.mobileMenuOpen);
          backdrop.classList.toggle('open', state.mobileMenuOpen);
        },
      }),
      el('h1', { className: 'topbar-title', text: activeRoute.label }),
      groupSwitch
    ),
    el('div', { className: 'topbar-right' },
      crossSpaceBtn,
      autoBtn,
      themeBtn,
      button('刷新', { id: 'refresh', size: 'sm', icon: 'refresh', onclick: load })
    )
  );

  stageEl = el('div', { className: 'view-stage' });
  const adminMaintSlot = el('div', { id: 'adminMaintSlot' });
  const mainCol = el('div', { className: 'main-col' },
    topbar,
    el('main', { className: 'content-canvas' }, adminMaintSlot, stageEl)
  );

  root.replaceChildren(el('div', { className: 'app-shell' }, sidebar, backdrop, mainCol));
  renderCurrentAdminRoute();
  paintMaintenanceBanner();
}

function renderUnifiedMemberShell() {
  const root = appRoot();
  if (!root || !state.session) return;
  detachActiveView();
  currentScreen = 'member';
  const user = state.session.user || {};
  const data = state.usageData;
  const inFamily = state.portalSection === 'family';
  const hTone = memberHealthTone();

  // Desktop inline nav (API Console sections + highlighted /family entry)
  const topNav = el('nav', { className: 'member-desktop-nav', 'aria-label': '工作区导航' },
    ...MEMBER_API_SECTIONS.map((sec) =>
      spaLink(
        sec.path,
        () => navigateMember(sec.id),
        {
          className: 'member-nav-pill' + (state.portalSection === sec.id ? ' active' : ''),
          'aria-current': state.portalSection === sec.id ? 'page' : undefined,
        },
        icon(sec.icon, 'sm'),
        el('span', { text: sec.label })
      )
    ),
    el('span', { className: 'member-nav-divider', 'aria-hidden': 'true' }),
    spaLink(
      '/family',
      () => navigateMember('family'),
      {
        className: 'member-nav-pill member-nav-family' + (inFamily ? ' active' : ''),
        'aria-current': inFamily ? 'page' : undefined,
      },
      el('span', { className: 'status-dot ' + hTone }),
      el('span', { text: '家庭组' })
    )
  );

  // Mobile-visible compact space pill right in the topbar so /family is ALWAYS 1 tap away!
  const mobileFamilyBtn = inFamily
    ? spaLink('/dashboard', () => navigateMember('dashboard'), { className: 'btn btn-sm member-compact-btn wd-mobile-space-btn' }, icon('sparkles', 'sm'), 'API 控制台')
    : spaLink('/family', () => navigateMember('family'), { className: 'btn btn-sm member-compact-btn wd-family-entry-btn wd-mobile-space-btn' }, el('span', { className: 'status-dot ' + hTone }), '家庭组');

  const topbar = el('header', { className: 'member-topbar' },
    el('div', { className: 'member-topbar-inner' },
      el('button', {
        type: 'button',
        className: 'flex-row member-brand-row member-brand-btn',
        title: '点击重播白龙粒子入场动画',
        onclick: replayDragonIntro,
      },
        el('span', { className: 'brand-orb brand-orb-wd', 'aria-hidden': 'true' },
          brandLogo({ size: 22, variant: 'light-on-dark', decorative: true })
        ),
        el('div', { className: 'member-brand-stack' },
          el('b', { className: 'member-brand-name', text: 'WhiteDragon' }),
          el('span', { className: 'member-brand-group hide-xs', text: data?.group ? groupName(data.group) : '白龙门户' })
        )
      ),
      topNav,
      el('div', { className: 'flex-row member-actions-row' },
        mobileFamilyBtn,
        el('button', {
          type: 'button',
          className: 'btn btn-sm btn-ghost member-compact-btn member-theme-btn',
          title: '切换明暗主题',
          'aria-label': state.theme === 'dark' ? '切换浅色柔光主题' : '切换深空柔夜主题',
          onclick: () => handleThemeToggle(() => renderUnifiedMemberShell()),
        },
          icon(state.theme === 'dark' ? 'sun' : 'moon', 'sm'),
          el('span', { className: 'hide-sm', text: state.theme === 'dark' ? '浅色' : '深色' })
        ),
        el('button', { id: 'refresh', type: 'button', className: 'btn btn-sm member-compact-btn', onclick: load, title: '刷新数据', 'aria-label': '刷新数据' },
          icon('refresh', 'sm'),
          el('span', { className: 'hide-sm', text: '刷新' })
        ),
        button('退出登录', {
          size: 'sm',
          variant: 'ghost',
          icon: 'logout',
          iconOnly: true,
          className: 'member-compact-btn',
          onclick: handleLogout,
        })
      )
    )
  );

  const bottomNav = el('nav', { className: 'member-bottom-nav', 'aria-label': '移动端主导航' },
    ...MEMBER_API_SECTIONS.map((sec) =>
      spaLink(
        sec.path,
        () => navigateMember(sec.id),
        {
          className: 'member-bottom-item' + (state.portalSection === sec.id ? ' active' : ''),
          'aria-current': state.portalSection === sec.id ? 'page' : undefined,
        },
        icon(sec.icon, 'sm'),
        el('span', { text: sec.shortLabel })
      )
    )
  );

  const maintSlot = el('div', { id: 'maintBanner' });
  memberStageEl = el('div', { className: 'view-stage' });
  const main = el('main', { className: 'member-main member-main-unified' },
    maintSlot,
    memberStageEl
  );

  root.replaceChildren(el('div', { className: 'member-shell member-shell-unified' }, topbar, main, bottomNav));
  paintMaintenanceBanner();

  if (state.portalSection === 'dashboard') {
    renderApiDashboard(memberStageEl, { admin: false });
  } else if (state.portalSection === 'family') {
    if (data) {
      renderMemberPortal(memberStageEl, {
        data,
        user,
        embedded: true,
        onRefresh: load,
        onToggleTheme: () => handleThemeToggle(() => renderUnifiedMemberShell()),
      });
      loadMemberPrefs(state.generation);
    } else {
      memberStageEl.replaceChildren(
        el('div', { className: 'glass-card card-pad stack-sm' },
          el('h2', { className: 'card-title' }, icon('info', 'sm'), '家庭组线路状态'),
          el('p', { className: 'subtle-text', text: memberUsageError || '当前账号暂未绑定家庭组线路或线路已暂停，仍可正常使用 API 令牌、模型广场与日志视图。' }),
          el('div', { className: 'flex-row' },
            button('重新查询额度', { size: 'sm', variant: 'primary', icon: 'refresh', onclick: load }),
            spaLink('/keys', () => navigateMember('tokens'), { className: 'btn btn-sm' }, icon('key', 'sm'), '查看 API 令牌')
          )
        )
      );
    }
  } else if (state.portalSection === 'tokens') {
    setActiveViewCleanup(
      renderTokensView(memberStageEl, {
        admin: false,
        user,
        onOpenPlayground: (tokOrModel = '', sk = '') =>
          openPlaygroundFromToken(tokOrModel, sk, () => navigateMember('playground')),
        onRefresh: load,
        onIdentityChanged: handleIdentityChanged,
      })
    );
  } else if (state.portalSection === 'models') {
    setActiveViewCleanup(
      renderModelsView(memberStageEl, {
        admin: false,
        congestion: data?.congestion || null,
        quotaPools: data?.quota?.pools || null,
        onTryModel: (modelId) => {
          pendingPlaygroundModel = modelId;
          navigateMember('playground');
        },
        onRefresh: load,
        onIdentityChanged: handleIdentityChanged,
      })
    );
  } else if (state.portalSection === 'playground') {
    const initModel = pendingPlaygroundModel;
    pendingPlaygroundModel = '';
    setActiveViewCleanup(
      renderPlaygroundView(memberStageEl, {
        admin: false,
        user,
        initialModel: initModel,
        onGoTokens: () => navigateMember('tokens'),
        onIdentityChanged: handleIdentityChanged,
      })
    );
  } else if (state.portalSection === 'pool') {
    setActiveViewCleanup(
      renderPoolView(memberStageEl, {
        admin: false,
        user,
        onIdentityChanged: handleIdentityChanged,
      })
    );
  } else if (state.portalSection === 'logs') {
    setActiveViewCleanup(
      renderLogsView(memberStageEl, {
        admin: false,
        user,
        onIdentityChanged: handleIdentityChanged,
      })
    );
  }
}

export async function load() {
  if (typeof document !== 'undefined' && document.hidden) return;
  if (state.loading) return;
  const prior = state.session;
  const priorSid = String(
    state.authSessionId ||
    prior?.session?.sid ||
    prior?.session_id ||
    prior?.sid ||
    ''
  ).trim();
  detachActiveView();
  clearAll();
  memberUsageError = '';
  if (showBackoffIfNeeded()) return;

  const gen = state.generation;
  state.loading = true;
  state.controller = new AbortController();
  const signal = state.controller.signal;
  const timer = setTimeout(() => {
    if (gen === state.generation) state.controller?.abort();
  }, 15000);

  if (!prior) renderNotice('正在连接白龙控制台…', false, false);

  try {
    if (prior) {
      state.session = prior;
      // Preserve header-only X-Auth-Session across clearAll() so api.js keeps original identity constraint
      if (priorSid) state.authSessionId = priorSid;
    } else {
      await refreshAuthSession(gen, signal);
    }
    if (gen !== state.generation || !state.session) return;

    const currentTarget = resolveLocationTarget(
      typeof window !== 'undefined' ? window.location.pathname : '/dashboard',
      typeof window !== 'undefined' ? window.location.hash : ''
    );
    if (currentTarget.isLoginPath) {
      state.route = 'dashboard';
      state.portalSection = 'dashboard';
      syncBrowserUrl('/dashboard', true);
    }

    let data = null;
    try {
      // api.js performs the single identity-constrained refresh on 401; never retry with cleared session here
      data = await fetchUsage(state.memberRangeDays, signal);
    } catch (err) {
      if (isSessionChangedError(err)) {
        handleIdentityChanged(err);
        return;
      }
      if ((err?.status === 403 || err?.status === 404) && state.session?.user?.role < 100) {
        memberUsageError = err?.message || '当前账号未绑定家庭组线路或线路已暂停，请联系管理员。';
        data = null;
      } else {
        throw err;
      }
    }
    if (gen !== state.generation || !state.session) return;

    if (data?.admin) {
      state.overview = data;
      if (isDualGroup(data) && !data.groups.some((g) => g.group === state.selectedGroup)) {
        state.selectedGroup = data.groups[0]?.group || 'family01';
      }
      renderAdminShell();
      await loadAndRenderRouteExtras(state.route);
      if (gen !== state.generation || !state.overview?.admin) return;
      if (!state.registryData) {
        try {
          state.registryData = await fetchRegistry(state.selectedGroup);
        } catch (regErr) {
          if (isSessionChangedError(regErr)) {
            handleIdentityChanged(regErr);
            return;
          }
          // ignore if registry endpoint unavailable
        }
      }
      if (gen === state.generation && state.overview?.admin && state.reminderPromptedGen !== gen) {
        state.reminderPromptedGen = gen;
        maybeOpenExpiryReminderModal({
          navigate: navigateAdmin,
          reloadRegistry: reloadRegistryAndRender,
        });
      }
    } else {
      state.usageData = data;
      renderUnifiedMemberShell();
    }
    pollMaintenanceOnce();
  } catch (err) {
    if (gen !== state.generation) return;
    if (isSessionChangedError(err)) {
      handleIdentityChanged(err);
      return;
    }
    wipeSensitiveStateAndUi({ abortPlayground: true });
    if (showBackoffIfNeeded()) return;
    if (err?.status === 401) {
      manualAuthHold = true;
      syncBrowserUrl('/sign-in', true);
      showLoginScreen('当前会话已过期，请重新登录或重新确认身份。', { noticeTone: 'info', allowReconfirm: true });
    } else if (err?.status === 403) {
      renderNotice('当前账号未绑定或线路已暂停，请联系管理员。', true, true);
    } else if (err?.status === 503 && state.maintenanceStatus?.active) {
      renderNotice('网关正在更新维护中，请稍候片刻再点刷新。', false, true);
    } else {
      renderNotice(err?.message || '暂时无法更新，请稍后刷新。', false, true);
    }
    pollMaintenanceOnce();
  } finally {
    clearTimeout(timer);
    if (gen === state.generation) state.loading = false;
  }
}

function clearHideTimer() {
  if (state.hideTimer) {
    clearTimeout(state.hideTimer);
    state.hideTimer = null;
  }
}

function handleImmediateHide(message = '页面已离开，已自动清理本地敏感信息。') {
  clearHideTimer();
  wipeSensitiveStateAndUi({ abortPlayground: true });
  renderNotice(message, false, true);
}

function scheduleDelayedHide() {
  stopMaintenanceTimers();
  if (state.hideTimer) return;
  if (!state.session && !state.loading) return;
  if (!state.hiddenAt) state.hiddenAt = Date.now();
  state.hideTimer = setTimeout(() => {
    state.hideTimer = null;
    if (typeof document !== 'undefined' && document.hidden) {
      handleImmediateHide('页面已在后台停留超过 5 分钟，已自动清理本地敏感信息。');
    }
  }, HIDE_GRACE_MS);
}

function onVisible() {
  clearHideTimer();
  const grace = checkHideGrace(state.hiddenAt);
  state.hiddenAt = 0;
  if (document.hidden) return;
  // Never auto-relogin after explicit logout, failed logout, multi-tab logout, or SESSION_CHANGED
  if (manualAuthHold || currentScreen === 'login') return;
  if (state.session) {
    if (!grace.expired) {
      pollMaintenanceOnce();
      return;
    }
    wipeSensitiveStateAndUi({ abortPlayground: true });
    if (showBackoffIfNeeded()) return;
    if (Date.now() < state.autoAfter) {
      renderNotice('页面已在后台停留超过 5 分钟，为保护账号信息已隐藏页面，请点击“刷新状态”。', false, true);
      return;
    }
    load();
    return;
  }
  if (state.loading || showBackoffIfNeeded()) return;
  if (Date.now() < state.autoAfter) {
    renderNotice('为保护账号信息，已隐藏页面。请点击“刷新状态”重新确认身份。', false, true);
    return;
  }
  load();
}

function syncFromLocation() {
  if (typeof window === 'undefined') return;
  const target = resolveLocationTarget(window.location.pathname, window.location.hash);
  if (state.overview?.admin) {
    if (target.adminRoute !== state.route) {
      state.route = target.adminRoute;
      renderAdminShell();
      loadAndRenderRouteExtras(target.adminRoute);
    }
  } else if (state.session) {
    if (target.memberSection !== state.portalSection) {
      state.portalSection = target.memberSection;
      renderUnifiedMemberShell();
    }
  }
}

function boot() {
  applyTheme(readStoredTheme());
  state.introDisabled = readIntroDisabled();

  const initial = resolveLocationTarget(window.location.pathname, window.location.hash);
  state.route = initial.adminRoute;
  state.portalSection = initial.memberSection;

  // Launch A2 WhiteDragon 2D planar intro in parallel with auth/data hydration (zero blocking)
  const iRoot = introRoot();
  if (iRoot) {
    activeIntro = mountDragonIntro({
      root: iRoot,
      theme: state.theme,
      onDone: () => {
        activeIntro = null;
      },
    });
  }

  window.addEventListener('hashchange', syncFromLocation);
  window.addEventListener('popstate', syncFromLocation);

  window.addEventListener('pagehide', () => handleImmediateHide('页面已离开，已自动清理本地敏感信息。'));
  window.addEventListener('pageshow', onVisible);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) scheduleDelayedHide();
    else onVisible();
  });
  window.addEventListener('storage', (ev) => {
    if (!ev || !ev.key) return;
    if (ev.key === THEME_KEY || ev.key === NEWAPI_THEME_KEY) {
      const incoming = ev.newValue === 'dark' || ev.newValue === 'light'
        ? ev.newValue
        : readStoredTheme();
      const next = applyTheme(incoming);
      activeIntro?.setTheme?.(next);
      if (state.overview?.admin) renderAdminShell();
      else if (state.session) renderUnifiedMemberShell();
      return;
    }
    if (ev.key === VPS_REMIND_KEY) {
      if (state.overview?.admin) renderCurrentAdminRoute();
      return;
    }
    if (ev.key === INTRO_DISABLED_KEY) {
      state.introDisabled = readIntroDisabled();
      if (state.overview?.admin) renderAdminShell();
      return;
    }
    if (ev.key === AUTH_EVENT_KEY) {
      const kind = parseAuthEventKind(ev.newValue);
      if (kind === 'logout') {
        // Multi-tab logout MUST NOT trigger auto-refresh or relogin
        wipeSensitiveStateAndUi({ abortPlayground: true });
        manualAuthHold = true;
        syncBrowserUrl('/sign-in', true);
        showLoginScreen('其他标签页已退出登录，本页敏感数据已清理。', {
          noticeTone: 'info',
          allowReconfirm: true,
        });
        return;
      }
      if (kind === 'session_changed') {
        handleIdentityChanged(null, '检测到其他标签页的登录身份已发生变化，已中断当前操作并清理敏感数据，请重新登录或重新确认身份。');
        return;
      }
      if (kind === 'login') {
        wipeSensitiveStateAndUi({ abortPlayground: true });
        manualAuthHold = false;
        load();
        return;
      }
      // Generic/unknown auth event: never silently flip accounts under an active session
      if (state.session) {
        handleIdentityChanged(null, '检测到其他标签页的登录状态发生变化，请重新确认当前身份。');
      } else if (!manualAuthHold) {
        load();
      }
    }
    // Ignore unrelated localStorage keys (e.g. New API table/preset settings on native tabs)
  });

  load();
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  boot();
}
