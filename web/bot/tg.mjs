// A small Telegram Bot API client: long polling, messages, buttons and the /start animation. TELEGRAM_API points it
// at a mock in tests.
// The token is never logged: errors carry only the method name.
const API = (process.env.TELEGRAM_API || 'https://api.telegram.org').replace(/\/$/, '');
const TOKEN = (process.env.TELEGRAM_BOT_TOKEN || process.env.TELEGRAM_TOKEN || '').trim();
export const hasToken = /^\d+:[\w-]{30,}$/.test(TOKEN);

function fail(method, d, status) {
  return Object.assign(new Error(`telegram ${method}: ${d?.description || status}`), { code: d?.error_code, retryAfter: d?.parameters?.retry_after });
}

export async function call(method, params = {}, timeoutMs = 30_000) {
  const r = await fetch(`${API}/bot${TOKEN}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params), signal: AbortSignal.timeout(timeoutMs),
  });
  const d = await r.json().catch(() => ({ ok: false, description: `HTTP ${r.status}` }));
  if (!d.ok) throw fail(method, d, r.status);
  return d.result;
}

/** multipart call, for uploading a file from memory: files = { field: { data: Buffer, name, type } } */
export async function upload(method, params, files, timeoutMs = 60_000) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) fd.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  for (const [k, f] of Object.entries(files)) fd.append(k, new Blob([f.data], { type: f.type }), f.name);
  const r = await fetch(`${API}/bot${TOKEN}/${method}`, { method: 'POST', body: fd, signal: AbortSignal.timeout(timeoutMs) });
  const d = await r.json().catch(() => ({ ok: false, description: `HTTP ${r.status}` }));
  if (!d.ok) throw fail(method, d, r.status);
  return d.result;
}

/** buttons: rows of [text, callback data] or [text, { url }] */
export const markup = (buttons) => buttons && { inline_keyboard: buttons.map((row) => row.map(([text, d]) => (typeof d === 'object' ? { text, ...d } : { text, callback_data: d }))) };
const NO_PREVIEW = { is_disabled: true };

export const send = (chat, text, buttons, extra = {}) =>
  call('sendMessage', { chat_id: chat, text, parse_mode: 'HTML', link_preview_options: NO_PREVIEW, reply_markup: markup(buttons), ...extra });
export const edit = (chat, messageId, text, buttons) =>
  call('editMessageText', { chat_id: chat, message_id: messageId, text, parse_mode: 'HTML', link_preview_options: NO_PREVIEW, reply_markup: markup(buttons) })
    .catch((e) => { if (!/not modified/.test(e.message)) throw e; });
/** a silent MP4 Telegram shows as a looping GIF: by file_id (a string) or uploaded from memory with its thumbnail */
export const sendAnimation = (chat, fileId, caption, buttons) =>
  call('sendAnimation', { chat_id: chat, animation: fileId, caption, parse_mode: 'HTML', reply_markup: markup(buttons) });
export const sendAnimationFile = (chat, { data, thumb, width, height, duration }, caption, buttons) =>
  upload('sendAnimation', { chat_id: chat, caption, parse_mode: 'HTML', reply_markup: markup(buttons), width, height, duration, ...(thumb ? { thumbnail: 'attach://thumb' } : {}) },
    { animation: { data, name: 'palantius.mp4', type: 'video/mp4' }, ...(thumb ? { thumb: { data: thumb, name: 'thumb.jpg', type: 'image/jpeg' } } : {}) });
export const clearButtons = (chat, messageId) => call('editMessageReplyMarkup', { chat_id: chat, message_id: messageId, reply_markup: { inline_keyboard: [] } }).catch(() => {});
export const answer = (id, text) => call('answerCallbackQuery', { callback_query_id: id, ...(text ? { text } : {}) }).catch(() => {});
export const remove = (chat, messageId) => call('deleteMessage', { chat_id: chat, message_id: messageId }).catch(() => {});
export const typing = (chat) => call('sendChatAction', { chat_id: chat, action: 'typing' }).catch(() => {});
