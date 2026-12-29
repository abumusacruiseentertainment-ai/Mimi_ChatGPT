/* MINI CHATGPT — shared client state, theme, navigation */
import { api } from './api.js';

export const state = {
  user: null,
  credits: null,
  plan: null,
  meta: null,
  online: navigator.onLine,
  theme: 'dark',
  sidebarCollapsed: localStorage.getItem('mc-sidebar') === '1',
};

const listeners = new Set();

export function onChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function notify() {
  for (const fn of listeners) {
    try { fn(state); } catch (err) { console.error('state listener failed', err); }
  }
}

export function applyTheme(theme) {
  state.theme = theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = state.theme;
  try { localStorage.setItem('mc-theme', state.theme); } catch { /* ignore */ }
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) metaTheme.setAttribute('content', state.theme === 'light' ? '#f6f7fb' : '#0f1115');
  notify();
}

export function toggleTheme() {
  applyTheme(state.theme === 'dark' ? 'light' : 'dark');
}

export async function refreshMe() {
  const data = await api('/api/me');
  state.user = data.user;
  state.credits = data.credits;
  state.plan = data.plan;
  notify();
  return data;
}

export function setOnline(online) {
  state.online = Boolean(online);
  notify();
}

export function navigate(hash) {
  if (location.hash === hash) window.dispatchEvent(new HashChangeEvent('hashchange'));
  else location.hash = hash;
}

export function currentRoute() {
  const raw = (location.hash || '#/dashboard').replace(/^#\/?/, '');
  const [pathPart, queryPart] = raw.split('?');
  const parts = (pathPart || 'dashboard').split('/').filter(Boolean);
  const params = new URLSearchParams(queryPart || '');
  return { name: parts[0] || 'dashboard', id: parts[1] || null, sub: parts.slice(2).join('/') || null, params };
}
